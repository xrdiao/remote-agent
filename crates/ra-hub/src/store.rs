use crate::{Error, Result, crypto};
use rusqlite::{Connection, OpenFlags, Params, OptionalExtension, params, types::ValueRef};
use serde_json::{Value, Map, json};
use std::{fs::{self, File, OpenOptions, TryLockError}, path::Path, time::{SystemTime, UNIX_EPOCH}};

pub(crate) const WEEK: i64 = 7*86_400_000;
pub(crate) const LIMIT: i64 = 50_000;
pub(crate) fn now()->i64 {SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64}
pub(crate) fn str_at(v:&Value)->Result<&str>{v.as_str().ok_or(Error::Code("invalid_hub_args"))}
pub(crate) fn field<'a>(v:&'a Value,k:&str)->Result<&'a str>{str_at(&v[k])}
pub(crate) fn int(v:&Value)->Result<i64>{v.as_i64().ok_or(Error::Code("invalid_hub_args"))}
pub(crate) fn parse(s:&str)->Result<Value>{Ok(serde_json::from_str(s)?)}
pub(crate) fn canonical(v:&Value)->Value {
    if let Some(xs)=v.as_array(){Value::Array(xs.iter().map(canonical).collect())}
    else if let Some(obj)=v.as_object(){
        let mut keys:Vec<_>=obj.keys().collect();
        keys.sort_by(|a,b|a.encode_utf16().cmp(b.encode_utf16()));
        Value::Object(keys.into_iter().map(|k|(k.clone(),canonical(&obj[k]))).collect())
    }else{v.clone()}
}
fn row_to_json(row:&rusqlite::Row<'_>)->rusqlite::Result<Value>{
    let mut map=Map::new();
    for i in 0..row.as_ref().column_count(){
        let v=match row.get_ref(i)?{
            ValueRef::Null=>Value::Null,ValueRef::Integer(n)=>json!(n),ValueRef::Real(n)=>json!(n),
            ValueRef::Text(s)=>json!(String::from_utf8_lossy(s)),ValueRef::Blob(_)=>Value::Null
        };
        map.insert(row.as_ref().column_name(i)?.into(),v);
    }
    Ok(Value::Object(map))
}
pub struct Store{pub(crate) db:Connection,pub initial_recovery:Option<String>,_owner:File}
impl Store {
    pub fn open(file:&Path,initialize:bool)->Result<Self>{
        if !file.is_absolute(){return Err(Error::Code("hub_data_dir_must_be_absolute"))}
        let parent=file.parent().ok_or(Error::Code("hub_private_storage_required"))?;
        let dir=fs::symlink_metadata(parent)?;
        if !dir.is_dir(){return Err(Error::Code("hub_private_storage_required"))}
        #[cfg(unix)]{use std::os::unix::fs::MetadataExt;
            // SAFETY: geteuid takes no pointers and has no side effects.
            if dir.uid()!=unsafe{libc::geteuid()} || dir.mode()&0o077!=0 {return Err(Error::Code("hub_private_storage_required"))}
        }
        let lock = parent.join("hub-instance.lock");
        if fs::symlink_metadata(&lock).is_ok_and(|meta| !meta.is_file()){
            return Err(Error::Code("hub_private_storage_required"))
        }
        let mut options=OpenOptions::new();
        options.read(true).write(true).create(true);
        #[cfg(unix)]{use std::os::unix::fs::OpenOptionsExt;options.mode(0o600).custom_flags(libc::O_NOFOLLOW);}
        let owner=options.open(lock)?;
        let meta=owner.metadata()?;
        if !meta.is_file(){return Err(Error::Code("hub_private_storage_required"))}
        #[cfg(unix)]{use std::os::unix::fs::MetadataExt;
            if meta.nlink()!=1 || meta.uid()!=unsafe{libc::geteuid()} || meta.mode()&0o077!=0 {return Err(Error::Code("hub_private_storage_required"))}
        }
        owner.try_lock().map_err(|error|match error {
            TryLockError::WouldBlock => Error::Code("hub_admin_already_running"),
            TryLockError::Error(error) => error.into(),
        })?;
        if initialize && !file.exists(){
            let mut options=OpenOptions::new();options.write(true).create_new(true);
            #[cfg(unix)]{use std::os::unix::fs::OpenOptionsExt;options.mode(0o600).custom_flags(libc::O_NOFOLLOW);}
            options.open(file)?;
        }
        let meta=fs::symlink_metadata(file)?;
        if !meta.is_file(){return Err(Error::Code("hub_private_storage_required"))}
        #[cfg(unix)]{use std::os::unix::fs::MetadataExt;
            if meta.nlink()!=1 || meta.uid()!=unsafe{libc::geteuid()} || meta.mode()&0o077!=0 {return Err(Error::Code("hub_private_storage_required"))}
        }
        let db=Connection::open_with_flags(file,OpenFlags::SQLITE_OPEN_READ_WRITE|OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        db.busy_timeout(std::time::Duration::from_secs(3))?;
        let s=Self{db,initial_recovery:None,_owner:owner};
        if !s.get("SELECT 1 FROM sqlite_master WHERE name='computers'",[])?.is_null(){return Err(Error::Code("hub_v2_requires_new_data_dir"))}
        s.db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;")?;
        s.db.execute_batch(include_str!("schema.sql"))?;
        if !s.all("PRAGMA table_info(receipts)",[])?.iter().any(|r|r["name"]=="last_access_at"){
            s.db.execute_batch("ALTER TABLE receipts ADD COLUMN last_access_at INTEGER")?;
        }
        s.db.execute_batch("CREATE INDEX IF NOT EXISTS receipt_access ON receipts(COALESCE(last_access_at,created_at),id)")?;
        let initial=s.atomic(||{
            s.db.execute_batch("DROP TABLE IF EXISTS pairing_sessions")?;
            s.run("INSERT OR IGNORE INTO task_index(task_id,computer_id,last_seen_at,expires_at) SELECT task_id,computer_id,COALESCE(last_access_at,created_at),expires_at FROM receipts WHERE action='__task_snapshot__' AND task_id IS NOT NULL AND expires_at>?",[now()])?;
            s.db.execute_batch("DELETE FROM receipts WHERE action='__task_snapshot__'; DROP INDEX IF EXISTS receipt_snapshot_task;")?;
            let columns = s.all("PRAGMA table_info(receipts)",[])?;
            if !columns.iter().any(|r|r["name"]=="generation"){
                s.db.execute_batch("ALTER TABLE receipts ADD COLUMN generation INTEGER NOT NULL DEFAULT 1;
                    ALTER TABLE receipts ADD COLUMN unapplied INTEGER NOT NULL DEFAULT 0;")?;
            }
            if !columns.iter().any(|r|r["name"]=="target_key"){
                s.db.execute_batch("ALTER TABLE receipts ADD COLUMN target_key TEXT")?;
            }
            s.initialize_retention()?;
            s.initialize_agent_mailboxes()?;
            s.prune_tasks(now())?;
            let present=!s.key()?.is_null();
            if initialize {
                if present{return Err(Error::Code("hub_already_initialized"))}
                Ok(Some(s.create_owner()?))
            }else if !present{Err(Error::Code("hub_not_initialized"))}else{Ok(None)}
        })?;
        Ok(Self{initial_recovery:initial,..s})
    }
    pub(crate) fn get<P:Params>(&self,sql:&str,args:P)->Result<Value>{
        Ok(self.db.prepare_cached(sql)?.query_row(args,row_to_json).optional()?.unwrap_or(Value::Null))
    }
    pub(crate) fn all<P:Params>(&self,sql:&str,args:P)->Result<Vec<Value>>{
        Ok(self.db.prepare_cached(sql)?.query_map(args,row_to_json)?.collect::<rusqlite::Result<Vec<_>>>()?)
    }
    pub(crate) fn run<P:Params>(&self,sql:&str,args:P)->Result<usize>{Ok(self.db.prepare_cached(sql)?.execute(args)?)}
    pub(crate) fn scalar<P:Params>(&self,sql:&str,args:P)->Result<i64>{Ok(self.db.prepare_cached(sql)?.query_row(args,|r|r.get(0))?)}
    pub(crate) fn atomic<T>(&self,f:impl FnOnce()->Result<T>)->Result<T>{
        if !self.db.is_autocommit(){return f()}
        self.db.execute_batch("BEGIN IMMEDIATE")?;
        match f(){
            Ok(v)=>{if let Err(e)=self.db.execute_batch("COMMIT"){let _=self.db.execute_batch("ROLLBACK");return Err(e.into())}Ok(v)},
            Err(e)=>{let _=self.db.execute_batch("ROLLBACK");Err(e)}
        }
    }
    pub fn key(&self)->Result<Value>{self.get("SELECT private_key AS private,public_key AS public,recovery_digest AS recovery FROM hub_meta WHERE id=1",[])}
    fn create_owner(&self)->Result<String>{
        let recovery=crypto::random_secret()?;
        let k=crypto::key_pair()?;
        self.run("INSERT INTO hub_meta VALUES(1,?,?,?,?)",params![field(&k,"private")?,field(&k,"public")?,crypto::digest(&recovery),now()])?;
        Ok(recovery)
    }
    pub fn cli()->Value{json!({"id":"local-cli","role":"owner","scope":"control","targets":["*"],"can_initiate_pairing":true})}
    pub fn administer(&self, actor:&Value, command:&str, intent:&Value)->Result<Value>{
        self.atomic(||{
            let owner = match actor["kind"].as_str(){
                Some("local-cli") => "local-cli",
                Some("owner") => {
                    let id=field(actor,"id")?;
                    let current=self.admin(id)?;
                    if current.is_null() || current["public"]!=actor["public"] || current["origin"]!=actor["origin"] {
                        return Err(Error::Code("authorization_revoked"))
                    }
                    id
                }
                _ => return Err(Error::Code("authorization_revoked")),
            };
            match command {
                "open-enrollment"=>self.open_enrollment(owner,field(intent,"kind")?,&intent["preset"],field(intent,"subject")?),
                "decide"=>self.decide(field(intent,"id")?,intent["approve"].as_bool().ok_or(Error::Code("invalid_hub_args"))?),
                "set-node"=>self.set_node(field(intent,"target")?,&intent["fields"]),
                "set-principal"=>self.set_principal(field(intent,"id")?,&intent["fields"]),
                "set-channel-route"=>self.set_channel_route(intent),
                "revoke"=>Ok(json!(self.revoke(field(intent,"kind")?,field(intent,"id")?)?)),
                "recover" if owner=="local-cli"=>Ok(json!(self.recover(field(intent,"code")?)?)),
                _=>Err(Error::Code("unknown_hub_command")),
            }
        })
    }
    fn decode_node(mut row:Value)->Result<Value>{
        if row.is_null(){return Ok(row)}
        row["id"]=row["computer_id"].clone();row["public"]=row["public_key"].clone();row["label"]=row["alias"].clone();
        row["tags"]=parse(field(&row,"tags_json")?)?;row["peer_targets"]=parse(field(&row,"peer_targets_json")?)?;
        row["can_control_peers"]=json!(row["can_control_peers"].as_i64()==Some(1));
        Ok(row)
    }
    pub fn computer(&self,id:&str)->Result<Value>{Self::decode_node(self.get("SELECT * FROM nodes WHERE computer_id=?",[id])?)}
    pub fn resolve(&self,target:&str)->Result<Value>{
        if crypto::valid_computer(target){self.computer(target)}
        else{Self::decode_node(self.get("SELECT * FROM nodes WHERE alias=?",[target])?)}
    }
    pub fn computers(&self)->Result<Value>{
        Ok(json!(self.all("SELECT * FROM nodes ORDER BY alias,computer_id",[])?.into_iter().map(Self::decode_node).collect::<Result<Vec<_>>>()?))
    }
    pub(crate) fn principal_row(&self,id:&str)->Result<Value>{self.get("SELECT * FROM principals WHERE id=?",[id])}
    pub(crate) fn view_principal(row:Value)->Result<Value>{
        if row.is_null(){return Ok(row)}
        Ok(json!({"id":row["id"],"label":row["label"],"role":row["role"],"scope":row["scope"],
            "targets":parse(field(&row,"targets_json")?)?,"can_initiate_pairing":row["can_initiate_pairing"].as_i64()==Some(1)}))
    }
    pub fn principal(&self,id:&str)->Result<Value>{Self::view_principal(self.principal_row(id)?)}
    pub fn principals(&self)->Result<Value>{
        Ok(json!(self.all("SELECT * FROM principals ORDER BY label,id",[])?.into_iter().map(Self::view_principal).collect::<Result<Vec<_>>>()?))
    }
    pub fn set_principal(&self,id:&str,fields:&Value)->Result<Value>{
        self.atomic(||{
            let row=self.principal_row(id)?;
            if row["role"]!="agent"{return Err(Error::Code("principal_not_found"))}
            if !fields.is_object(){return Err(Error::Code("invalid_principal_policy"))}
            let label=choose(fields,"label",&row["label"]);
            let scope=choose(fields,"scope",&row["scope"]);
            let defaults=parse(field(&row,"targets_json")?)?;
            let targets=choose(fields,"targets",&defaults);
            let initial=json!(row["can_initiate_pairing"].as_i64()==Some(1));
            let can=choose(fields,"can_initiate_pairing",&initial);
            let valid_label=label.as_str().filter(|s|!s.trim().is_empty()&&s.encode_utf16().count()<=80&&!s.chars().any(|c|c<='\u{1f}'||c=='\u{7f}'));
            if valid_label.is_none()||!matches!(scope.as_str(),Some("read"|"control"))||!valid_list(targets)||!can.is_boolean(){
                return Err(Error::Code("invalid_principal_policy"))
            }
            self.run("UPDATE principals SET label=?,scope=?,targets_json=?,can_initiate_pairing=? WHERE id=?",
                params![valid_label.unwrap().trim(),str_at(scope)?,targets.to_string(),can.as_bool().unwrap(),id])?;
            self.principal(id)
        })
    }
    pub fn admin(&self,id:&str)->Result<Value>{let mut row=self.principal_row(id)?;if row["role"]!="owner"{return Ok(Value::Null)}row["public"]=row["public_key_or_client"].clone();Ok(row)}
    pub fn admin_ids(&self)->Result<Value>{Ok(json!(self.all("SELECT id FROM principals WHERE role='owner' ORDER BY id",[])?.into_iter().map(|r|r["id"].clone()).collect::<Vec<_>>()))}
    pub fn grant(&self,id:&str)->Result<Value>{
        let mut row=self.principal_row(id)?;
        if row["role"]!="agent"{return Ok(Value::Null)}
        row["client"]=row["public_key_or_client"].clone();row["scope"]=json!(if row["scope"]=="control"{"ra:read ra:control"}else{"ra:read"});
        Ok(row)
    }
    pub fn grants(&self)->Result<Value>{Ok(json!(self.all("SELECT id,public_key_or_client AS client,scope FROM principals WHERE role='agent' ORDER BY id",[])?))}
    pub fn update_manifest(&self,id:&str,m:&Value)->Result<Value>{
        self.run("UPDATE nodes SET platform=?,root=?,relay_version=?,last_seen_at=? WHERE computer_id=?",params![m["platform"].as_str(),m["root"].as_str(),m["relay_version"].as_str(),now(),id])?;
        Ok(Value::Null)
    }
    pub fn set_node(&self,target:&str,fields:&Value)->Result<Value>{
        self.atomic(||{
            let node=self.resolve(target)?;
            if node.is_null(){return Err(Error::Code("unknown_target"))}
            let f=node_fields(fields,&node)?;
            let id=field(&node,"id")?;
            if !self.get("SELECT 1 FROM nodes WHERE alias=? AND computer_id<>?",params![f.alias,id])?.is_null(){return Err(Error::Code("alias_taken"))}
            self.run("UPDATE nodes SET alias=?,tags_json=?,inbound=?,can_control_peers=?,peer_targets_json=? WHERE computer_id=?",params![f.alias,f.tags,f.inbound,f.can_control_peers,f.peer_targets,id])?;
            self.computer(id)
        })
    }
    pub fn revoke(&self,kind:&str,id:&str)->Result<bool>{
        self.atomic(||{
            if kind=="node"{
                let row=self.resolve(id)?;
                if row.is_null(){return Ok(false)}
                self.run("UPDATE hub_events SET source_key=? WHERE node_id=? AND source_key IS NULL",
                    params![crypto::digest(field(&row,"public")?),field(&row,"id")?])?;
                Ok(self.run("DELETE FROM nodes WHERE computer_id=?",[field(&row,"id")?])?>0)
            }else if kind=="agent"||kind=="owner"{
                let deleted=self.run("DELETE FROM principals WHERE role=? AND id=?",params![kind,id])?>0;
                if deleted{
                    self.run("DELETE FROM enrollment_windows WHERE initiator=?",[id])?;
                    self.run("UPDATE authorization_requests SET state='denied' WHERE initiator=? AND state='pending'",[id])?;
                    self.revoke_subscriptions(id)?;
                }
                Ok(deleted)
            }else{Err(Error::Code("invalid_revoke_target"))}
        })
    }
    pub fn recover(&self,code:&str)->Result<String>{
        self.atomic(||{
            if !crypto::equal_secret_digest(&crypto::digest(code),field(&self.key()?,"recovery")?){return Err(Error::Code("invalid_recovery_code"))}
            self.db.execute_batch("DELETE FROM authorization_requests; DELETE FROM enrollment_windows; DELETE FROM hub_events; DELETE FROM hub_event_offsets; DELETE FROM hub_subscriptions; DELETE FROM hub_control_requests; DELETE FROM principals; DELETE FROM nodes; DELETE FROM task_index; DELETE FROM hub_meta;")?;
            self.create_owner()
        })
    }
}
pub(crate) fn choose<'a>(obj:&'a Value,key:&str,default:&'a Value)->&'a Value{if obj[key].is_null(){default}else{&obj[key]}}
pub(crate) fn valid_list(v:&Value)->bool{
    v.as_array().is_some_and(|xs|xs.len()<=128&&xs.iter().all(|x|x.as_str().is_some_and(|s|
        !s.is_empty()&&s.len()<=80&&s.bytes().all(|c|c.is_ascii_alphanumeric()||b"_.:* -".contains(&c)))))
}
pub(crate) struct NodeFields {pub alias:String,pub tags:String,pub inbound:String,pub can_control_peers:bool,pub peer_targets:String}
pub(crate) fn node_fields(input:&Value,current:&Value)->Result<NodeFields>{
    if !input.is_object(){return Err(Error::Code("invalid_node_policy"))}
    let alias=input.get("alias").unwrap_or(&current["alias"]);
    let empty=json!([]);let off=json!("off");let no=json!(false);let any=json!(["*"]);
    let tags=input.get("tags").unwrap_or(choose(current,"tags",&empty));
    let inbound=input.get("inbound").unwrap_or(choose(current,"inbound",&off));
    let can=input.get("can_control_peers").unwrap_or(choose(current,"can_control_peers",&no));
    let peers=input.get("peer_targets").unwrap_or(choose(current,"peer_targets",&any));
    let a=alias.as_str().unwrap_or("");
    if a.is_empty()||a.len()>64||!a.as_bytes()[0].is_ascii_alphanumeric()||
        !a.bytes().all(|c|c.is_ascii_alphanumeric()||b"_.-".contains(&c))||crypto::valid_computer(a)||
        !matches!(inbound.as_str(),Some("off"|"read"|"control"))||!can.is_boolean()||!valid_list(tags)||!valid_list(peers){
        return Err(Error::Code("invalid_node_policy"))
    }
    Ok(NodeFields{alias:a.into(),tags:tags.to_string(),inbound:str_at(inbound)?.into(),can_control_peers:can.as_bool().unwrap(),peer_targets:peers.to_string()})
}

#[cfg(test)]
mod tests{
    use super::*;
    struct Temp(std::path::PathBuf);
    impl Temp{
        fn new()->Self{
            let p=std::env::temp_dir().join(format!("ra-hub-test-{}",uuid::Uuid::new_v4()));
            #[cfg(unix)]{use std::os::unix::fs::DirBuilderExt;fs::DirBuilder::new().mode(0o700).create(&p).unwrap();}
            #[cfg(not(unix))]fs::create_dir(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for Temp{fn drop(&mut self){let _=fs::remove_dir_all(&self.0);}}
    fn enroll_node(store:&Store,id:&str,alias:&str)->String{
        let key=crypto::key_pair().unwrap()["public"].as_str().unwrap().to_owned();
        let verifier="A".repeat(43);
        let identity=json!({"key":key,"label":alias,"challenge":crypto::challenge(&verifier)});
        store.open_enrollment("local-cli","node",&json!({"alias":alias,"inbound":"control"}),id).unwrap();
        let request=store.request_enrollment("node",id,&identity).unwrap();
        let request_id=request["id"].as_str().unwrap();
        store.decide(request_id,true).unwrap();
        let approved=store.enrollment_status(request_id,"node",id,&identity).unwrap();
        let mut redeem=identity.clone();redeem["request_id"]=json!(request_id);redeem["code"]=approved["code"].clone();redeem["code_verifier"]=json!("B".repeat(43));
        assert_eq!(store.redeem("node",id,&redeem).unwrap_err().code(),"invalid_grant");
        redeem["code_verifier"]=json!(verifier);
        assert_eq!(store.redeem("node",id,&redeem).unwrap()["device"],id);
        assert_eq!(store.redeem("node",id,&redeem).unwrap()["device"],id);
        key
    }
    #[test]
    fn transaction_fence_and_cursor_survive_restart(){
        let temp=Temp::new();let file=temp.0.join("hub.sqlite");
        let target="aaaaaaaaaaaaaaaa";let other="bbbbbbbbbbbbbbbb";
        let store=Store::open(&file,true).unwrap();
        let key=enroll_node(&store,target,"target");enroll_node(&store,other,"other");
        let digest=crypto::digest(&key);
        let first=store.reserve(target,"principal","run_command",None,"stable",&json!({"command":"echo ok"}),true,None,None).unwrap();
        let row=&first["row"];
        assert_eq!(first["fresh"],true);
        assert!(store.bind_operation(row,"operation",Some("task")).unwrap());
        store.run("UPDATE receipts SET expires_at=0 WHERE id=?",[row["id"].as_i64().unwrap()]).unwrap();
        let events=json!([{"source_id":"evt-1","type":"task_event","data":{"task_id":"task","hub_event_owner":"principal"}}]);
        let before=store.sequence().unwrap();
        let invalid=json!([events[0],{"source_id":"invalid","type":"invalid","data":{}}]);
        assert_eq!(store.ingest(target,&digest,0,2,&invalid).unwrap_err().code(),"invalid_event_batch");
        assert_eq!(store.sequence().unwrap(),before);
        assert_eq!(store.offset(target,&digest).unwrap(),0);
        assert_eq!(store.ingest(target,&digest,0,1,&events).unwrap()["events"].as_array().unwrap().len(),1);
        drop(store);
        let store=Store::open(&file,false).unwrap();
        store.prune_task_index().unwrap();
        assert_eq!(store.find_operation(target,"principal",Some("run_command"),None,Some("stable")).unwrap()["op"],"operation");
        assert_eq!(store.reserve(other,"principal","run_command",None,"stable",&json!({"command":"echo ok"}),true,None,None).unwrap_err().code(),"operation_id_conflict");
        assert_eq!(store.offset(target,&digest).unwrap(),1);
        assert!(store.ingest(target,&digest,0,1,&events).unwrap()["events"].as_array().unwrap().is_empty());
        let head=store.sequence().unwrap();
        assert!(store.revoke("node",target).unwrap());
        assert_eq!(store.ingest(target,&digest,1,2,&events).unwrap_err().code(),"authentication_required");
        assert_eq!(store.sequence().unwrap(),head);
        assert_eq!(store.offset(target,&digest).unwrap(),1);
    }

    #[test]
    fn an_unapplied_generation_keeps_the_original_identity_and_target() {
        let temp=Temp::new(); let file=temp.0.join("hub.sqlite");
        let target="aaaaaaaaaaaaaaaa"; let other="bbbbbbbbbbbbbbbb";
        let intent=json!({"task_id":"task"});
        let store=Store::open(&file,true).unwrap();
        let first=store.reserve(target,"principal","cancel_task",None,"stable",&intent,true,None,None).unwrap();
        assert!(store.mark_unapplied(&first["row"]).unwrap());
        drop(store);
        let store=Store::open(&file,false).unwrap();
        assert_eq!(store.find_operation(target,"principal",Some("cancel_task"),None,Some("stable")).unwrap()["unapplied"],1);
        assert_eq!(store.reserve(other,"principal","cancel_task",None,"stable",&intent,true,None,None).unwrap_err().code(),"operation_id_conflict");
        assert_eq!(store.reserve(target,"principal","cancel_task",None,"stable",&json!({"task_id":"other"}),true,None,None).unwrap_err().code(),"operation_id_conflict");
        let retry=store.reserve(target,"principal","cancel_task",None,"stable",&intent,true,None,None).unwrap();
        assert_eq!(retry["row"]["id"],first["row"]["id"]);
        assert_eq!(retry["row"]["generation"],2);
        assert_eq!(store.reserve(target,"principal","cancel_task",None,"stable",&intent,true,None,None).unwrap()["fresh"],false);
        assert!(!store.mark_unapplied(&first["row"]).unwrap());
        assert!(!store.bind_operation(&first["row"],"stale",None).unwrap());
        assert!(store.bind_operation(&retry["row"],"confirmed",None).unwrap());
        assert!(!store.mark_unapplied(&retry["row"]).unwrap());
        let original_key = crypto::digest(enroll_node(&store,target,"target"));
        let bound=store.reserve(target,"principal","cancel_task",None,"bound",&intent,true,Some(&original_key),None).unwrap();
        assert!(store.mark_unapplied(&bound["row"]).unwrap());
        assert!(store.revoke("node",target).unwrap());
        let new_key = crypto::digest(enroll_node(&store,target,"target"));
        assert_ne!(new_key,original_key);
        assert_eq!(store.reserve(target,"principal","cancel_task",None,"bound",&intent,true,Some(&new_key),None).unwrap_err().code(),
            "operation_id_conflict");
    }

    #[test]
    fn snapshot_overflow_cannot_evict_business_events() {
        let temp=Temp::new(); let file=temp.0.join("hub.sqlite");
        let target="aaaaaaaaaaaaaaaa";
        let store=Store::open(&file,true).unwrap();
        store.append(target,"task_event",&json!({"task_id":"first"}),Some("first"),None).unwrap();
        let overflow = |typ| {
            store.atomic(|| store.run(
                "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<50000)
                 INSERT INTO hub_events(node_id,type,data_json,created_at) SELECT ?1,?2,'{}',0 FROM n",
                params![target,typ])).unwrap();
        };
        overflow("node_snapshot");
        store.append(target,"node_snapshot",&json!({}),None,None).unwrap();
        assert_eq!(store.oldest().unwrap(),1);
        assert_eq!(store.scan(0,1).unwrap()[0]["data"]["task_id"],"first");
        assert_eq!(store.scalar("SELECT count(*) FROM hub_events WHERE type='node_snapshot'",[]).unwrap(),1024);
        let first_overflow = store.sequence().unwrap() + 1;
        overflow("task_event");
        store.append(target,"task_event",&json!({}),Some("new"),None).unwrap();
        assert_eq!(store.oldest().unwrap(),first_overflow + 1);
        assert_eq!(store.scalar("SELECT count(*) FROM hub_events WHERE type='task_event'",[]).unwrap(),LIMIT);
        let oldest=store.oldest().unwrap();
        drop(store);
        assert_eq!(Store::open(&file,false).unwrap().oldest().unwrap(),oldest);
    }
}
