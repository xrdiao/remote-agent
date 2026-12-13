use super::{Ledger, binding, binding_id, parse, request_binding, row_operation};
use crate::contract::{mcp_operation_row, set_task_state};
use crate::error::{Error, Result};
use crate::wire::{Authority, hash, request_key, required, string, timestamp};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use uuid::Uuid;

const ACTION: &str = "settle_task_occupancy";
const OCCUPIED: &str = "('SUBMITTING','ACKNOWLEDGED','RUNNING','WAITING')";

fn task_row(db: &Connection, id: &str) -> Result<Option<Value>> {
    let row: Option<String> = db.query_row("SELECT payload FROM tasks WHERE id=?1 AND archived=0",
        [id], |row| row.get(0)).optional()?;
    row.map(parse).transpose()
}

fn active(task: &Value) -> bool {
    matches!(string(task, "state"), Some("ACKNOWLEDGED" | "RUNNING" | "WAITING"))
}

// A queue acknowledgement can precede creation of a native message.
fn queue_only(task: &Value) -> bool {
    task["state"] == "ACKNOWLEDGED" && task["native_queued"] == true
        && string(task, "native_message_id").is_none() && task["native_turn_id"].is_null()
        && string(task, "native_request_id").is_some() && task["native_request_id"] == task["native_queue_id"]
}

fn source_authority<'a>(task: &'a Value, operation: &'a Value) -> Result<Authority<'a>> {
    let saved = &task["rust_dispatch"]["authority"];
    let authorization_ref = if string(operation, "operation_owner").is_some() { "paired-hub-peer" } else { "maintenance" };
    Ok(Authority {
        principal_id: string(operation,"controller_client").or_else(||string(saved,"principal_id")).unwrap_or("relay"),
        device_id: required(task,"device")?,
        computer_id: string(saved,"computer_id").unwrap_or("local"),
        action: "get_task",
        authorization_ref,
        workspace_scope: None,
        hub_grant: None,
        hub_event_owner: None,
    })
}

fn task_operation(db: &Connection, task: &Value) -> Result<Value> {
    let Some(id) = string(task, "operation_id") else { return Ok(Value::Null); };
    let row: Option<String> = db.query_row("SELECT payload FROM operations WHERE id=?1 AND device=?2",
        params![id,required(task,"device")?], |row| row.get(0)).optional()?;
    Ok(row.map(parse).transpose()?.unwrap_or(Value::Null))
}

fn replay(db: &Connection, auth: Authority<'_>, args: &Value) -> Result<Option<Value>> {
    let id = required(args, "task_id")?;
    let key = binding_id(auth, ACTION, request_key(args)?);
    let Some(saved) = binding(db, &key)? else { return Ok(None); };
    if saved["fingerprint"] != hash(&json!([id])) {
        return Err(Error::invalid("operation_id_conflict"));
    }
    Ok(Some(mcp_operation_row(&row_operation(db,auth,required(&saved,"id")?)?)))
}

fn check_local(auth: Authority<'_>) -> Result<()> {
    if auth.authorization_ref != "mcp-oauth" || auth.workspace_scope.is_some() {
        return Err(Error::invalid("scope_required"));
    }
    Ok(())
}

impl Ledger {
    pub fn list_task_occupancy(&self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        check_local(auth)?;
        let app = string(args,"app");
        let after = string(args,"after").unwrap_or("");
        let limit = args["limit"].as_u64().unwrap_or(10).clamp(1,100) as usize;
        let mut stmt = self.db.prepare_cached(&format!(
            "SELECT id,app,state FROM tasks WHERE archived=0 AND state IN {OCCUPIED}
             AND id>?1 AND (?2 IS NULL OR app=?2) ORDER BY id LIMIT ?3"))?;
        let rows = stmt.query_map(params![after,app,limit+1], |row| Ok(json!({
            "task_id":row.get::<_,String>(0)?, "app":row.get::<_,String>(1)?,
            "ledger_state":row.get::<_,String>(2)?, "redacted":true,
        })))?;
        let mut tasks = rows.collect::<std::result::Result<Vec<_>,_>>()?;
        let more = tasks.len() > limit;
        tasks.truncate(limit);
        let cursor = more.then(|| tasks[limit-1]["task_id"].clone());
        Ok(json!({"occupancy":tasks,"next_cursor":cursor}))
    }

    pub fn occupancy_replay(&self, auth: Authority<'_>, args: &Value) -> Result<Option<Value>> {
        check_local(auth)?;
        replay(&self.db,auth,args)
    }

    pub fn occupancy_request(&self, id: &str, automatic: bool) -> Result<Option<Value>> {
        let Some(task) = task_row(&self.db,id)?.filter(active) else { return Ok(None); };
        if string(&task,"thread_id").is_none() || (string(&task,"native_message_id").is_none() && !queue_only(&task)) {
            return Ok(None);
        }
        let operation = task_operation(&self.db,&task)?;
        let authority = source_authority(&task,&operation)?;
        Ok(Some(json!({"authority":authority.as_json(), "task_id":id,
            "operation_id":string(&operation,"id").unwrap_or(id),
            "attempt_id":string(&operation,"dispatch_attempt_id").unwrap_or(id),
            "task":task, "occupancy_check":true, "automatic":automatic})))
    }

    pub fn settle_task_occupancy(&mut self, actor: Option<Authority<'_>>, args: &Value,
        request: Option<&Value>, observed: &Value) -> Result<Option<Value>>
    {
        let id = required(args,"task_id")?;
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(actor) = actor {
            check_local(actor)?;
            if let Some(prior) = replay(&tx,actor,args)? { return Ok(Some(prior)); }
        }
        let task = task_row(&tx,id)?.ok_or(Error::invalid("task_not_found"))?;
        let old_state = required(&task,"state")?;
        let operation = task_operation(&tx,&task)?;
        let now = timestamp();
        let proof = request.filter(|request| request["task"] == task
            && observed["task_id"] == id && observed["operation_id"] == request["operation_id"]
            && observed["attempt_id"] == request["attempt_id"] && observed["thread_id"] == task["thread_id"]
            && observed["native_request_id"] == task["native_request_id"]);
        let queued = queue_only(&task);
        let queue_cancelled = queued && observed["native_queue_id"] == task["native_queue_id"] && observed["state"] == "CANCELLED"
            && observed["occupancy"] == "queue_cancelled" && operation["rust_managed"] == true
            && operation["task_id"] == task["task_id"] && operation["request_id"] == task["native_request_id"];
        let exact = proof.is_some() && observed["exact"] == true && (!queued || queue_cancelled)
            && observed["native_message_id"] == task["native_message_id"]
            && (task["native_turn_id"].is_null() || observed["native_turn_id"] == task["native_turn_id"]);
        let terminal = exact && matches!(string(observed,"state"),Some("COMPLETED" | "FAILED" | "CANCELLED"));
        let occupied = proof.is_some() && (observed["occupancy"] == "active"
            || exact && matches!(string(observed,"state"),Some("RUNNING" | "WAITING")));
        let basis = if queued {
            // Neither an idle session nor a missing queue record proves cancellation.
            terminal.then_some("native_queue_cancelled")
        } else if terminal { Some("native_terminal") }
            else if occupied || proof.is_none() { None }
            else { match string(observed,"occupancy") {
                Some("archived") => Some("native_archived"),
                Some("detached") => Some("native_query_detached"),
                Some("idle") if task["cancel_requested"] != true => Some("native_idle_without_terminal_result"),
                _ => None,
            }};
        if active(&task) && exact && operation["rust_managed"] == true && (terminal || actor.is_none()) {
            Self::record_observation_tx(&tx,source_authority(&task,&operation)?,&task,observed)?;
        }

        let mut settled = false;
        let mut state = old_state.to_owned();
        let mut result = if !active(&task) && old_state != "SUBMITTING" { "already_released" }
            else if occupied { "active" } else { "unconfirmed" };
        if active(&task) && basis.is_some() {
            let mut current = task_row(&tx,id)?.ok_or(Error::invalid("task_not_found"))?;
            if queued {
                if current["state"] != "CANCELLED" { return Err(Error::invalid("task_occupancy_unconfirmed")); }
                current["native_queued"] = json!(false);
            } else if active(&current) {
                set_task_state(&mut current, "UNKNOWN")?;
                current["pending"] = Value::Null;
                current["note"] = json!(basis);
                current["error"] = json!(basis);
                if let Some(row) = current.as_object_mut() {
                    for key in ["rust_recovery_pending","cancel_requested","cancel_waiting"] { row.remove(key); }
                }
                tx.execute("DELETE FROM interactions WHERE task_id=?1",[id])?;
            }
            let caller = actor.map(|a| json!({"principal_id":a.principal_id,"device_id":a.device_id}))
                .unwrap_or_else(||json!({"principal_id":"relay_observer","device_id":task["device"]}));
            let auto_key = format!("observe:{}",hash(&json!([id,task["native_request_id"],task["native_turn_id"]])));
            let key = actor.map(|_| request_key(args)).transpose()?.unwrap_or(&auto_key);
            let evidence = json!({"previous_state":old_state,"reason":basis,"observed_at":now,
                "source":if actor.is_some() { ACTION } else if task["rust_recovery_pending"] == true {
                    "relay_startup"
                } else { "relay_observer" },
                "initiator":caller,"client_request_id":key,"native_request_id":task["native_request_id"],
                "native_turn_id":task["native_turn_id"]});
            current["occupancy_release"] = evidence;
            if queued { current["occupancy_release"]["native_queue_id"] = task["native_queue_id"].clone(); }
            current["updated"] = json!(now);
            state = required(&current,"state")?.to_owned();
            tx.execute("UPDATE tasks SET state=?2,payload=?3 WHERE id=?1",params![id,state,current.to_string()])?;
            settled = true;
            result = "released";
        } else if actor.is_none() && task["rust_recovery_pending"] == true {
            // An unavailable observation does not free a seat or fence future work indefinitely.
            tx.execute("UPDATE tasks SET payload=json_remove(payload,'$.rust_recovery_pending') WHERE id=?1",[id])?;
        }

        let Some(actor) = actor else {
            let nudge = if active(&task) && exact && !terminal && operation["rust_managed"] == true {
                super::health::task_sample(&tx, &task, &operation["dispatch_attempt_id"], observed)?
            } else { None };
            tx.commit()?;
            return Ok(nudge);
        };
        let request_id = request_key(args)?;
        let receipt_id = Uuid::new_v4().to_string();
        let status = if settled || result == "already_released" { "SUCCEEDED" } else { "FAILED" };
        let reported = if occupied && exact { observed["state"].as_str().unwrap_or(old_state) } else { &state };
        let digest = hash(&json!([id]));
        let mut receipt = json!({"id":receipt_id,"name":ACTION,"state":status,"device":actor.device_id,
            "controller_client":actor.principal_id,"hash":digest,"at":now,"completedAt":now,"rust_managed":true,
            "result":{"target_task_id":id,"app":task["app"],"status":result,"ledger_state":state,
                "native_state":if occupied && !exact { "ACTIVE" } else if occupied || terminal { reported } else { "UNCONFIRMED" },
                "evidence":basis.or_else(||string(&task["occupancy_release"],"reason")),"redacted":true}});
        if status == "FAILED" {
            receipt["error"] = json!(if occupied { "task_occupancy_active" } else { "task_occupancy_unconfirmed" });
        }
        tx.execute("INSERT INTO request_keys VALUES (?1,?2)",
            params![binding_id(actor,ACTION,request_id),request_binding(&receipt_id,&digest,args).to_string()])?;
        tx.execute("INSERT INTO operations VALUES (?1,?2,'mcp',?3,?4)",
            params![receipt_id,actor.device_id,status,receipt.to_string()])?;
        tx.commit()?;
        Ok(Some(mcp_operation_row(&receipt)))
    }
}
