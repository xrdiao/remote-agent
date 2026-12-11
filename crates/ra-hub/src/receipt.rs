use crate::{Error, Result, crypto};
use crate::store::{Store, field, now, int, canonical, WEEK, LIMIT};
use rusqlite::params;
use serde_json::{Value,json};

const RECEIPT:&str="SELECT *,computer_id AS computer,principal_id AS client,operation_id AS op,request_digest AS request,intent_digest AS digest,created_at AS created FROM receipts";
impl Store {
    // Request identities are durable fences, not an expiring result cache.
    // The executing Core remains the only result/task ledger. Expiring these
    // bindings would permit a stale request ID to execute on another node.
    pub(crate) fn prune_tasks(&self,t:i64)->Result<()>{
        self.run("DELETE FROM task_index WHERE expires_at<=?",[t])?;
        if self.scalar("SELECT count(*) FROM task_index",[])?>LIMIT{
            self.run("DELETE FROM task_index WHERE (task_id,computer_id) IN (SELECT task_id,computer_id FROM task_index ORDER BY last_seen_at DESC,task_id,computer_id LIMIT -1 OFFSET ?)",[LIMIT])?;
        }
        Ok(())
    }
    pub fn prune_task_index(&self)->Result<bool>{
        self.atomic(||{self.prune_tasks(now())?;Ok(true)})
    }
    pub fn route_receipt(&self,client:&str,action:Option<&str>,operation:Option<&str>,request:Option<&str>)->Result<Value>{
        let rows=if let Some(op)=operation{
            self.all("SELECT DISTINCT computer_id FROM receipts WHERE principal_id=? AND operation_id=?",params![client,op])?
        }else if let (Some(action),Some(request))=(action,request){
            let request=crypto::digest(request);
            let mut rows=self.all("SELECT DISTINCT computer_id FROM receipts WHERE principal_id=? AND action=? AND request_digest=?",params![client,action,request])?;
            let ticket=self.get("SELECT r.computer_id,1 AS ticket_required FROM hub_ticket_routes t JOIN receipts r ON r.id=t.receipt_id
                WHERE t.principal_id=? AND t.action=? AND t.request_digest=?",params![client,action,request])?;
            if !ticket.is_null(){ rows.push(ticket); }
            rows
        }else{vec![]};Ok(json!(rows))
    }
    pub fn find_operation(&self,computer:&str,client:&str,action:Option<&str>,operation:Option<&str>,request:Option<&str>)->Result<Value>{
        let row=if let Some(op)=operation{
            self.get(&format!("{RECEIPT} WHERE computer_id=? AND principal_id=? AND operation_id=?"),params![computer,client,op])?
        }else if let Some(request)=request{
            self.get(&format!("{RECEIPT} WHERE computer_id=? AND principal_id=? AND action=? AND request_digest=?"),params![computer,client,action,crypto::digest(request)])?
        }else{Value::Null};Ok(row)
    }
    pub fn owns_task(&self,computer:&str,principal:&str,task:&str)->Result<bool>{
        Ok(!self.get("SELECT 1 FROM receipts WHERE task_id=? AND computer_id=? AND principal_id=?",params![task,computer,principal])?.is_null())
    }
    pub fn task_targets(&self,task:&str)->Result<Value>{
        let t=now();Ok(json!(self.all("SELECT computer_id FROM task_index WHERE task_id=? AND expires_at>? UNION SELECT computer_id FROM receipts WHERE task_id=?",params![task,t,task])?))
    }
    pub fn index_tasks(&self,tasks:&Value,computer:&str)->Result<bool>{
        if !crypto::valid_computer(computer){return Ok(false)}
        let tasks=tasks.as_array().ok_or(Error::Code("invalid_hub_args"))?;
        self.atomic(||{
            let t=now();
            let mut rows=0;
            for id in tasks.iter().filter_map(Value::as_str).filter(|id|!id.is_empty()&&id.encode_utf16().count()<=256){
                rows+=self.run("INSERT INTO task_index(task_id,computer_id,last_seen_at,expires_at) VALUES(?,?,?,?)
                    ON CONFLICT(task_id,computer_id) DO UPDATE SET last_seen_at=excluded.last_seen_at,expires_at=excluded.expires_at",params![id,computer,t,t+WEEK])?;
            }
            if rows>0&&self.scalar("SELECT count(*) FROM task_index",[])?>LIMIT{self.prune_tasks(t)?;}
            Ok(rows>0)
        })
    }
    pub fn bind_operation(&self,row:&Value,op:&str,task:Option<&str>)->Result<bool>{
        self.atomic(||{
            let current=self.get(&format!("{RECEIPT} WHERE id=? AND computer_id=? AND principal_id=? AND action=? AND request_digest=?"),
                params![int(&row["id"])?,field(row,"computer")?,field(row,"client")?,field(row,"action")?,field(row,"request")?])?;
            if current.is_null()||current["digest"]!=row["digest"]||current["generation"]!=row["generation"]||current["unapplied"]!=0{return Ok(false)}
            if !current["op"].is_null(){
                if current["op"]==op{return Ok(true)}return Ok(false)
            }
            Ok(self.run("UPDATE receipts SET operation_id=?,task_id=?,last_access_at=? WHERE id=?",params![op,task,now(),int(&current["id"])?])?==1)
        })
    }
    pub fn mark_unapplied(&self,row:&Value)->Result<bool>{
        Ok(self.run("UPDATE receipts SET unapplied=1 WHERE id=? AND computer_id=? AND principal_id=?
            AND intent_digest=? AND generation=? AND operation_id IS NULL AND unapplied=0",
            params![int(&row["id"])?,field(row,"computer")?,field(row,"client")?,field(row,"digest")?,int(&row["generation"])?])?==1)
    }
    pub fn reserve(&self,computer:&str,client:&str,action:&str,operation:Option<&str>,request_id:&str,intent:&Value,can_dispatch:bool,key:Option<&str>,ticket_actor:Option<&str>)->Result<Value>{
        self.atomic(||{
            if let Some(expected)=key {
                let node=self.computer(computer)?;
                if node["public"].as_str().map(crypto::digest).as_deref()!=Some(expected){
                    return Err(Error::Code("authentication_required"))
                }
            }
            let t=now();
            let request=crypto::digest(request_id);
            let route_actor=ticket_actor.unwrap_or(client);
            let route=self.get("SELECT receipt_id FROM hub_ticket_routes WHERE principal_id=? AND action=? AND request_digest=?",
                params![route_actor,action,request])?;
            if ticket_actor.is_none()&&!route.is_null(){
                return Err(Error::Code("invalid_receipt_reference"))
            }
            if let Some(actor)=ticket_actor {
                if !self.get("SELECT 1 FROM receipts WHERE principal_id=? AND action=? AND request_digest=?",
                    params![actor,action,request])?.is_null(){
                    return Err(Error::Code("operation_id_conflict"))
                }
            }
            let link_ticket=|row:&Value|->Result<()>{
                if let Some(actor)=ticket_actor {
                    let id=int(&row["id"])?;
                    if route.is_null(){
                        self.run("INSERT INTO hub_ticket_routes VALUES(?,?,?,?)",params![actor,action,request,id])?;
                    }else if route["receipt_id"]!=id {
                        return Err(Error::Code("operation_id_conflict"))
                    }
                }
                Ok(())
            };
            let digest=crypto::hmac_hex(field(&self.key()?,"private")?,&canonical(&json!([action,intent])).to_string());
            let by_op=if let Some(op)=operation{
                self.get(&format!("{RECEIPT} WHERE computer_id=? AND operation_id=?"),params![computer,op])?
            }else{Value::Null};
            if !self.get("SELECT 1 FROM receipts WHERE principal_id=? AND action=? AND request_digest=? AND computer_id<>?",params![client,action,request,computer])?.is_null(){
                return Err(Error::Code("operation_id_conflict"))
            }
            let by_request=self.get(&format!("{RECEIPT} WHERE computer_id=? AND principal_id=? AND action=? AND request_digest=?"),params![computer,client,action,request])?;
            let seen=if by_op.is_null(){by_request}else{by_op};
            if !seen.is_null(){
                if seen["client"]!=client||seen["digest"]!=digest||seen["request"]!=request||
                    operation.is_some_and(|op|seen["op"]!=op)
                    || seen["target_key"].as_str().is_some_and(|original|Some(original)!=key)
                    {return Err(Error::Code("operation_id_conflict"))}
                link_ticket(&seen)?;
                if seen["unapplied"] == 1 && can_dispatch {
                    let id=int(&seen["id"])?;
                    self.run("UPDATE receipts SET unapplied=0,generation=generation+1 WHERE id=?",[id])?;
                    return Ok(json!({"row":self.get(&format!("{RECEIPT} WHERE id=?"),[id])?,"fresh":true}))
                }
                return Ok(json!({"row":seen,"fresh":false}))
            }
            if !route.is_null(){return Err(Error::Code("operation_id_conflict"))}
            if !can_dispatch{return Ok(Value::Null)}
            self.run("INSERT INTO receipts(computer_id,principal_id,action,operation_id,request_digest,intent_digest,created_at,expires_at,last_access_at,target_key) VALUES(?,?,?,?,?,?,?,?,?,?)",
                params![computer,client,action,operation,request,digest,t,t+WEEK,t,key])?;
            let id=self.db.last_insert_rowid();
            let row=self.get(&format!("{RECEIPT} WHERE id=?"),[id])?;
            link_ticket(&row)?;
            Ok(json!({"row":row,"fresh":true}))
        })
    }
}
