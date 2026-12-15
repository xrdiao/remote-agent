//! Project authorized recipients from Core objects. Group expansion and all
//! deliveries use the caller's transaction and the original operation key.
use super::*;
use std::collections::{BTreeMap, HashSet};

fn missing() -> Error { Error::invalid("mailbox_not_found") }

fn rows<'a>(row:&'a Value, key:&str)->&'a [Value] {
    row[key].as_array().map(Vec::as_slice).unwrap_or_default()
}
fn find<'a>(run:&'a Value, name:&str, id:&str)->Option<&'a Value> {
    rows(run,name).iter().find(|row| row["id"]==id)
}
fn member<'a>(run:&'a Value, a:&Value)->Option<&'a str> {
    if a["kind"]=="main" { return Some("main"); }
    if let Some(assignment)=string(a,"assignmentId").and_then(|id|find(run,"assignments",id)) {
        return string(assignment,"agentId");
    }
    let t = find(run,"tasks",string(a,"taskId")?)?;
    string(t,"workerId")
}
fn covers(run:&Value, a:&Value, work:&str)->bool {
    a["workId"]==work || a["kind"]=="main" && (
        rows(a,"workExecutions").iter().any(|row|row["workId"]==work)
        || rows(run,"events").iter().any(|e|e["data"]["workId"]==work &&
            rows(a,"eventIds").contains(&e["id"]))
        || rows(run,"commands").iter().any(|c|!a["native"]["turnId"].is_null() &&
            c["native"]["turnId"]==a["native"]["turnId"] && c["result"]["workId"]==work))
}

pub(in crate::storage) fn coordinator(run: &Value, work: &str) -> Option<String> {
    let main = rows(run, "attempts").iter().rev().find(|a| a["kind"] == "main" && covers(run, a, work))?;
    Some(format!("dispatch:{}", string(main, "id")?))
}

pub(in crate::storage) fn belongs(run:&Value, auth:Authority<'_>)->bool {
    let owner=&run["externalAuthority"];
    run["deviceId"]==auth.device_id && owner["principal_id"]==auth.principal_id
        && owner["authorization_ref"]==auth.authorization_ref && owner["computer_id"]==auth.computer_id
        && owner["hub_event_owner"].as_str()==auth.hub_event_owner
        && owner["workspace_scope"].as_str()==auth.workspace_scope
        && run["removedAt"].as_u64().unwrap_or(0)==0
}

// Filter in SQLite before decoding documents; never trust a caller-supplied run or role.
fn document(db:&Connection, auth:Option<Authority<'_>>, namespace:&str, id:&str)->Result<Option<Value>> {
    let (field,key) = match namespace {
        "work"=>("works","id"), "task"=>("tasks","id"), "session"=>("bindings","threadId"),
        "dispatch"=>("attempts","id"), _=>return Ok(None)
    };
    let raw:Option<String>=db.query_row(
        "SELECT payload FROM documents WHERE collection='workbench-v2'
        AND (?1 IS NULL OR json_extract(payload,'$.deviceId')=?1)
        AND (?2 IS NULL OR json_extract(payload,'$.externalAuthority.principal_id')=?2)
        AND EXISTS(SELECT 1 FROM json_each(payload,?3) AS j WHERE json_extract(j.value,?4)=?5)",
        params![auth.map(|a|a.device_id),auth.map(|a|a.principal_id),format!("$.{field}"),format!("$.{key}"),id],
        |r|r.get(0)).optional()?;
    Ok(raw.map(parse).transpose()?.filter(|run|auth.is_none_or(|a|belongs(run,a))))
}
pub(super) fn exact(db:&Connection,auth:Authority<'_>,address:&str)->Result<String>{
    let (namespace,id)=address.split_once(':').ok_or_else(missing)?;
    let run=document(db,Some(auth),namespace,id)?.ok_or_else(missing)?;
    let attempt=rows(&run,"attempts").iter().rev().find(|a|match namespace {
        "dispatch"=>a["id"]==id, "task"=>a["taskId"]==id,
        "session"=>rows(&run,"bindings").iter().any(|b|b["threadId"]==id && b["id"]==a["bindingId"]),
        _=>false,
    }).ok_or_else(missing)?;
    Ok(format!("dispatch:{}",required(attempt,"id")?))
}

fn work_members(run:&Value,work:&str,from:&str)->Result<Vec<String>> {
    let mut latest=BTreeMap::new();
    let mut sender=None;
    for a in rows(run,"attempts") {
        if !covers(run,a,work) {continue;}
        let Some(actor)=member(run,a) else {continue};
        let address=format!("dispatch:{}",required(a,"id")?);
        if address==from {sender=Some(actor);}
        latest.insert(actor,address);
    }
    if let Some(actor)=sender {latest.remove(actor);}
    Ok(latest.into_values().collect())
}

fn idle(db:&Connection,auth:Authority<'_>,from:&str)->Result<Vec<String>> {
    let mut sessions=HashSet::new();
    let mut addresses=Vec::new();
    let mut q=db.prepare_cached(
        "SELECT id,app,json_extract(payload,'$.thread_id'),state FROM tasks WHERE device=?1 AND archived=0
        AND json_extract(payload,'$.thread_id')<>'' ORDER BY rowid DESC")?;
    let mut task_rows=q.query([auth.device_id])?;
    while let Some(row)=task_rows.next()? {
        let id:String=row.get(0)?;
        let app:String=row.get(1)?;
        let thread:String=row.get(2)?;
        let state:String=row.get(3)?;
        let address=format!("task:{id}");
        if !sessions.insert((app.clone(),thread.clone())) || !matches!(state.as_str(),"COMPLETED"|"FAILED")
            || address==from || owned_task(db,auth,&id).is_err() {continue;}
        let active:bool=db.query_row(
            "SELECT EXISTS(SELECT 1 FROM tasks WHERE app=?1 AND archived=0
              AND state IN ('SUBMITTING','ACKNOWLEDGED','RUNNING','WAITING','UNKNOWN')
              AND json_extract(payload,'$.thread_id')=?2 AND json_extract(payload,'$.worker_abandoned_at') IS NULL)",
            params![app,thread],|r|r.get(0))?;
        if !active {addresses.push(address);}
    }
    // Fusion bindings are also native sessions. A prior ended turn does not
    // make a thread idle when a later turn or an UNKNOWN shares its binding.
    let mut query=db.prepare_cached(
        "SELECT payload FROM documents WHERE collection='workbench-v2' AND
         json_extract(payload,'$.deviceId')=?1 AND json_extract(payload,'$.externalAuthority.principal_id')=?2")?;
    let mut docs=query.query(params![auth.device_id,auth.principal_id])?;
    while let Some(row)=docs.next()? {
        let run=parse(row.get(0)?)?;
        if !belongs(&run,auth) || run["stopRequested"]==true {continue;}
        for binding in rows(&run,"bindings") {
            let (Some(thread),Some(app))=(string(binding,"threadId"),string(binding,"app")) else {continue};
            if string(binding,"host").is_some() || binding["remote"].is_object()
                || !sessions.insert((app.to_owned(),thread.to_owned())) {continue;}
            let mut history=rows(&run,"attempts").iter().rev().filter(|a|a["bindingId"]==binding["id"]);
            let Some(last)=history.next() else {continue};
            if !last["endedAt"].is_number() || last["status"]=="unknown"
                || history.any(|a|a["endedAt"].is_null()) {continue;}
            let address=format!("dispatch:{}",required(last,"id")?);
            if address!=from {addresses.push(address);}
        }
    }
    Ok(addresses)
}

pub(super) fn broadcast(db:&Connection,auth:Authority<'_>,message:&str,to:&str,from:&str,kind:&str,body:&str)->Result<Value> {
    let recipients=if let Some(work)=to.strip_prefix("work:") {
        let run=document(db,Some(auth),"work",work)?.ok_or_else(missing)?;
        work_members(&run,work,from)?
    } else if to==format!("node:{}@idle",auth.computer_id) {
        idle(db,auth,from)?
    } else {return Err(missing());};
    for address in &recipients {
        let id=hash(&json!([message,address]));
        insert(db,&id,address,from,kind,body)?;
        db.execute("UPDATE mail_inbox SET message=json_set(message,'$.group_address',?2) WHERE id=?1",params![id,to])?;
    }
    Ok(json!({"message_id":message,"to":to,"from":from,"kind":kind,"delivered":recipients.len()}))
}


// Ordinary and Fusion sends share the canonical ledger. An attempt may address its
// work or a specific teammate, never a caller-chosen principal or another work.
impl Ledger {
    pub fn fusion_mail(&mut self,args:&Value)->Result<Value> {
        let dispatch=required(args,"dispatch_id")?;
        let run=document(&self.db,None,"dispatch",dispatch)?.ok_or_else(missing)?;
        let attempt=find(&run,"attempts",dispatch).ok_or_else(missing)?;
        let work=required(args,"work_id")?;
        let binding=find(&run,"bindings",required(attempt,"bindingId")?).ok_or_else(missing)?;
        if run["deviceId"]!=required(args,"device_id")? || run["id"]!=required(args,"run_id")?
            || run["stopRequested"]==true || !covers(&run,attempt,work)
            || attempt["status"]!="running" || attempt["stopRequested"]==true
            || !attempt["endedAt"].is_null() || !attempt["nativeTerminal"].is_null()
            || binding["threadId"]!=required(args,"thread_id")?
            || attempt["native"]["turnId"]!=required(args,"turn_id")? {return Err(missing());}
        let actor=member(&run,attempt).ok_or_else(missing)?;
        let input=&args["input"];
        let op=required(input,"op")?;
        if matches!(op,"gate_create"|"gate_resolve"|"gate_status") {
            if op=="gate_resolve" && actor!="main" {return Err(Error::invalid("gate_not_found"));}
            return self.fusion_gate(&run,work,dispatch,input);
        }
        if !matches!(op,"mail_send"|"mail_read"|"mail_peek"|"mail_ack"|"mail_status") {return Err(missing());}
        let mut auth=run["externalAuthority"].clone();
        if !auth.is_object(){return Err(missing());}
        auth["action"]=json!(op);
        let inbox=string(input,"dispatch_id").unwrap_or(dispatch);
        let address=find(&run,"attempts",inbox).ok_or_else(missing)?;
        if member(&run,address)!=Some(actor) || !covers(&run,address,work) {return Err(missing());}
        let mut request=json!({"authority":auth,"mailbox":format!("dispatch:{inbox}"),"native_dispatch":true});
        if op!="mail_peek" {
            request["client_request_id"]=json!(format!("fusion-mail:{}",hash(&json!([inbox,work,request_key(input)?]))));
        }
        if op=="mail_send" {
            if inbox!=dispatch && string(input,"reply_to_message_id").is_none() {return Err(missing());}
            if let Some(to)=string(input,"to") {
                if to!=format!("work:{work}") {
                    let target=to.strip_prefix("dispatch:").and_then(|id|find(&run,"attempts",id)).ok_or_else(missing)?;
                    if !covers(&run,target,work) {return Err(missing());}
                }
                request["to"]=json!(to);
            }
            for field in ["kind","body","reply_to_message_id"] {
                if let Some(value)=input.get(field) {request[field]=value.clone();}
            }
        }
        if matches!(op,"mail_read"|"mail_peek") {
            if let Some(limit)=input.get("limit") {request["limit"]=limit.clone();}
            if op=="mail_peek" && input.get("after_message_id").is_some() {
                request["after_message_id"]=input["after_message_id"].clone();
            }
        }
        if op=="mail_ack" {
            for key in ["message_id","message_ids"] {
                if let Some(value)=input.get(key) {request[key]=value.clone();}
            }
        }
        if op=="mail_status" {request["write_action"]=json!(required(input,"write_action")?);}
        self.mail(Authority::read(op,&request)?,&request)
    }
}

pub(super) fn claim(db:&Connection)->Result<Option<Value>> {
    let row:Option<(String,String,String,Option<String>)>=db.query_row(
        "SELECT id,wake_id,substr(recipient,10),json_extract(message,'$.group_address') FROM mail_inbox WHERE wake='pending'
            AND recipient LIKE 'dispatch:%' AND read_at IS NULL ORDER BY seq LIMIT 1",[],
        |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?;
    let Some((id,wake,dispatch,group))=row else {return Ok(None)};
    let destination=document(db,None,"dispatch",&dispatch)?.and_then(|run|{
        let attempt=find(&run,"attempts",&dispatch)?;
        let actor=member(&run,attempt)?;
        let work=rows(&run,"works").iter().rev().find(|w| {
            string(w,"id").is_some_and(|id|covers(&run,attempt,id)
                && group.as_deref().and_then(|g|g.strip_prefix("work:")).is_none_or(|chosen|id==chosen))
                && !matches!(string(w,"status"),Some("completed"|"stopped"|"stopping"))
        })?;
        if run["stopRequested"]==true || attempt["stopRequested"]==true || !run["externalAuthority"].is_object() {return None;}
        Some(json!({"message_id":id,"wake_id":wake,"authority":run["externalAuthority"],
            "fusion":{"run_id":run["id"],"device_id":run["deviceId"],"dispatch_id":dispatch,
                "work_id":work["id"],"member":actor}}))
    });
    db.execute("UPDATE mail_inbox SET wake=?1 WHERE id=?2",params![if destination.is_some(){"unknown"}else{"unsupported"},id])?;
    Ok(destination)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(principal:&str, action:&str) -> Value {
        json!({"device_id":"dev","principal_id":principal,"computer_id":"relay",
            "authorization_ref":"mcp-oauth","action":action})
    }
    fn ledger()->Result<Ledger> {
        let db=Connection::open_in_memory()?;
        db.execute_batch(include_str!("../../../../server/core/schema.sql"))?;
        super::super::super::document_store::initialize(&db)?;
        super::super::super::health::initialize(&db)?;
        initialize(&db)?;
        let run=json!({"id":"run","deviceId":"dev","externalAuthority":identity("owner","fusion_submit"),
            "works":[{"id":"w","status":"running"},{"id":"foreign","status":"running"}],
            "tasks":[{"id":"t1","workerId":"one"},{"id":"t2","workerId":"two"},{"id":"t3","workerId":"three"}],
            "bindings":[{"id":"b","threadId":"thread"}],
            "attempts":[{"id":"main","kind":"main","workId":"w"},
                {"id":"old","taskId":"t1","workId":"w","kind":"task"},
                {"id":"one","taskId":"t1","workId":"w","kind":"task","status":"running","bindingId":"b",
                    "native":{"turnId":"turn","threadId":"thread"}},
                {"id":"two","taskId":"t2","workId":"w","kind":"task"},
                {"id":"three","taskId":"t3","workId":"foreign","kind":"task"}]});
        db.execute("INSERT INTO documents VALUES('workbench-v2','run',1,?1)",[run.to_string()])?;
        Ok(Ledger{db,sqlite_settings:Value::Null})
    }

    fn call(ledger:&mut Ledger,name:&str,action:&str,mut args:Value)->Result<Value> {
        args["authority"]=identity(name,action);
        ledger.mail(Authority::read(action,&args)?,&args)
    }

    #[test]
    fn same_work_only_and_replay()->Result<()> {
        let mut l=ledger()?;
        let payload=json!({"device_id":"dev","run_id":"run","work_id":"w","dispatch_id":"one",
            "thread_id":"thread","turn_id":"turn","input":{"op":"mail_send","to":"work:w","body":"hello",
                "client_request_id":"same","kind":"question"}});
        let spoof=call(&mut l,"owner","mail_send",json!({"mailbox":"dispatch:main","to":"work:w",
            "kind":"question","body":"spoof","client_request_id":"spoof"}));
        assert_eq!(spoof.unwrap_err().code,"invalid_args");
        let original=l.fusion_mail(&payload)?;
        assert_eq!(original["result"]["delivered"],2);
        assert_eq!(l.fusion_mail(&payload)?,original);
        for (name,expected) in [("main",true),("two",true),("old",false),("one",false),("three",false)] {
            let inbox=call(&mut l,"owner","mail_peek",json!({"mailbox":format!("dispatch:{name}")}))?;
            assert_eq!(inbox["message"].is_object(),expected,"{name}");
            if expected { assert_eq!(inbox["message"]["from"],"dispatch:one"); }
        }
        let mut queued=Vec::new();
        while let Some(effect)=l.claim_mail_wake()? {
            queued.push(effect["fusion"]["member"].clone());
        }
        assert_eq!(queued,vec![json!("main"),json!("two")]);
        let mut other=payload.clone();
        other["input"]["to"]=json!("dispatch:three");
        assert_eq!(l.fusion_mail(&other).unwrap_err().code,"mailbox_not_found");
        other=payload;
        other["turn_id"]=json!("other");
        assert_eq!(l.fusion_mail(&other).unwrap_err().code,"mailbox_not_found");
        let denied=call(&mut l,"other","mail_send",json!({"to":"work:w","body":"x","kind":"note","client_request_id":"one"}));
        assert_eq!(denied.unwrap_err().code,"mailbox_not_found");
        assert_eq!(l.db.query_row("SELECT count(*) FROM mail_inbox",[],|r|r.get::<_,u32>(0))?,2);
        println!("broadcast {original}; reserved wake members {queued:?}");
        Ok(())
    }
    #[test]
    fn alias_and_dispatch_reply_reach_original_principal()->Result<()> {
        let mut l=ledger()?;
        let sent=call(&mut l,"owner","mail_send",json!({"to":"session:thread","kind":"note","body":"q","client_request_id":"first"}))?;
        assert_eq!(sent["result"]["to"],"dispatch:one");
        assert!(l.claim_mail_wake()?.is_none());
        let mut args=json!({"device_id":"dev","run_id":"run","work_id":"w","dispatch_id":"one","thread_id":"thread",
            "turn_id":"turn","input":{"op":"mail_read","client_request_id":"r"}});
        let read=l.fusion_mail(&args)?;
        assert_eq!(read["result"]["message_id"],sent["result"]["message_id"]);
        assert!(read["result"]["read_at"].is_number());
        args["input"]=json!({"op":"mail_send","reply_to_message_id":read["result"]["message_id"],
            "body":"answered","kind":"result","client_request_id":"reply"});
        l.fusion_mail(&args)?;
        let observed=call(&mut l,"owner","mail_peek",json!({}))?;
        assert_eq!(observed["message"]["body"],"answered");
        println!("principal reply {observed}");
        Ok(())
    }
    #[test]
    fn idle_selects_each_receivable_local_thread_once()->Result<()> {
        let mut l=ledger()?;
        for (id,thread,state,owner) in [("a","one","COMPLETED","owner"),("b","one","COMPLETED","owner"),
            ("c","two","FAILED","owner"),("d","three","COMPLETED","owner"),("e","three","RUNNING","owner"),
            ("f","four","COMPLETED","other"),("g","five","UNKNOWN","owner")] {
            let task=json!({"device":"dev","task_id":id,"operation_id":id,"thread_id":thread,"state":state});
            let op=json!({"controller_client":owner,"id":id,"device":"dev"});
            l.db.execute("INSERT INTO tasks VALUES(?1,'dev','fixture-agent',?2,0,?3)",params![id,state,task.to_string()])?;
            l.db.execute("INSERT INTO operations VALUES(?1,'dev','mcp','COMPLETED',?2)",params![id,op.to_string()])?;
        }
        let result=call(&mut l,"owner","mail_send",json!({"to":"node:relay@idle","kind":"note","body":"idle","client_request_id":"idle"}))?;
        assert_eq!(result["result"]["delivered"],2);
        assert_eq!(l.db.query_row("SELECT COUNT(*) FROM mail_inbox WHERE recipient IN ('task:b','task:c')",[],|r|r.get::<_,u32>(0))?,2);
        println!("idle {result}");
        Ok(())
    }
}
