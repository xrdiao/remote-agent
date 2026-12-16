use super::{Ledger, binding, binding_id, parse, request_binding, row_operation, row_task};
use crate::{
    contract::{mcp_operation_row, valid_scope},
    error::{Error, Result},
    wire::{Authority, hash, request_key, required, string, timestamp},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use uuid::Uuid;

pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS worker_results (
            task_id TEXT NOT NULL, dispatch_id TEXT NOT NULL,
            payload TEXT NOT NULL CHECK(json_valid(payload)),
            PRIMARY KEY(task_id,dispatch_id)
        ) STRICT;",
    )?;
    Ok(())
}

pub(super) fn operation_dispatch(operation: &Value) -> Option<&str> {
    string(operation, "dispatch_attempt_id").or_else(|| string(operation, "id"))
}

pub(super) fn describe_dispatch(db: &Connection, auth: Authority<'_>, row: &mut Value) -> Result<()> {
    if let Some(id) = string(row, "operation_id") {
        match row_operation(db, auth, id) {
            Ok(operation) => {
                if let Some(dispatch) = operation_dispatch(&operation) {
                    row["dispatch_id"] = json!(dispatch);
                }
            }
            Err(error) if error.code == "operation_not_found" => { }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

pub(super) fn result(db: &Connection, task: &str, dispatch: &str) -> Result<Option<Value>> {
    let raw: Option<String> = db.query_row(
        "SELECT payload FROM worker_results WHERE task_id=?1 AND dispatch_id=?2",
        params![task, dispatch], |row| row.get(0),
    ).optional()?;
    raw.map(parse).transpose()
}

pub(super) fn publish(db: &Connection, owner: &Value, task: &str, dispatch: &str, status: &str, summary: &str, source: &str) -> Result<Value> {
    if let Some(saved) = result(db, task, dispatch)? {
        if source == "fallback" || saved["status"] == status && saved["summary"] == summary {
            return Ok(saved);
        }
        return Err(Error::invalid("worker_result_already_recorded"));
    }
    let value = json!({"task_id":task,"dispatch_id":dispatch,"status":status,
        "summary":summary,"source":source,"reported_at":timestamp()});
    db.execute("INSERT INTO worker_results VALUES (?1,?2,?3)", params![task, dispatch, value.to_string()])?;
    super::mail::notify(db, owner, "result", &value.to_string(), &format!("worker-result:{dispatch}"))?;
    Ok(value)
}

pub(super) fn report_fields(args: &Value) -> Result<(&str, &str)> {
    let status = required(args, "status")?;
    let summary = args.get("summary").map(|v| v.as_str().ok_or(Error::invalid("invalid_worker_summary")))
        .transpose()?.unwrap_or("");
    if !matches!(status, "succeeded" | "failed") || summary.len() > 4096 {
        return Err(Error::invalid("invalid_worker_result"));
    }
    Ok((status, summary))
}

// Only Core can assign awaiting_review. A worker may report success or failure only.
fn fallback(completed: bool) -> (&'static str, &'static str, &'static str) {
    if completed {
        ("awaiting_review", "Native execution completed. The worker report is missing. Verify the task output.", "fallback")
    } else {
        ("failed", "Native execution ended before a worker result was reported.", "fallback")
    }
}

pub(super) fn ordinary_terminal<'a>(
    db: &Connection,
    auth: Authority<'_>,
    task: &mut Value,
    operation: &Value,
    native_state: &'a str,
) -> Result<&'a str> {
    if task["worker_result_required"] != true {
        return Ok(native_state);
    }
    let id = required(task, "task_id")?;
    let dispatch = required(operation, "dispatch_attempt_id")?;
    let owner = json!({"principal_id":operation["controller_client"], "device_id":task["device"], "task_id":id});
    let (status, summary, source) = fallback(native_state == "COMPLETED" && task["isolated_workspace"].is_null());
    let result = publish(db, &owner, id, dispatch, status, summary, source)?;
    task["worker_result"] = result;
    task["worker_native_state"] = json!(native_state);
    let task_status = ordinary_task_status(db, auth, task)?;
    task["worker_task_status"] = json!(task_status);
    Ok(match task_status {
        "cancelled" => "CANCELLED",
        "succeeded" | "awaiting_review" => "COMPLETED",
        _ => "FAILED",
    })
}

pub(super) fn missing_report_after_completion(task: &Value) -> bool {
    task["worker_native_state"] == "COMPLETED" && task["worker_result"]["source"] == "fallback"
}

pub(super) fn receipt(db: &Connection, auth: Authority<'_>, args: &Value, fingerprint: &str, value: Value) -> Result<Value> {
    let key = binding_id(auth, auth.action, request_key(args)?);
    let id = Uuid::new_v4().to_string();
    let at = timestamp();
    let mut operation = json!({"id":id,"device":auth.device_id,"controller_client":auth.principal_id,
        "name":auth.action,"state":"COMPLETED","at":at,"completedAt":at,"hash":fingerprint,"result":value});
    if let Some(owner) = auth.operation_owner() {
        operation["operation_owner"] = json!(owner);
    }
    if let Some(scope) = auth.workspace_scope {
        operation["lease_scope"] = json!(scope);
    }
    db.execute("INSERT INTO operations VALUES (?1,?2,'mcp','COMPLETED',?3)", params![id, auth.device_id, operation.to_string()])?;
    db.execute("INSERT INTO request_keys VALUES (?1,?2)", params![key,request_binding(&id,fingerprint,args).to_string()])?;
    Ok(mcp_operation_row(&operation))
}

pub(super) fn replay(db: &Connection, auth: Authority<'_>, args: &Value, fingerprint: &str) -> Result<Option<Value>> {
    let key = binding_id(auth, auth.action, request_key(args)?);
    let Some(saved) = binding(db, &key)? else { return Ok(None); };
    if saved["fingerprint"] != fingerprint {
        return Err(Error::invalid("operation_id_conflict"));
    }
    Ok(Some(mcp_operation_row(&row_operation(db, auth, required(&saved,"id")?)?)))
}

impl Ledger {
    pub fn worker_result_action(&mut self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let id = required(args, "task_id")?;
        let dispatch = required(args, "dispatch_id")?;
        let (status, summary) = if auth.action == "worker_result" { report_fields(args)? } else { ("", "") };
        let fingerprint = hash(&json!([id,dispatch,status,summary,args["run_id"]]));
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(prior) = replay(&tx, auth, args, &fingerprint)? {
            return Ok(prior);
        }
        let value = if let Some(run_id) = string(args,"run_id") {
            if auth.action != "task_abandon" { return Err(Error::invalid("invalid_worker_result")); }
            fusion_abandon(&tx, auth, run_id, id, dispatch)?
        } else {
            let (task, archived) = row_task(&tx, auth, id)?;
            let operation = row_operation(&tx, auth, required(&task,"operation_id")?)?;
            if operation_dispatch(&operation) != Some(dispatch) {
                return Err(Error::invalid("dispatch_not_found"));
            }
            if auth.action == "task_abandon" {
                if archived || task["state"] != "UNKNOWN" { return Err(Error::invalid("task_not_unknown")); }
                tx.execute("UPDATE tasks SET payload=json_remove(json_set(payload,'$.worker_abandoned_at',?2),'$.rust_recovery_pending')
                    WHERE id=?1 AND json_extract(payload,'$.worker_abandoned_at') IS NULL", params![id,timestamp()])?;
                json!({"task_id":id,"dispatch_id":dispatch,"state":"UNKNOWN","abandoned":true})
            } else {
                if result(&tx,id,dispatch)?.is_none() && (archived || !matches!(string(&task,"state"),
                    Some("SUBMITTING" | "ACKNOWLEDGED" | "RUNNING" | "WAITING"))) {
                    return Err(Error::invalid("dispatch_not_active"));
                }
                let owner = json!({"principal_id":operation["controller_client"],"device_id":task["device"],"task_id":id});
                if super::gates::pending(&tx,"task",id)? { return Err(Error::invalid("gate_pending")); }
                publish(&tx,&owner,id,dispatch,status,summary,"worker")?
            }
        };
        let answer = receipt(&tx,auth,args,&fingerprint,value)?;
        tx.commit()?;
        Ok(answer)
    }
}

fn fusion_key(device: &str, run_id: &str) -> String {
    hash(&json!([device,run_id]))
}

fn fusion_run(db: &Connection, device: &str, run_id: &str) -> Result<Value> {
    let key = fusion_key(device, run_id);
    let raw: Option<String> = db.query_row(
        "SELECT payload FROM documents WHERE collection='workbench-v2' AND key=?1",
        [key], |row| row.get(0),
    ).optional()?;
    parse(raw.ok_or(Error::invalid("fusion_run_not_found"))?)
}

fn fusion_attempt<'a>(run: &'a Value, task: &str, dispatch: &str) -> Result<&'a Value> {
    run["attempts"].as_array().and_then(|rows| rows.iter().find(|row|
        row["id"] == dispatch && row["taskId"] == task && row["kind"] == "task"))
        .ok_or(Error::invalid("dispatch_not_found"))
}

fn fusion_user_cancelled(attempt: &Value) -> bool {
    attempt["stopRequested"] == true && (attempt["nativeTerminal"]["confirmedCancellation"] == true
        || attempt["remoteObservation"]["native_state"] == "CANCELLED"
        || attempt["remoteObservation"]["state"] == "CANCELLED")
}

fn fusion_abandon(db: &Connection, auth: Authority<'_>, run_id: &str, task: &str, dispatch: &str) -> Result<Value> {
    let run = fusion_run(db, auth.device_id, run_id)?;
    let access = &run["externalAuthority"];
    if access["principal_id"] != auth.principal_id
        || access["hub_event_owner"].as_str() != auth.hub_event_owner
        || !valid_scope(&json!({"project_scope":access["workspace_scope"],"project":run["project"]["root"]}),auth)
    {
        return Err(Error::invalid("fusion_run_not_found"));
    }
    let attempt = fusion_attempt(&run, task, dispatch)?;
    if attempt["status"] != "unknown" || !attempt["endedAt"].is_null() {
        return Err(Error::invalid("task_not_unknown"));
    }
    let evidence = json!({"task_id":task,"dispatch_id":dispatch,"state":"UNKNOWN","abandoned":true});
    let key = fusion_key(auth.device_id, run_id);
    db.execute("INSERT OR IGNORE INTO core_metadata VALUES (?1,?2)",
        params![format!("worker-abandoned:{key}:{dispatch}"),evidence.to_string()])?;
    db.execute("UPDATE core_metadata SET value=(SELECT json_group_array(json(seat.value))
        FROM json_each(core_metadata.value) seat WHERE json_extract(seat.value,'$.id')<>?2) WHERE key=?1",
        params![format!("fusion_capacity:{key}"),dispatch])?;
    Ok(evidence)
}

impl Ledger {
    pub fn fusion_worker_result(&mut self, args: &Value) -> Result<Value> {
        let device = required(args,"device_id")?;
        let run_id = required(args,"run_id")?;
        let task = required(args,"task_id")?;
        let dispatch = required(args,"dispatch_id")?;
        let mode = required(args,"mode")?;
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let run = fusion_run(&tx,device,run_id)?;
        let attempt = fusion_attempt(&run,task,dispatch)?;
        let saved = result(&tx,task,dispatch)?;
        let abandoned: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM core_metadata WHERE key=?1)",
            [format!("worker-abandoned:{}:{dispatch}", fusion_key(device,run_id))], |row| row.get(0))?;
        if mode == "read" { return Ok(json!({"result":saved,"abandoned":abandoned})); }
        if abandoned {
            if mode == "terminal" { return Ok(json!({"result":saved,"abandoned":true})); }
            return Err(Error::invalid("dispatch_abandoned"));
        }
        let native_report;
        let (status, summary, source) = match mode {
            "report" => {
                request_key(args)?;
                let (status, summary) = report_fields(args)?;
                let binding = run["bindings"].as_array().and_then(|rows| rows.iter().find(|row| row["id"] == attempt["bindingId"]));
                if !binding.is_some_and(|row| string(row,"threadId").is_some() && row["threadId"] == args["native_thread_id"])
                    || string(args,"native_turn_id").is_none()
                    || !attempt["native"]["turnId"].is_null() && attempt["native"]["turnId"] != args["native_turn_id"]
                {
                    return Err(Error::invalid("dispatch_not_found"));
                }
                if saved.is_none() && (attempt["status"] != "running" || !attempt["endedAt"].is_null() || !attempt["nativeTerminal"].is_null()) {
                    return Err(Error::invalid("dispatch_not_active"));
                }
                (status, summary, "worker")
            }
            "terminal" => {
                let observation = &attempt["remoteObservation"];
                let remote_terminal = observation["terminal"] == true
                    && matches!(string(observation,"state"), Some("COMPLETED" | "FAILED" | "CANCELLED"))
                    && string(attempt,"remoteTaskId").is_some();
                if attempt["nativeTerminal"].is_null() && !remote_terminal {
                    return Err(Error::invalid("native_terminal_required"));
                }
                let terminal = &attempt["nativeTerminal"];
                native_report = if !remote_terminal && saved.is_none() && terminal["completed"] == true
                    && terminal["stopped"] != true && attempt["workerCollaboration"] == "next_turn_inbox"
                    && string(attempt, "remoteTaskId").is_none()
                {
                    string(terminal, "text").and_then(|text| super::worker_fallback::parse_report(text, task, dispatch))
                } else { None };
                let report = &observation["worker_result"];
                let completed = if remote_terminal {
                    observation["isolated_workspace"].is_null() &&
                        (observation["state"] == "COMPLETED" || observation["native_state"] == "COMPLETED")
                } else {
                    terminal["completed"] == true && terminal["stopped"] != true
                };
                // Recreate a remote fallback from native evidence, including older Relays
                // whose synthetic missing-report receipts used status=failed.
                if saved.is_none() && remote_terminal && report["task_id"] == attempt["remoteTaskId"] && string(report,"dispatch_id").is_some()
                    && matches!(string(report,"source"), Some("worker" | "native_report"))
                {
                    let (status, summary) = report_fields(report)?;
                    (status, summary, match string(report, "source") {
                        Some("native_report") => "native_report",
                        _ => "worker",
                    })
                } else if let Some(report) = &native_report {
                    let (status, summary) = report_fields(report)?;
                    (status, summary, "native_report")
                } else {
                    fallback(completed)
                }
            }
            _ => return Err(Error::invalid("invalid_worker_result")),
        };
        let access = &run["externalAuthority"];
        let owner = json!({"principal_id":string(access,"principal_id").unwrap_or(device),"device_id":device});
        let answer = publish(&tx,&owner,task,dispatch,status,summary,source)?;
        let attempts = run["tasks"].as_array().and_then(|rows| rows.iter().find(|row| row["id"] == task))
            .and_then(|row| row["attemptIds"].as_array());
        let mut failures = 0;
        if let Some(attempts) = attempts {
            for prior in attempts.iter().rev().filter_map(Value::as_str) {
                let prior_attempt = fusion_attempt(&run, task, prior)?;
                let prior_result = result(&tx,task,prior)?;
                if fusion_user_cancelled(prior_attempt) || !prior_result.as_ref().is_some_and(|row|
                    row["status"] == "failed" && (row["source"] != "fallback"
                        || prior_attempt["nativeTerminal"]["completed"] != true
                            && prior_attempt["remoteObservation"]["native_state"] != "COMPLETED"
                            && prior_attempt["remoteObservation"]["state"] != "COMPLETED"))
                { break; }
                failures += 1;
            }
        }
        tx.commit()?;
        Ok(json!({"result":answer,"abandoned":false,"circuit_open":failures >= 3,
            "user_cancelled":fusion_user_cancelled(attempt)}))
    }
}

pub(super) fn ordinary_task_status(db: &Connection, auth: Authority<'_>, task: &Value) -> Result<&'static str> {
    // Exact native cancellation is independent of the approval write receipt.
    if task["worker_native_state"] == "CANCELLED" && (string(task,"cancel_operation_id").is_some()
        || task["approval_response"]["decision"] == "reject") {
        return Ok("cancelled");
    }
    if task["worker_native_state"] == "COMPLETED" {
        if task["worker_result"]["status"] == "succeeded" { return Ok("succeeded"); }
        if task["isolated_workspace"].is_null() && missing_report_after_completion(task) {
            return Ok("awaiting_review");
        }
    }
    let Some(parent) = string(task, "retry_of") else { return Ok("retryable"); };
    let (previous, _) = row_task(db, auth, parent)?;
    if previous["worker_task_status"] != "cancelled" && !missing_report_after_completion(&previous)
        && previous["worker_result"]["status"] == "failed" {
        if let Some(grandparent) = string(&previous, "retry_of") {
            let (prior, _) = row_task(db, auth, grandparent)?;
            if prior["worker_task_status"] != "cancelled" && !missing_report_after_completion(&prior)
                && prior["worker_result"]["status"] == "failed" {
                return Ok("failed");
            }
        }
    }
    Ok("retryable")
}

pub(super) fn check_retry(db: &Connection, auth: Authority<'_>, previous: &str) -> Result<()> {
    let (first, _) = row_task(db, auth, previous)?;
    let already: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM tasks WHERE device=?1 AND json_extract(payload,'$.retry_of')=?2)",
        params![auth.device_id, previous], |row| row.get(0),
    )?;
    if already && (first["worker_result_required"] == true || first["worker_abandoned_at"].is_number()) {
        return Err(Error::invalid("worker_dispatch_already_retried"));
    }
    if first["worker_task_status"] == "failed" {
        return Err(Error::invalid("worker_failure_circuit_open"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ledger() -> Ledger {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("../../../../server/core/schema.sql")).unwrap();
        db.execute_batch(include_str!("../../../../server/core/workspace-schema.sql")).unwrap();
        super::super::document_store::initialize(&db).unwrap();
        super::super::gates::initialize(&db).unwrap();
        super::super::health::initialize(&db).unwrap();
        super::super::mail::initialize(&db).unwrap();
        initialize(&db).unwrap();
        Ledger { db, sqlite_settings: Value::Null }
    }

    fn authority<'a>(action: &'a str, principal: &'a str) -> Authority<'a> {
        Authority { action, principal_id: principal, device_id: "device", computer_id: "host",
            authorization_ref: "mcp-oauth", workspace_scope: None, hub_grant: None, hub_event_owner: None }
    }

    #[test]
    fn legacy_unknown_abandon_replays_and_releases_only_its_dispatch() {
        let mut ledger = ledger();
        super::super::task_index::initialize(&ledger.db).unwrap();
        let task = json!({"task_id":"legacy","operation_id":"op","device":"device","app":"fixture-agent",
            "project":"/test","state":"UNKNOWN","error":"stop_unknown","thread_id":"legacy-thread"});
        let operation = json!({"id":"op","device":"device","controller_client":"owner","name":"submit_task",
            "state":"UNKNOWN","hash":"legacy-intent","at":1,"task_id":"legacy"});
        ledger.db.execute("INSERT INTO tasks VALUES ('legacy','device','fixture-agent','UNKNOWN',0,?1)", [task.to_string()]).unwrap();
        ledger.db.execute("INSERT INTO operations VALUES ('op','device','mcp','UNKNOWN',?1)", [operation.to_string()]).unwrap();
        let observed = ledger.get_task(authority("get_task","owner"), &json!({"task_id":"legacy"})).unwrap();
        assert_eq!(observed["task"]["dispatch_id"],"op");
        let mut reader = authority("capacity_snapshot","owner");
        reader.hub_event_owner = Some("a");
        assert!(ledger.occupied_dispatch_seats(reader).unwrap()[0].3);
        reader.principal_id = "other";
        assert!(!ledger.occupied_dispatch_seats(reader).unwrap()[0].3);
        let request = json!({"task_id":"legacy","dispatch_id":"op","client_request_id":"abandon-once"});
        assert!(ledger.worker_result_action(authority("task_abandon","other"), &request).is_err());
        let first = ledger.worker_result_action(authority("task_abandon","owner"), &request).unwrap();
        let replay = ledger.worker_result_action(authority("task_abandon","owner"), &request).unwrap();
        let recovered = ledger.operation_status(authority("operation_status","owner"), &json!({
            "action":"task_abandon","client_request_id":"abandon-once","mcp_v3":true})).unwrap();
        assert_eq!(first,replay);
        assert_eq!(recovered["operation"],first);
        assert!(ledger.occupied_dispatch_seats(authority("get_task","owner")).unwrap().is_empty());
        let observed = ledger.get_task(authority("get_task","owner"), &json!({"task_id":"legacy","mcp_v3":true})).unwrap();
        assert_eq!(observed["task"]["state"],"UNKNOWN");
        assert!(observed["task"]["worker_abandoned_at"].is_number());
    }

    #[test]
    fn ordinary_circuit_counts_consecutive_failures_and_refuses_duplicate_retry() {
        let ledger = ledger();
        let auth = authority("retry_task", "owner");
        for (id, parent, expected) in [
            ("first",Value::Null,"retryable"),
            ("second",json!("first"),"retryable"),
            ("third",json!("second"),"failed"),
        ] {
            let mut task = json!({"task_id":id,"device":"device","app":"fixture-agent","project":"/test",
                "state":"FAILED","worker_result_required":true,"worker_result":{"status":"failed"},"retry_of":parent});
            assert_eq!(ordinary_task_status(&ledger.db, auth, &task).unwrap(), expected);
            task["worker_task_status"] = json!(expected);
            ledger.db.execute("INSERT INTO tasks VALUES (?1,'device','fixture-agent','FAILED',0,?2)",
                params![id, task.to_string()]).unwrap();
        }
        assert_eq!(check_retry(&ledger.db,auth,"first").unwrap_err().code,"worker_dispatch_already_retried");
        assert_eq!(check_retry(&ledger.db,auth,"third").unwrap_err().code,"worker_failure_circuit_open");
    }

    #[test]
    fn confirmed_user_cancel_keeps_native_terminal_and_does_not_open_circuit() {
        let ledger = ledger();
        let mut task = json!({"task_id":"cancelled-task","device":"device","cancel_operation_id":"stop"});
        let op = json!({"dispatch_attempt_id":"dispatch","controller_client":"owner"});
        task["worker_result_required"] = json!(true);
        let status = ordinary_terminal(&ledger.db, authority("get_task","owner"), &mut task, &op, "CANCELLED").unwrap();
        assert_eq!(status,"CANCELLED");
        assert_eq!(task["worker_native_state"],"CANCELLED");
        assert_eq!(task["worker_task_status"],"cancelled");
        assert_eq!(task["worker_result"]["status"],"failed");
        assert_eq!(task["worker_result"]["source"],"fallback");

        let run = json!({"id":"run","deviceId":"device","externalAuthority":{"principal_id":"owner"},
            "attempts":[
                {"id":"one","taskId":"task","kind":"task","nativeTerminal":{"completed":false}},
                {"id":"two","taskId":"task","kind":"task","nativeTerminal":{"completed":false}},
                {"id":"cancelled","taskId":"task","kind":"task","stopRequested":true,"nativeTerminal":{"confirmedCancellation":true}},
            ],"tasks":[{"id":"task","attemptIds":["one","two","cancelled"]}]});
        let mut ledger = ledger;
        let key = fusion_key("device","run");
        ledger.db.execute("INSERT INTO documents VALUES ('workbench-v2',?1,1,?2)",params![key,run.to_string()]).unwrap();
        for dispatch in ["one","two"] {
            let reply = ledger.fusion_worker_result(&json!({"device_id":"device","run_id":"run",
                "task_id":"task","dispatch_id":dispatch,"mode":"terminal"})).unwrap();
            assert_eq!(reply["circuit_open"],false);
        }
        let cancelled = ledger.fusion_worker_result(&json!({"device_id":"device","run_id":"run",
            "task_id":"task","dispatch_id":"cancelled","mode":"terminal"})).unwrap();
        assert_eq!(cancelled["result"]["status"],"failed");
        assert_eq!(cancelled["circuit_open"],false);
        assert_eq!(cancelled["user_cancelled"],true);

        let mut run = run;
        run["attempts"][2]["stopRequested"] = json!(false);
        ledger.db.execute("UPDATE documents SET payload=?2 WHERE key=?1",params![key,run.to_string()]).unwrap();
        let failure = ledger.fusion_worker_result(&json!({"device_id":"device","run_id":"run",
            "task_id":"task","dispatch_id":"cancelled","mode":"terminal"})).unwrap();
        assert_eq!(failure["circuit_open"],true);
        assert_eq!(failure["user_cancelled"],false);
    }

    #[test]
    fn local_fusion_accepts_only_a_matching_explicit_final_line() {
        let mut ledger = ledger();
        let key = fusion_key("device","run");
        let text = r#"RA_WORKER_RESULT {"task_id":"task","dispatch_id":"one","status":"succeeded","client_request_id":"done-one"}"#;
        let run = json!({"id":"run","deviceId":"device","externalAuthority":{"principal_id":"owner"},
            "attempts":[
                {"id":"one","taskId":"task","kind":"task","workerCollaboration":"next_turn_inbox","nativeTerminal":{"completed":true,"text":text}},
                {"id":"two","taskId":"task","kind":"task","workerCollaboration":"next_turn_inbox","nativeTerminal":{"completed":true,"text":text}}
            ],"tasks":[{"id":"task","attemptIds":["one","two"]}]});
        ledger.db.execute("INSERT INTO documents VALUES ('workbench-v2',?1,1,?2)",params![key,run.to_string()]).unwrap();
        for (dispatch, source) in [("one","native_report"), ("one","native_report"), ("two","fallback")] {
            let reply = ledger.fusion_worker_result(&json!({"device_id":"device","run_id":"run",
                "task_id":"task","dispatch_id":dispatch,"mode":"terminal"})).unwrap();
            assert_eq!(reply["result"]["source"],source);
            assert_eq!(reply["result"]["status"], if source == "fallback" { "awaiting_review" } else { "succeeded" });
        }
    }

    #[test]
    fn fusion_abandon_releases_occupancy_and_fences_stale_activity() {
        let mut ledger = ledger();
        let run_key = fusion_key("device", "run");
        let seat_key = format!("fusion_capacity:{run_key}");
        let doc = json!({"id":"run","deviceId":"device","externalAuthority":{"principal_id":"owner"},
            "attempts":[{"id":"dispatch","taskId":"task","kind":"task","status":"unknown"}]});
        let seats = json!([
            {"id":"dispatch","app":"fixture-agent","threadId":"unknown-thread","occupies":true,"pool":"fusion"},
            {"id":"other","app":"fixture-agent","threadId":"other-thread","occupies":true,"pool":"fusion"}
        ]);
        ledger.db.execute("INSERT INTO documents VALUES ('workbench-v2',?1,1,?2)",params![run_key,doc.to_string()]).unwrap();
        super::super::client_seats::store_session_activity(&ledger.db,&seat_key,&seats,3).unwrap();
        let input = json!({"run_id":"run","task_id":"task","dispatch_id":"dispatch","client_request_id":"abandon"});
        assert!(ledger.worker_result_action(authority("task_abandon","other"), &input).is_err());
        let receipt = ledger.worker_result_action(authority("task_abandon","owner"), &input).unwrap();
        assert_eq!(receipt["result"]["state"],"UNKNOWN");
        assert_eq!(receipt["result"]["abandoned"],true);
        assert_eq!(ledger.shared_dispatch_seats().unwrap().len(),1);
        super::super::client_seats::store_session_activity(&ledger.db,&seat_key,&seats,3).unwrap();
        assert_eq!(ledger.shared_dispatch_seats().unwrap().len(),1);
        let read = ledger.fusion_worker_result(&json!({"run_id":"run","device_id":"device",
            "task_id":"task","dispatch_id":"dispatch","mode":"read"})).unwrap();
        assert_eq!(read["abandoned"],true);
        assert_eq!(read["result"],Value::Null);
        assert_eq!(fusion_run(&ledger.db, "device", "run").unwrap(),doc);
    }

    #[test]
    fn worker_result_and_exit_race_preserve_one_result_and_one_mail() {
        let db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        super::super::mail::initialize(&db).unwrap();
        let owner = json!({"principal_id":"dispatcher","device_id":"relay"});
        let report = publish(&db,&owner,"task","dispatch","succeeded","Found an issue","worker").unwrap();
        let race = publish(&db,&owner,"task","dispatch","failed","Native exit","fallback").unwrap();
        assert_eq!(report,race);
        assert!(publish(&db,&owner,"task","dispatch","failed","Changed report","worker").is_err());
        let first = publish(&db,&owner,"other","interrupted","failed","Native exit","fallback").unwrap();
        assert_eq!(first["status"], "failed");
        assert_eq!(first["source"], "fallback");
        assert!(publish(&db,&owner,"other","interrupted","succeeded","Late report","worker").is_err());
        let retry = publish(&db,&owner,"other","retry","succeeded","","worker").unwrap();
        assert_eq!(retry["status"],"succeeded");
        let count: i64 = db.query_row("SELECT count(*) FROM mail_inbox", [], |row| row.get(0)).unwrap();
        assert_eq!(count,3);
    }
}
