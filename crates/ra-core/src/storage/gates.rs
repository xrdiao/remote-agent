//! A gate is an orchestration wait. It never overwrites the native turn state.
use super::*;
use super::worker_results::{receipt, replay};

pub(super) fn initialize(db:&Connection)->Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS decision_gates (
       id TEXT PRIMARY KEY, kind TEXT NOT NULL, subject TEXT NOT NULL,
       device TEXT NOT NULL, principal TEXT NOT NULL, project TEXT NOT NULL,
       operator TEXT, data TEXT NOT NULL CHECK(json_valid(data)), answer TEXT
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS decision_gate_open
       ON decision_gates(kind,subject) WHERE answer IS NULL;")?;
    Ok(())
}

pub(super) fn pending(db:&Connection,kind:&str,id:&str)->Result<bool>{
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM decision_gates WHERE kind=?1 AND subject=?2 AND answer IS NULL)",
        params![kind,id],|r|r.get(0))?)
}

fn human(auth: Authority<'_>) -> bool {
    auth.authorization_ref=="paired-pwa" && auth.principal_id==format!("pwa:{}", auth.device_id)
}

fn subject(db:&Connection,auth:Authority<'_>,kind:&str,id:&str)->Result<Value>{
    let missing=Error::invalid("gate_subject_not_found");
    if kind=="task" {
        let (row,archived)=row_task(db,auth,id)?;
        let op=row_operation(db,auth,required(&row,"operation_id")?)?;
        if op["controller_client"]!=auth.principal_id {return Err(missing)}
        return Ok(json!({"app":row["app"],"project":row["project"],"scope":row["project_scope"],
            "closed":archived || matches!(string(&row,"state"),Some("UNKNOWN"|"COMPLETED"|"CANCELLED"|"FAILED"))}));
    }
    let raw:Option<String>=db.query_row("SELECT payload FROM documents WHERE collection='workbench-v2'
        AND json_extract(payload,'$.deviceId')=?1 AND EXISTS
        (SELECT 1 FROM json_each(payload,'$.works') w WHERE json_extract(w.value,'$.id')=?2)",
        params![auth.device_id,id],|r|r.get(0)).optional()?;
    let run=parse(raw.ok_or_else(||missing.clone())?)?;
    if !super::mail::belongs(&run,auth){return Err(missing)}
    let work=run["works"].as_array().and_then(|rows|rows.iter().find(|w|w["id"]==id))
        .ok_or_else(||missing.clone())?;
    if auth.workspace_scope.is_some_and(|scope|work["project"]["root"]!=scope){return Err(missing)}
    Ok(json!({"project":work["project"]["root"],"app":run["main"]["app"],"run_id":run["id"],
        "coordinator":super::mail::coordinator(&run,id),
        "closed":run["removedAt"].as_u64().unwrap_or(0)>0 || run["stopRequested"]==true ||
            matches!(string(work,"status"),Some("completed"|"stopped"))}))
}

fn clean_text(value:&Value,limit:usize)->bool {
    value.as_str().is_some_and(|s|!s.trim().is_empty() && s.chars().count()<=limit && !s.contains('\0'))
}

fn emit_human(db:&Connection,auth:Authority<'_>,source:&Value,gate:&Value,operator:&str)->Result<()>{
    let subject=required(gate,"subject")?;
    let id=required(gate,"gate_id")?;
    let name="gate.requires_human";
    let event_id=format!("evt_{}",hash(&json!([auth.device_id,"gate",subject,source["run_id"],null,name,id])));
    let choices=gate["options"].as_array().map(|a|a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" / ")).unwrap_or_default();
    let text=format!("决策请求 {id}\n{}\n{choices}",required(gate,"question")?);
    let mut event=json!({"owner":auth.device_id,"source":"gate","operator":operator,"app":source["app"],
        "project":source["project"],"taskId":subject,"name":name,"occurrence":id,"at":gate["created_at"],
        "state":"waiting","deliveries":{},"channel_result":text});
    if let Some(owner)=auth.hub_event_owner {event["hub_event_owner"]=json!(owner)}
    if let Some(run)=string(source,"run_id"){event["runId"]=json!(run)}
    let task=(gate["kind"]=="task").then_some(subject);
    let fusion=string(source,"run_id").map(|run|hash(&json!([auth.device_id,run])));
    db.execute("INSERT INTO outbox(id,task_id,payload,fusion_key,hub_only) VALUES(?1,?2,?3,?4,0)",
        params![event_id,task,event.to_string(),fusion])?;
    Ok(())
}

fn create(db:&Connection,auth:Authority<'_>,args:&Value,kind:&str,id:&str)->Result<Value>{
    let source=subject(db,auth,kind,id)?;
    if source["closed"]==true {return Err(Error::invalid("gate_subject_closed"))}
    if pending(db,kind,id)? {return Err(Error::invalid("gate_pending"))}
    if !clean_text(&args["question"],1500) ||
        args.get("options").is_some_and(|o|o.as_array().is_none_or(|v|v.is_empty() || v.len()>12 ||
            v.iter().any(|a| !clean_text(a,100)))) ||
        args.get("requires_human").is_some_and(|flag|!flag.is_boolean()){
        return Err(Error::invalid("invalid_gate"));
    }
    let needs_human=args["requires_human"]==true;
    // Responder identity is provided only by the signed PWA adapter, never by public params.
    let bound_operator=std::env::var("RA_GATE_OPERATOR_DEVICE").ok();
    let operator=needs_human.then(|| bound_operator.as_deref().filter(|id|!id.is_empty()).unwrap_or(auth.device_id));
    let gate_id=Uuid::new_v4().to_string();
    let mut gate=json!({"gate_id":gate_id,"kind":kind,"subject":id,"question":args["question"],
        "requires_human":needs_human,"created_at":timestamp(),"status":"pending"});
    if kind=="work" {
        if let Some(dst)=string(&source,"coordinator"){gate["coordinator"]=json!(dst)}
        if let Some(sender)=string(args,"bound_dispatch"){gate["requester"]=json!(format!("dispatch:{sender}"))}
    }
    if let Some(choices)=args.get("options"){gate["options"]=choices.clone()}
    let project=string(&source,"scope").unwrap_or(required(&source,"project")?);
    db.execute("INSERT INTO decision_gates VALUES (?1,?2,?3,?4,?5,?6,?7,?8,NULL)",
        params![gate_id,kind,id,auth.device_id,auth.principal_id,project,operator,gate.to_string()])?;
    if let Some(operator)=operator {
        emit_human(db,auth,&source,&gate,operator)?;
    }else{
        let mut recipient=auth.as_json();
        if let Some(dst)=string(&gate,"coordinator"){recipient["notify_to"]=json!(dst)}
        super::mail::notify(db,&recipient,"question",&gate.to_string(),&format!("gate-open:{gate_id}"))?;
    }
    Ok(gate)
}
fn access_gate(db:&Connection,auth:Authority<'_>,args:&Value)->Result<Value>{
    let missing=Error::invalid("gate_not_found");
    let id=string(args,"gate_id");
    let task=string(args,"task_id");
    let work=string(args,"work_id");
    if [id,task,work].into_iter().flatten().count()!=1 {return Err(Error::invalid("invalid_gate_selector"))}
    let query="SELECT data,device,principal,operator,project FROM decision_gates
        WHERE ((id=?1) OR (kind='task' AND subject=?2) OR (kind='work' AND subject=?3))
        AND ((device=?4 AND principal=?5) OR (operator=?4 AND ?6=1))
        ORDER BY rowid DESC LIMIT 1";
    let (raw,device,principal,operator,project):(String,String,String,Option<String>,String)=db.query_row(query,
        params![id,task,work,auth.device_id,auth.principal_id,human(auth)],
        |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).optional()?.ok_or_else(||missing.clone())?;
    if auth.workspace_scope.is_some_and(|scope|scope!=project) {return Err(missing)}
    let mut gate=parse(raw)?;
    let kind=required(&gate,"kind")?.to_owned();
    let subject_id=required(&gate,"subject")?.to_owned();
    if let Some(work)=string(args,"bound_work") {
        if kind!="work" || subject_id!=work {return Err(missing)}
    }
    let human_reply=args["native_dispatch"]!=true && human(auth) && operator.as_deref()==Some(auth.device_id);
    if !human_reply {
        subject(db,auth,&kind,&subject_id)?;
    }
    if auth.action=="gate_status" {return Ok(gate)}
    if operator.is_some() && !human_reply {return Err(Error::invalid("human_answer_required"))}
    let answer=required(args,"answer")?;
    if let Some(saved)=string(&gate,"answer"){
        return if answer==saved {Ok(gate)} else {Err(Error::invalid("answer_conflict"))}
    }
    if !clean_text(&args["answer"],2000) || gate["options"].as_array().is_some_and(|a|!a.iter().any(|item|item==answer)){
        return Err(Error::invalid("invalid_gate_answer"));
    }
    gate["answer"]=json!(answer);
    gate["answered_at"]=json!(timestamp());
    gate["answered_by"]=json!(if human_reply {"human"} else {"coordinator"});
    gate["status"]=json!("resolved");
    let key=required(&gate,"gate_id")?;
    if db.execute("UPDATE decision_gates SET answer=?2,data=?3 WHERE id=?1 AND answer IS NULL",params![key,answer,gate.to_string()])?!=1 {
        return Err(Error::invalid("answer_conflict"));
    }
    let owner=json!({"principal_id":principal,"device_id":device});
    let body=json!({"gate_id":key,"kind":kind,"subject":subject_id,"answer":answer}).to_string();
    super::mail::notify(db,&owner,"result",&body,&format!("gate-resolved:{key}"))?;
    if kind=="work" {
        for dst in [string(&gate,"coordinator"),string(&gate,"requester")].into_iter().flatten(){
            super::mail::notify(db,&json!({"notify_to":dst}),"result",&body,&format!("gate-resume:{key}"))?;
        }
    }else{
        let sink=json!({"notify_to":format!("task:{subject_id}"),"principal_id":principal,"device_id":device});
        super::mail::notify(db,&sink,"result",&body,&format!("gate-resume:{key}"))?;
    }
    Ok(gate)
}

impl Ledger {
    // Called only after fusion_mail has checked the live thread, turn and member.
    pub(super) fn fusion_gate(&mut self,run:&Value,work:&str,dispatch:&str,input:&Value)->Result<Value>{
        let op=required(input,"op")?;
        let mut raw=run["externalAuthority"].clone();
        if !raw.is_object(){return Err(Error::invalid("gate_subject_not_found"))}
        raw["action"]=json!(op);
        let mut args=json!({"authority":raw,"native_dispatch":true,"bound_dispatch":dispatch,"bound_work":work});
        if op!="gate_status" {
            let key=crate::wire::request_key(input)?;
            args["client_request_id"]=json!(format!("fusion-gate:{}",hash(&json!([work,dispatch,key]))));
        }
        if op=="gate_create" || (op=="gate_status" && input.get("gate_id").is_none()){
            args["work_id"]=json!(work);
            for field in ["question","options","requires_human"] {
                if let Some(v)=input.get(field){args[field]=v.clone();}
            }
        }else{
            args["gate_id"]=json!(required(input,"gate_id")?);
            if op=="gate_resolve"{args["answer"]=json!(required(input,"answer")?);}
        }
        self.gate(Authority::read(op,&args)?,&args)
    }

    pub fn work_gate_pending(&self,args:&Value)->Result<Value>{
        Ok(json!(pending(&self.db,"work",required(args,"work_id")?)?))
    }

    pub fn gate(&mut self,auth:Authority<'_>,args:&Value)->Result<Value>{
        if auth.action=="gate_status"{return access_gate(&self.db,auth,args)}
        let tx=self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let digest=hash(&json!([args["task_id"],args["work_id"],args["question"],args["options"],
            args["requires_human"],args["gate_id"],args["answer"]]));
        if let Some(saved)=replay(&tx,auth,args,&digest)?{return Ok(saved)}
        let gate=if auth.action=="gate_create" {
            let (kind,subject)=match (string(args,"task_id"),string(args,"work_id")){
                (Some(t),None)=>("task",t),
                (None,Some(w))=>("work",w),
                _=>return Err(Error::invalid("invalid_gate_selector"))
            };
            create(&tx,auth,args,kind,subject)?
        }else{
            required(args,"gate_id")?;
            access_gate(&tx,auth,args)?
        };
        let result=receipt(&tx,auth,args,&digest,gate)?;
        tx.commit()?;
        Ok(result)
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    fn caller(action:&'static str)->Authority<'static>{
        Authority{action, device_id:"origin",principal_id:"agent",computer_id:"qa",
            authorization_ref:"mcp-oauth",workspace_scope:None,hub_event_owner:None,hub_grant:None}
    }
    fn fixture()->Ledger{
        let db=Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("../../../../server/core/schema.sql")).unwrap();
        super::super::document_store::initialize(&db).unwrap();
        super::super::delivery::initialize(&db).unwrap();
        super::super::mail::initialize(&db).unwrap();
        initialize(&db).unwrap();
        let task=json!({"task_id":"sample","app":"fixture-agent","device":"origin","state":"QUEUED",
            "project":"/qa","operation_id":"dispatch"});
        let operation=json!({"id":"dispatch","name":"submit_task","device":"origin","state":"QUEUED",
            "task_id":"sample","controller_client":"agent"});
        db.execute("INSERT INTO operations VALUES ('dispatch','origin','mcp','QUEUED',?1)",[operation.to_string()]).unwrap();
        db.execute("INSERT INTO tasks VALUES ('sample','origin','fixture-agent','QUEUED',0,?1)",[task.to_string()]).unwrap();
        Ledger{db,sqlite_settings:Value::Null}
    }

    #[test]
    fn coordinator_first_answer_and_original_receipt(){
        let mut l=fixture();
        let create=json!({"task_id":"sample","question":"Suite?","options":["short","full"],"client_request_id":"g1"});
        let first=l.gate(caller("gate_create"),&create).unwrap();
        assert_eq!(first,l.gate(caller("gate_create"),&create).unwrap());
        let gate=&first["result"]["gate_id"];
        let denied=Authority{principal_id:"other",..caller("gate_status")};
        assert_eq!(l.gate(denied,&json!({"gate_id":gate})).unwrap_err().code,"gate_not_found");
        assert!(pending(&l.db,"task","sample").unwrap());
        let mut reply=json!({"gate_id":gate,"answer":"short","client_request_id":"g2"});
        let answer=l.gate(caller("gate_resolve"),&reply).unwrap();
        assert_eq!(answer["result"]["answered_by"],"coordinator");
        assert!(!pending(&l.db,"task","sample").unwrap());
        let receipt=l.operation_status(caller("operation_status"),&json!({"action":"gate_resolve","client_request_id":"g2","mcp_v3":true})).unwrap();
        assert_eq!(receipt["operation"],answer);
        reply["answer"]=json!("full");
        assert_eq!(l.gate(caller("gate_resolve"),&reply).unwrap_err().code,"operation_id_conflict");
        reply["client_request_id"]=json!("g3");
        assert_eq!(l.gate(caller("gate_resolve"),&reply).unwrap_err().code,"answer_conflict");
        assert_eq!(l.gate(caller("gate_status"),&json!({"task_id":"sample"})).unwrap()["answer"],"short");
        let escalated:i64=l.db.query_row("SELECT count(*) FROM outbox WHERE json_extract(payload,'$.name')='gate.requires_human'",[],|r|r.get(0)).unwrap();
        assert_eq!(escalated,0);
    }

    #[test]
    fn fusion_collaboration_binds_gate_to_live_work_and_coordinator(){
        let mut l=fixture();
        let run=json!({"id":"r","deviceId":"origin","main":{"app":"fixture-agent"},
            "externalAuthority":caller("fusion_submit").as_json(),
            "works":[{"id":"one","project":{"root":"/qa"}},{"id":"two","project":{"root":"/qa"}}],
            "bindings":[{"id":"b","threadId":"thread"}],"tasks":[{"id":"t","workerId":"worker"}],
            "attempts":[
                {"id":"d1","kind":"main","status":"running","workId":"one","bindingId":"b","native":{"turnId":"main"}},
                {"id":"d2","kind":"worker","taskId":"t","status":"running","workId":"one","bindingId":"b","native":{"turnId":"worker"}}]});
        l.db.execute("INSERT INTO documents VALUES ('workbench-v2','k',1,?1)",[run.to_string()]).unwrap();
        let mut call=json!({"dispatch_id":"d2","device_id":"origin","run_id":"r","thread_id":"thread",
            "work_id":"one","turn_id":"worker","input":{"op":"gate_create","work_id":"two","question":"Go?","client_request_id":"w"}});
        let gate=l.fusion_mail(&call).unwrap();
        assert_eq!(gate["result"]["subject"],"one");
        assert_eq!(gate["result"]["coordinator"],"dispatch:d1");
        call["input"]=json!({"op":"gate_resolve","answer":"yes","gate_id":gate["result"]["gate_id"],"client_request_id":"r"});
        assert_eq!(l.fusion_mail(&call).unwrap_err().code,"gate_not_found");
        call["dispatch_id"]=json!("d1");
        call["turn_id"]=json!("main");
        let other=l.gate(caller("gate_create"),&json!({"work_id":"two","question":"Go?","client_request_id":"other"})).unwrap();
        let mut wrong=call.clone();
        wrong["input"]["gate_id"]=other["result"]["gate_id"].clone();
        assert_eq!(l.fusion_mail(&wrong).unwrap_err().code,"gate_not_found");
        assert_eq!(l.fusion_mail(&call).unwrap()["result"]["answer"],"yes");
        assert!(pending(&l.db,"work","two").unwrap());
    }

    #[test]
    fn work_escalation_requires_bound_paired_identity(){
        let mut l=fixture();
        let run=json!({"id":"qa-run","deviceId":"origin","main":{"app":"fixture-agent"},
            "externalAuthority":caller("fusion_submit").as_json(),"works":[{"id":"work","project":{"root":"/qa"}}]});
        l.db.execute("INSERT INTO documents VALUES ('workbench-v2','k',1,?1)",[run.to_string()]).unwrap();
        let created=l.gate(caller("gate_create"),&json!({"work_id":"work","question":"Continue?",
            "requires_human":true,"client_request_id":"g1"})).unwrap();
        let args=json!({"gate_id":created["result"]["gate_id"],"answer":"yes","client_request_id":"g2"});
        assert_eq!(l.gate(caller("gate_resolve"),&args).unwrap_err().code,"human_answer_required");
        assert_eq!(l.work_gate_pending(&json!({"work_id":"work"})).unwrap(),true);
        let signed=Authority{authorization_ref:"paired-pwa",device_id:"origin",principal_id:"pwa:origin",..caller("gate_resolve")};
        let reply=l.gate(signed,&args).unwrap();
        assert_eq!(reply["result"]["answered_by"],"human");
        assert_eq!(l.work_gate_pending(&json!({"work_id":"work"})).unwrap(),false);
    }
}
