use super::{Ledger, gates, parse, worker_results};
use crate::wire::{Authority, hash, request_key, required, string, timestamp};
use crate::{Error, Result};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};

pub(super) fn parse_report(output: &str, task_id: &str, dispatch_id: &str) -> Option<Value> {
    let line = output.trim_end().lines().last()?.strip_prefix("RA_WORKER_RESULT ")?;
    if line.len() > 8192 {
        return None;
    }
    let report: Value = serde_json::from_str(line).ok()?;
    let fields = report.as_object()?;
    if fields.keys().any(|key| !matches!(key.as_str(),
        "task_id" | "dispatch_id" | "status" | "client_request_id" | "summary"))
        || report["task_id"] != task_id
        || report["dispatch_id"] != dispatch_id
        || request_key(&report).is_err()
        || worker_results::report_fields(&report).is_err()
    {
        return None;
    }
    Some(report)
}

pub(super) fn record_report(db: &Connection, task: &Value, operation: &Value, observed: &Value) -> Result<()> {
    if task["worker_fallback"] != true || observed["exact"] != true || observed["state"] != "COMPLETED" {
        return Ok(());
    }
    let task_id = required(task, "task_id")?;
    let dispatch_id = required(operation, "dispatch_attempt_id")?;
    if worker_results::result(db, task_id, dispatch_id)?.is_some() || gates::pending(db, "task", task_id)? {
        return Ok(());
    }
    let Some(report) = string(observed, "output").and_then(|output| parse_report(output, task_id, dispatch_id)) else {
        return Ok(());
    };
    let mut report = report;
    report["authority"] = operation["mail_authority"].clone();
    report["authority"]["action"] = json!("worker_result");
    let auth = Authority::read("worker_result", &report)?;
    let (status, summary) = worker_results::report_fields(&report)?;
    let intent = hash(&json!([task_id, dispatch_id, status, summary, null]));
    match worker_results::replay(db, auth, &report, &intent) {
        Ok(None) => {}
        Ok(Some(_)) => return Ok(()),
        Err(error) if error.code == "operation_id_conflict" => return Ok(()),
        Err(error) => return Err(error),
    }
    let owner = json!({"principal_id":auth.principal_id,"device_id":auth.device_id,"task_id":task_id});
    let result = worker_results::publish(db, &owner, task_id, dispatch_id, status, summary, "native_report")?;
    worker_results::receipt(db, auth, &report, &intent, result)?;
    Ok(())
}

impl Ledger {
    pub fn worker_mail(&mut self, method: &str, args: &Value) -> Result<Value> {
        let task_id = required(args, "task_id")?;
        let token = required(args, "token")?;
        let task = self.db.query_row("SELECT payload FROM tasks WHERE id=?1 AND archived=0",
            [task_id], |row| row.get::<_, String>(0)).optional()?.map(parse).transpose()?
            .ok_or(Error::invalid("mailbox_not_found"))?;
        let dispatch = &task["dispatch_id"];
        let digest = hash(&json!([task_id,dispatch,token]));
        if task["worker_mail_hash"] != digest || task["worker_fallback"] != true
            || task["worker_abandoned_at"].is_number() || task["cancel_requested"] == true
            || task["worker_mail_expires_at"].as_u64().is_none_or(|expiry| expiry <= timestamp())
            || !matches!(string(&task,"state"), Some("SUBMITTING"|"ACKNOWLEDGED"|"RUNNING"|"WAITING"))
        {
            return Err(Error::invalid("mailbox_not_found"));
        }
        if method == "worker_mail_authority" {
            return self.native_mail_owner(&task);
        }
        let action = required(&args["input"], "action")?;
        if !matches!(action, "mail_peek" | "mail_read" | "mail_send" | "mail_ack" | "mail_status") {
            return Err(Error::invalid("unsupported_method"));
        }
        let mut input = args["input"].clone();
        if let Some(fields) = input.as_object_mut() {
            fields.remove("action");
        }
        if action == "mail_send" && !matches!(string(&input,"kind"), Some("progress"|"question"|"result"|"escalation"|"note"|"heartbeat")) {
            return Err(Error::invalid("invalid_mail"));
        }
        self.bound_native_mail(&task, &json!({"action":action,"input":input}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_marker_must_be_the_current_dispatch_final_line() {
        let valid = r#"RA_WORKER_RESULT {"task_id":"task","dispatch_id":"dispatch","status":"succeeded","client_request_id":"real-result"}"#;
        assert!(parse_report(&format!("Done.\n{valid}\n"), "task", "dispatch").is_some());
        assert!(parse_report(valid, "task", "past-dispatch").is_none());
        assert!(parse_report(&format!("{valid}\nPostscript"), "task", "dispatch").is_none());
        assert!(parse_report(&format!("> {valid}"), "task", "dispatch").is_none());
        assert!(parse_report("Completed successfully.", "task", "dispatch").is_none());
        assert!(parse_report(&valid.replace("real-result", "bad key"), "task", "dispatch").is_none());
    }

    #[test]
    fn exact_completion_saves_one_result_and_original_receipt() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(include_str!("../../../../server/core/schema.sql"))?;
        worker_results::initialize(&db)?;
        super::super::mail::initialize(&db)?;
        gates::initialize(&db)?;
        super::super::isolation::initialize(&db)?;
        let task = json!({"task_id":"task","worker_fallback":true});
        let operation = json!({"dispatch_attempt_id":"dispatch","mail_authority":{
            "principal_id":"owner","device_id":"device","computer_id":"relay","authorization_ref":"mcp-oauth","action":"submit_task"
        }});
        let mut observed = json!({"state":"COMPLETED","exact":false,"output":
            r#"RA_WORKER_RESULT {"task_id":"task","dispatch_id":"dispatch","status":"succeeded","client_request_id":"real-result","summary":"done"}"#});
        record_report(&db,&task,&operation,&observed)?;
        assert!(worker_results::result(&db,"task","dispatch")?.is_none());
        observed["exact"] = json!(true);
        record_report(&db,&json!({"task_id":"task"}),&operation,&observed)?;
        assert!(worker_results::result(&db,"task","dispatch")?.is_none());
        record_report(&db,&task,&operation,&observed)?;
        record_report(&db,&task,&operation,&observed)?;
        assert_eq!(worker_results::result(&db,"task","dispatch")?.unwrap()["source"],"native_report");
        let result = worker_results::result(&db,"task","dispatch")?.unwrap();
        let mut candidate = json!({"task_id":"task","state":"COMPLETED","worker_native_state":"COMPLETED",
            "worker_result":result,"isolated_workspace":{"git_dir":"test","target_branch":"dev"}});
        assert!(super::super::isolation::offer_merge(&db, &candidate)?);
        candidate["task_id"] = json!("second-task");
        candidate["worker_result"]["source"] = json!("fallback");
        assert!(!super::super::isolation::offer_merge(&db, &candidate)?);
        for table in ["worker_results","request_keys","operations","mail_inbox"] {
            let count: u64 = db.query_row(&format!("SELECT count(*) FROM {table}"),[],|r| r.get(0))?;
            assert_eq!(count,1,"{table}");
        }
        Ok(())
    }
    #[test]
    fn worker_bearer_only_reaches_the_bound_mailbox() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(include_str!("../../../../server/core/schema.sql"))?;
        super::super::mail::initialize(&db)?;
        super::super::health::initialize(&db)?;
        let digest = hash(&json!(["task","dispatch","secret"]));
        let task = json!({"task_id":"task","dispatch_id":"dispatch","operation_id":"operation",
            "state":"RUNNING","worker_fallback":true,"worker_mail_hash":digest,"worker_mail_expires_at":timestamp()+600000});
        let operation = json!({"id":"operation","dispatch_attempt_id":"dispatch","controller_client":"owner",
            "mail_authority":{"principal_id":"owner","device_id":"device","computer_id":"relay",
                "authorization_ref":"mcp-oauth","action":"submit_task"}});
        db.execute("INSERT INTO tasks VALUES ('task','device','fixture-agent','RUNNING',0,?1)",[task.to_string()])?;
        db.execute("INSERT INTO operations VALUES ('operation','device','mcp','STARTED',?1)",[operation.to_string()])?;
        let mut ledger = Ledger { db, sqlite_settings: Value::Null };
        let mut args = json!({"task_id":"task","token":"wrong","input":{"action":"mail_peek"}});
        assert_eq!(ledger.worker_mail("worker_mail",&args).unwrap_err().code,"mailbox_not_found");
        args["token"] = json!("secret");
        assert_eq!(ledger.worker_mail("worker_mail_authority",&args)?["principal_id"],"owner");
        args["input"] = json!({"action":"worker_result"});
        assert_eq!(ledger.worker_mail("worker_mail",&args).unwrap_err().code,"unsupported_method");
        args["input"] = json!({"action":"mail_send","to":"task:other","kind":"progress","body":"ready","client_request_id":"p1"});
        assert_eq!(ledger.worker_mail("worker_mail",&args).unwrap_err().code,"invalid_args");
        args["input"].as_object_mut().unwrap().remove("to");
        let result = ledger.worker_mail("worker_mail",&args)?;
        assert_eq!(result["result"]["from"],"task:task");
        assert_eq!(result["result"]["kind"],"progress");
        assert_eq!(ledger.worker_mail("worker_mail",&args)?,result);
        Ok(())
    }

}
