use crate::{Error,Result,crypto};
use crate::store::{Store,field,int,now,LIMIT,parse};
use rusqlite::params;
use serde_json::{Value,json};

const SNAPSHOT_LIMIT: i64 = 1024;

impl Store {
    pub(crate) fn initialize_retention(&self) -> Result<()> {
        if !self.all("PRAGMA table_info(hub_events)",[])?.iter().any(|r|r["name"]=="source_key"){
            self.db.execute_batch("ALTER TABLE hub_events ADD COLUMN source_key TEXT")?;
        }
        self.db.execute_batch(
            "CREATE TABLE IF NOT EXISTS hub_event_retention (
                id INTEGER PRIMARY KEY CHECK(id=1), business INTEGER NOT NULL,
                snapshots INTEGER NOT NULL, discarded_through INTEGER NOT NULL);
             CREATE INDEX IF NOT EXISTS hub_events_business ON hub_events(seq) WHERE type<>'node_snapshot';
             CREATE INDEX IF NOT EXISTS hub_events_snapshots ON hub_events(seq) WHERE type='node_snapshot';
             CREATE TRIGGER IF NOT EXISTS hub_events_count_insert AFTER INSERT ON hub_events BEGIN
                UPDATE hub_event_retention SET business=business+(NEW.type<>'node_snapshot'),
                    snapshots=snapshots+(NEW.type='node_snapshot') WHERE id=1;
             END;
             CREATE TRIGGER IF NOT EXISTS hub_events_count_delete AFTER DELETE ON hub_events BEGIN
                UPDATE hub_event_retention SET business=business-(OLD.type<>'node_snapshot'),
                    snapshots=snapshots-(OLD.type='node_snapshot'),
                    discarded_through=CASE WHEN OLD.type<>'node_snapshot' THEN max(discarded_through,OLD.seq)
                        ELSE discarded_through END WHERE id=1;
             END;"
        )?;
        if self.get("SELECT id FROM hub_event_retention WHERE id=1",[])?.is_null() {
            self.run("INSERT INTO hub_event_retention
                SELECT 1,count(*)-count(CASE WHEN type='node_snapshot' THEN 1 END),
                    count(CASE WHEN type='node_snapshot' THEN 1 END),coalesce(min(seq)-1,?1)
                FROM hub_events", [self.sequence()?])?;
        }
        self.prune_control()
    }
    pub fn epoch(&self)->Result<String>{Ok(crypto::digest(field(&self.get("SELECT public_key AS public FROM hub_meta WHERE id=1",[])?,"public")?)[..32].into())}
    pub fn sequence(&self)->Result<i64>{
        Ok(self.get("SELECT seq FROM sqlite_sequence WHERE name='hub_events'",[])?.get("seq").and_then(Value::as_i64).unwrap_or(0))
    }
    pub fn oldest(&self)->Result<i64>{
        self.scalar("SELECT discarded_through+1 FROM hub_event_retention WHERE id=1",[])
    }
    fn event(&self,row:Value,epoch:&str)->Result<Value>{
        if row.is_null(){return Ok(row)}
        let seq=int(&row["seq"])?;
        Ok(json!({"event_seq":seq,"event_id":format!("{epoch}:{seq}"),"cursor":seq,
            "computer_id":row["node_id"],"source_key":row["source_key"],
            "type":row["type"],"data":parse(field(&row,"data_json")?)?}))
    }
    pub fn scan(&self,after:i64,limit:i64)->Result<Value>{
        let epoch=self.epoch()?;
        Ok(json!(self.all("SELECT * FROM hub_events WHERE seq>? ORDER BY seq LIMIT ?",params![after,limit.clamp(1,50000)])?
            .into_iter().map(|r|self.event(r,&epoch)).collect::<Result<Vec<_>>>()?))
    }
    fn prune_control(&self)->Result<()>{
        let counts = self.get("SELECT business,snapshots FROM hub_event_retention WHERE id=1",[])?;
        let business = int(&counts["business"])? - LIMIT;
        let snapshots = int(&counts["snapshots"])? - SNAPSHOT_LIMIT;
        if business > 0 {
            self.run("DELETE FROM hub_events WHERE seq IN
                (SELECT seq FROM hub_events WHERE type<>'node_snapshot' ORDER BY seq LIMIT ?)", [business])?;
        }
        if snapshots > 0 {
            self.run("DELETE FROM hub_events WHERE seq IN
                (SELECT seq FROM hub_events WHERE type='node_snapshot' ORDER BY seq LIMIT ?)", [snapshots])?;
        }
        Ok(())
    }
    fn append_one(&self,node:&str,typ:&str,data:&Value,source:Option<&str>,epoch:&str,key:Option<&str>)->Result<Value>{
        if source.is_some_and(|x|!x.is_empty()) && !self.get("SELECT seq FROM hub_events WHERE node_id=? AND source_id=?",params![node,source])?.is_null(){
            return Ok(Value::Null)
        }
        let count=self.run("INSERT OR IGNORE INTO hub_events(node_id,source_id,type,data_json,created_at,source_key) VALUES(?,?,?,?,?,?)",
            params![node,source,typ,data.to_string(),now(),key])?;
        if count==0{return Ok(Value::Null)}
        self.event(self.get("SELECT * FROM hub_events WHERE seq=?",[self.db.last_insert_rowid()])?,epoch)
    }
    pub fn append(&self,node:&str,typ:&str,data:&Value,source:Option<&str>,expected_key:Option<&str>)->Result<Value>{
        self.atomic(||{
            let current=self.computer(node)?;
            let key=current["public"].as_str().map(crypto::digest);
            if expected_key.is_some() && key.as_deref()!=expected_key{return Err(Error::Code("authentication_required"))}
            let value=self.append_one(node,typ,data,source,&self.epoch()?,key.as_deref())?;
            self.prune_control()?;
            Ok(value)
        })
    }
    pub fn offset(&self,node:&str,key:&str)->Result<i64>{
        Ok(self.get("SELECT cursor FROM hub_event_offsets WHERE node_id=? AND node_key=?",params![node,key])?.get("cursor").and_then(Value::as_i64).unwrap_or(0))
    }
    pub fn ingest(&self,node:&str,key:&str,from:i64,cursor:i64,rows:&Value)->Result<Value>{
        self.atomic(||{
            let registered=self.computer(node)?;
            if registered.is_null()||crypto::digest(field(&registered,"public")?)!=key{return Err(Error::Code("authentication_required"))}
            let rows=rows.as_array().filter(|xs|xs.len()<=100).ok_or(Error::Code("invalid_event_batch"))?;
            if from<0||cursor<=from{return Err(Error::Code("invalid_event_batch"))}
            let previous=self.offset(node,key)?;
            if from!=previous{return Ok(json!({"cursor":previous,"events":[]}))}
            let mut events=Vec::new();let epoch=self.epoch()?;
            let mut tasks=Vec::new();
            for row in rows {
                let source=field(row,"source_id")?;
                let typ=field(row,"type")?;
                if source.is_empty()||source.len()>128||!matches!(typ,"task_event"|"approval_needed")||!row["data"].is_object(){
                    return Err(Error::Code("invalid_event_batch"))
                }
                let saved=self.append_one(node,typ,&row["data"],Some(source),&epoch,Some(key))?;
                if !saved.is_null(){
                    events.push(saved);
                    if row["data"]["task_id"].is_string(){tasks.push(row["data"]["task_id"].clone());}
                }
            }
            if !tasks.is_empty(){self.index_tasks(&json!(tasks),node)?;}
            self.run("INSERT INTO hub_event_offsets VALUES(?,?,?) ON CONFLICT(node_id,node_key) DO UPDATE SET cursor=excluded.cursor",params![node,key,cursor])?;
            self.prune_control()?;
            Ok(json!({"cursor":cursor,"events":events}))
        })
    }
    pub fn subscriptions(&self,owner:&str)->Result<Value>{
        Ok(json!(self.all("SELECT row_json FROM hub_subscriptions WHERE owner=? ORDER BY id",[owner])?.into_iter().map(|r|parse(field(&r,"row_json")?)).collect::<Result<Vec<_>>>()?))
    }
    pub fn subscription(&self,id:&str)->Result<Value>{
        let row=self.get("SELECT row_json FROM hub_subscriptions WHERE id=?",[id])?;
        if row.is_null(){Ok(row)}else{parse(field(&row,"row_json")?)}
    }
    pub fn subscription_count(&self)->Result<i64>{self.scalar("SELECT count(*) FROM hub_subscriptions",[])}
    pub fn put_subscription(&self,row:&Value)->Result<Value>{
        self.run("INSERT INTO hub_subscriptions VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET row_json=excluded.row_json",
            params![field(row,"id")?,field(row,"owner")?,row.to_string()])?;
        Ok(Value::Null)
    }
    pub fn remove_subscription(&self,id:&str)->Result<Value>{
        self.run("DELETE FROM hub_subscriptions WHERE id=?",[id])?;Ok(Value::Null)
    }
    pub(crate) fn revoke_subscriptions(&self,owner:&str)->Result<()>{
        self.run("DELETE FROM hub_subscriptions WHERE owner=?",[owner])?;
        self.run("DELETE FROM hub_control_requests WHERE owner=?",[owner])?;Ok(())
    }
    pub(crate) fn mutation_prior(&self,owner:&str,request:&str,action:&str,intent:&Value)->Result<Value>{
        let digest=crypto::digest(json!([action,intent]).to_string());
        let row=self.get("SELECT intent_digest,result_json FROM hub_control_requests WHERE owner=? AND request_id=?",params![owner,request])?;
        if row.is_null(){return Ok(row)}
        if row["intent_digest"]!=digest{return Err(Error::Code("operation_id_conflict"))}
        parse(field(&row,"result_json")?)
    }
    pub(crate) fn mutation_save(&self,owner:&str,request:&str,action:&str,intent:&Value,result:&Value)->Result<Value>{
        if result["isError"]!=true&&result.get("error").is_none(){
            let digest=crypto::digest(json!([action,intent]).to_string());
            self.run("INSERT INTO hub_control_requests VALUES(?,?,?,?,?)",params![owner,request,digest,result.to_string(),now()])?;
        }
        Ok(result.clone())
    }
    pub fn mutate_subscription(&self,owner:&str,request:&str,intent:&Value)->Result<Value>{
        self.atomic(||{
            let action="update_event_subscription";
            if self.principal(owner)?["scope"]!="control"{return Err(Error::Code("scope_required"))}
            let prior=self.mutation_prior(owner,request,action,intent)?;
            if !prior.is_null(){return Ok(prior)}
            let op=field(intent,"op")?;
            let result=if op=="subscribe" {
                if self.subscription_count()?>=2048{return Err(Error::Code("hub_subscriptions_full"))}
                let id=uuid::Uuid::new_v4().to_string();
                let cursor=if intent["replay"]=="retained"{0}else{self.sequence()?};
                let mut row=json!({"id":id,"owner":owner,"tasks":intent["tasks"],"cursor":cursor});
                if let Some(target)=intent["target"].as_str(){row["computer_id"]=json!(target)}
                if intent["terminal_only"] == true {
                    row["terminal_only"] = json!(true);
                    if let Some(run) = intent["run_id"].as_str() { row["run_id"] = json!(run); }
                }
                self.put_subscription(&row)?;
                json!({"id":id,"cursor":cursor})
            }else if op=="ack"||op=="unsubscribe"{
                let id=field(intent,"id")?;
                let mut row=self.subscription(id)?;
                if row["owner"]!=owner{return Err(Error::Code("subscription_not_found"))}
                if op=="unsubscribe"{self.remove_subscription(id)?;}
                else{
                    let cursor=int(&intent["cursor"])?;
                    if cursor<0||cursor>self.sequence()?{return Err(Error::Code("invalid_args"))}
                    row["cursor"]=json!(cursor.max(int(&row["cursor"])?));self.put_subscription(&row)?;
                }
                json!({"id":id,"cursor":row["cursor"]})
            }else{return Err(Error::Code("invalid_args"))};
            self.mutation_save(owner,request,action,intent,&result)
        })
    }
}
