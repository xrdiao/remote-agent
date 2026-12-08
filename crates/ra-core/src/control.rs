use super::{Ledger, binding, binding_id, request_binding, row_operation, row_task};
use crate::contract::{operation_view, receipt_result, task_view};
use crate::error::{Error, Result};
use crate::wire::{Authority, hash, request_key, required, string, timestamp};
use rusqlite::{TransactionBehavior, params};
use serde_json::{Value, json};
use uuid::Uuid;

pub enum Control {
    LocalCancel,
    Replay(Value),
    Dispatch(Value),
}

fn pair(operation: &Value, task: &Value, archived: bool, auth: Authority<'_>, key: &str) -> Result<Value> {
    Ok(json!({"operation":operation_view(operation,auth,Some(key))?, "task":task_view(task,archived,auth)?}))
}

fn approval_args(input: &Value) -> Result<Value> {
    let kind = required(input, "kind")?;
    let native = required(input, "native_request_id")?;
    let decision = required(input, "decision")?;
    if !matches!(kind, "permission" | "question") || !matches!(decision, "once" | "reject")
        || !(4..=160).contains(&native.len())
        || !native.bytes().all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
    {
        return Err(Error::invalid("invalid_approval"));
    }
    let mut arguments = json!({"kind":kind,"request_id":native,"decision":decision});
    if let Some(answers) = input.get("answers") {
        if !answers.is_array() { return Err(Error::invalid("invalid_approval_answers")); }
        arguments["answers"] = answers.clone();
    }
    Ok(arguments)
}

impl Ledger {
    pub fn prepare_control(&mut self, auth: Authority<'_>, method: &str, input: &Value, driver_available: bool) -> Result<Control> {
        let task_id = required(input, "task_id")?;
        let client = request_key(input)?;
        let approval = method == "approve_task";
        let mut arguments = if approval { approval_args(input)? } else { json!({}) };
        arguments["task_id"] = json!(task_id);
        let key = binding_id(auth, method, client);
        let digest = hash(&json!([arguments]));
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (mut task, archived) = row_task(&tx,auth,task_id)?;
        if let Some(saved) = binding(&tx,&key)? {
            if string(&saved,"fingerprint") != Some(&digest) { return Err(Error::invalid("operation_id_conflict")); }
            let op = row_operation(&tx,auth,required(&saved,"id")?)?;
            return Ok(Control::Replay(pair(&op,&task,archived,auth,client)?));
        }
        let current = required(&task,"state")?.to_owned();
        if !approval && current == "QUEUED" && !archived {
            return Ok(Control::LocalCancel);
        }
        if archived || current == "UNKNOWN" { return Err(Error::unknown()); }
        let terminal = matches!(current.as_str(),"COMPLETED" | "CANCELLED" | "FAILED");
        if !terminal && (!matches!(current.as_str(),"ACKNOWLEDGED" | "RUNNING" | "WAITING")
            || string(&task,"native_message_id").is_none() || string(&task,"thread_id").is_none())
        {
            return Err(Error::unknown());
        }
        if !terminal && !driver_available { return Err(Error::unavailable()); }
        if let Some(reference) = input.get("native_ref") {
            for (field, row_field) in [("app","app"),("project_path","project"),("thread_id","thread_id"),
                ("window_id","window_id"),("native_message_id","native_message_id"),("native_turn_id","native_turn_id")] {
                if reference.get(field).is_some_and(|found| found != &task[row_field]) {
                    return Err(Error::invalid("native_observation_identity_mismatch"));
                }
            }
        }
        let id = Uuid::new_v4().to_string();
        let attempt = Uuid::new_v4().to_string();
        let at = timestamp();
        let state = if terminal { current.as_str() } else { "STARTED" };
        let mut operation = json!({
            "id":id,"name":method,"state":state,"at":at,"task_id":task_id,"device":auth.device_id,
            "controller_client":auth.principal_id,"hash":hash(&json!([auth.device_id,method,arguments])),
            "dispatch_attempt_id":attempt,"rust_managed":true,
        });
        if let Some(owner) = auth.operation_owner() { operation["operation_owner"] = json!(owner); }
        if terminal { operation["completedAt"] = json!(at); }
        if approval {
            let native = required(&arguments,"request_id")?;
            if current != "WAITING" || task["pending"]["kind"] != arguments["kind"] || task["pending"]["id"] != native {
                return Err(Error::invalid("native_approval_not_current"));
            }
            if string(&task,"exclusive_approval_client").is_some_and(|owner| owner != auth.principal_id) {
                return Err(Error::invalid("native_approval_owned_by_submitter"));
            }
            let mut answered = task["answered_request_ids"].as_array().cloned().unwrap_or_default();
            if answered.iter().any(|id| id == native) || task["approval_response"]["request_id"] == native {
                return Err(Error::invalid("native_approval_already_answered"));
            }
            answered.push(json!(native));
            task["answered_request_ids"] = json!(answered);
            task["approval_response"] = json!({"request_id":native,"decision":arguments["decision"],"state":"UNCONFIRMED"});
            task["approval_operation_id"] = json!(id);
        } else if !terminal {
            if string(&task,"cancel_operation_id").is_some() { return Err(Error::unknown()); }
            task["cancel_operation_id"] = json!(id);
            task["cancel_requested"] = json!(true);
            task["cancel_native_turn_id"] = task["native_turn_id"].clone();
            task["cancel_native_generation_id"] = task["native_generation_id"].clone();
            task["note"] = json!("native_cancel_requested_unconfirmed");
        }
        tx.execute("INSERT INTO request_keys VALUES (?1,?2)",params![key,request_binding(&id,&digest,input).to_string()])?;
        tx.execute("INSERT INTO operations VALUES (?1,?2,'mcp',?3,?4)",params![id,auth.device_id,state,operation.to_string()])?;
        if !terminal {
            tx.execute("UPDATE tasks SET payload=?2 WHERE id=?1",params![task_id,task.to_string()])?;
        }
        tx.commit()?;
        if terminal { return Ok(Control::Replay(pair(&operation,&task,archived,auth,client)?)); }
        Ok(Control::Dispatch(json!({"authority":auth.as_json(),"operation_id":id,"attempt_id":attempt,
            "task_id":task_id,"action":method,"arguments":arguments,"task":task})))
    }

    pub fn finish_control(&mut self, auth: Authority<'_>, input: &Value, work: &Value, receipt: Option<Value>) -> Result<Value> {
        let task_id = required(work,"task_id")?;
        let id = required(work,"operation_id")?;
        let client = request_key(input)?;
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (mut task, archived) = row_task(&tx,auth,task_id)?;
        let mut operation = row_operation(&tx,auth,id)?;
        if operation["state"] != "STARTED" { return Err(Error::unknown()); }
        let proof = receipt.as_ref().filter(|receipt| receipt["acknowledged"] == true
            && receipt["operation_id"] == id && receipt["task_id"] == task_id
            && receipt["attempt_id"] == work["attempt_id"]
            && receipt["native_message_id"] == work["task"]["native_message_id"]
            && receipt["thread_id"] == work["task"]["thread_id"]
            && (work["action"] != "approve_task" || receipt["request_id"] == work["arguments"]["request_id"]));
        let at = timestamp();
        let state = if proof.is_some() { "ACKNOWLEDGED" } else { "UNKNOWN" };
        operation["state"] = json!(state);
        operation["completedAt"] = json!(at);
        if !archived {
            let terminal = matches!(string(&task, "state"), Some("COMPLETED" | "FAILED" | "CANCELLED"));
            if work["action"] == "approve_task" && task["approval_operation_id"] == id {
                if let Some(proof) = proof {
                    task["approval_response"]["state"] = json!("CONFIRMED");
                    task["approval_response"]["evidence"] = proof["evidence"].clone();
                    if !terminal && task["pending"]["id"] == work["arguments"]["request_id"] {
                        crate::contract::set_task_state(&mut task, "ACKNOWLEDGED")?;
                        task["pending"] = Value::Null;
                        tx.execute("DELETE FROM interactions WHERE task_id=?1",[task_id])?;
                    }
                }
            } else if !terminal && task["cancel_operation_id"] == id {
                task["cancel_requested"] = json!(true);
                task["cancel_acknowledged"] = json!(proof.is_some());
                task["cancel_native_turn_id"] = work["task"]["native_turn_id"].clone();
                task["cancel_native_generation_id"] = work["task"]["native_generation_id"].clone();
                task["note"] = json!("native_cancel_requested_unconfirmed");
            }
            if !terminal || work["action"] == "approve_task" && task["approval_operation_id"] == id && proof.is_some() {
                task["updated"] = json!(at);
                tx.execute("UPDATE tasks SET state=?2,payload=?3 WHERE id=?1",
                    params![task_id,required(&task,"state")?,task.to_string()])?;
            }
        }
        let public = receipt_result(&task);
        operation["result"] = public;
        tx.execute("UPDATE operations SET state=?2,payload=?3 WHERE id=?1",params![id,state,operation.to_string()])?;
        tx.commit()?;
        pair(&operation,&task,archived,auth,client)
    }
}

impl Ledger {
    pub fn checkpoint_approval(&mut self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let id = required(args, "operation_id")?;
        let task_id = required(args, "task_id")?;
        let approval = &args["approval"];
        let command = &approval["command"];
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut operation = row_operation(&tx, auth, id)?;
        let (task, archived) = row_task(&tx, auth, task_id)?;
        if archived || operation["state"] != "STARTED" || operation["name"] != "approve_task"
            || operation["rust_managed"] != true || operation["controller_client"] != auth.principal_id
            || operation["task_id"] != task_id || operation["dispatch_attempt_id"] != args["attempt_id"]
            || operation.get("approval_checkpoint").is_some() || task["state"] != "WAITING"
            || task["approval_operation_id"] != id || !matches!(string(approval, "decision"), Some("once" | "reject"))
            || string(approval, "request_id").is_none()
            || approval["request_id"] != task["approval_response"]["request_id"]
            || approval["decision"] != task["approval_response"]["decision"]
            || approval["request_id"] != task["pending"]["id"]
            || command["requestId"].is_null() || command["requestId"] != task["pending"]["native"]["requestId"]
            || string(command, "turnId").is_none() || command["turnId"] != task["native_turn_id"]
            || command["turnId"] != task["pending"]["native"]["turnId"]
            || string(command, "itemId").is_none()
        {
            return Err(Error::invalid("native_checkpoint_rejected"));
        }
        operation["approval_checkpoint"] = json!({
            "request_id":approval["request_id"], "decision":approval["decision"], "command":command,
            "thread_id":task["thread_id"], "native_message_id":task["native_message_id"]
        });
        tx.execute("UPDATE operations SET payload=?2 WHERE id=?1", params![id,operation.to_string()])?;
        tx.commit()?;
        Ok(json!({"recorded":true}))
    }

    pub fn approval_observation_request(&self, auth: Authority<'_>, args: &Value) -> Result<Option<Value>> {
        let operation = self.operation_status_row(auth, args)?;
        let Some(approval) = operation.get("approval_checkpoint").filter(|_| operation["state"] == "UNKNOWN"
            && operation["name"] == "approve_task" && operation["rust_managed"] == true) else { return Ok(None); };
        let (task, archived) = row_task(&self.db, auth, required(&operation, "task_id")?)?;
        if archived || task["thread_id"] != approval["thread_id"]
            || task["native_message_id"] != approval["native_message_id"]
            || task["native_turn_id"] != approval["command"]["turnId"]
        {
            return Ok(None);
        }
        Ok(Some(json!({
            "authority":auth.as_json(), "operation_id":operation["id"], "attempt_id":operation["dispatch_attempt_id"],
            "task_id":task["task_id"], "task":task, "approval":approval
        })))
    }

    pub fn record_approval_observation(&mut self, auth: Authority<'_>, request: &Value, observed: &Value) -> Result<()> {
        let id = required(request, "operation_id")?;
        let task_id = required(request, "task_id")?;
        let approval = &request["approval"];
        let command = &approval["command"];
        let evidence = &observed["command_approval"];
        let exact_outcome = matches!(
            (string(approval, "decision"), string(evidence, "outcome"), string(evidence, "status")),
            (Some("once"), Some("executed"), Some("completed" | "failed"))
                | (Some("reject"), Some("declined"), Some("declined"))
        );
        if observed["operation_id"] != id || observed["task_id"] != task_id
            || observed["attempt_id"] != request["attempt_id"] || observed["thread_id"] != approval["thread_id"]
            || observed["native_message_id"] != approval["native_message_id"]
            || observed["native_turn_id"] != command["turnId"] || evidence["turnId"] != command["turnId"]
            || evidence["itemId"] != command["itemId"] || !exact_outcome
        {
            return Ok(());
        }
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut operation = row_operation(&tx, auth, id)?;
        let (mut task, archived) = row_task(&tx, auth, task_id)?;
        if archived || operation["state"] != "UNKNOWN" || operation["approval_checkpoint"] != *approval
            || operation["dispatch_attempt_id"] != request["attempt_id"]
            || task["thread_id"] != approval["thread_id"] || task["native_message_id"] != approval["native_message_id"]
            || task["native_turn_id"] != command["turnId"]
        {
            return Ok(());
        }
        let at = timestamp();
        let response = json!({
            "request_id":approval["request_id"], "decision":approval["decision"], "state":"CONFIRMED", "evidence":evidence
        });
        if task["approval_operation_id"] == id {
            task["approval_response"] = response.clone();
            task["updated"] = json!(at);
            tx.execute("UPDATE tasks SET payload=?2 WHERE id=?1", params![task_id,task.to_string()])?;
        }
        let mut result = receipt_result(&task);
        result["approval_response"] = response;
        operation["original_receipt"] = json!({"state":"UNKNOWN", "completedAt":operation["completedAt"]});
        operation["observed_receipt"] = evidence.clone();
        operation["state"] = json!("ACKNOWLEDGED");
        operation["completedAt"] = json!(at);
        operation["result"] = result;
        tx.execute("UPDATE operations SET state='ACKNOWLEDGED',payload=?2 WHERE id=?1", params![id,operation.to_string()])?;
        tx.commit()?;
        Ok(())
    }
}
