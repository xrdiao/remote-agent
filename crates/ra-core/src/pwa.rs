use super::{Ledger, parse};
use crate::{error::{Error, Result}, wire::{hash, required, string, timestamp}};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use uuid::Uuid;

fn pwa_id(device: &str, id: &str) -> String {
    let hex = hash(&json!(["pwa.send.v1",device,id]));
    format!("{}-{}-4{}-8{}-{}", &hex[..8], &hex[8..12], &hex[13..16], &hex[17..20], &hex[20..32])
}

fn operation(db: &Connection, id: &str, device: &str) -> Result<Option<Value>> {
    db.query_row("SELECT payload FROM operations WHERE id=?1 AND device=?2 AND source='pwa'",params![id,device],
        |row| row.get::<_,String>(0)).optional()?.map(parse).transpose()
}

fn set_operation(db: &Connection, row: &Value) -> Result<()> {
    let changed = db.execute("UPDATE operations SET state=?2,payload=?3 WHERE id=?1 AND source='pwa'",
        params![required(row,"id")?,required(row,"state")?,row.to_string()])?;
    if changed != 1 { return Err(Error::unknown()); }
    Ok(())
}

impl Ledger {
    pub fn pwa(&mut self, method: &str, args: &Value) -> Result<Value> {
        let device = required(args,"device")?;
        if method == "replay" {
            return Ok(operation(&self.db,&pwa_id(device,required(args,"pwa_id")?),device)?
                .and_then(|row| row.get("frame").cloned()).unwrap_or(Value::Null));
        }
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let result = match method {
            "reserve" => {
                let public = required(args,"pwa_id")?;
                let id = pwa_id(device,public);
                if let Some(row) = operation(&tx,&id,device)? {
                    return Ok(if row["hash"] == args["hash"] {
                        json!({"id":id,"replay":true,"frame":row["frame"]})
                    } else { json!({"conflict":true}) });
                }
                let row = json!({"id":id,"device":device,"name":"send_message","source":"pwa","rust_managed":true,
                    "state":"RECEIVED","at":timestamp(),"hash":required(args,"hash")?,"app":args["app"],
                    "pwa_id":public,"request_id":args["request_id"],"dispatch_attempt_id":Uuid::new_v4().to_string()});
                tx.execute("INSERT INTO operations VALUES (?1,?2,'pwa','RECEIVED',?3)",params![id,device,row.to_string()])?;
                json!({"id":id})
            }
            "fence" => {
                let id = required(args,"id")?;
                let mut row = operation(&tx,id,device)?.ok_or(Error::unknown())?;
                if row["state"] != "RECEIVED" { return Err(Error::unknown()); }
                let at = timestamp();
                row["state"] = json!("STARTED");
                row["boundary"] = args["proof"].clone();
                row["boundary"]["at"] = json!(at);
                if let Some(task) = args.get("task").filter(|value| !value.is_null()) {
                    let mut task = task.clone();
                    let task_id = required(&task,"task_id")?.to_owned();
                    if Uuid::parse_str(&task_id).is_err() || task["device"] != device || task["operation_id"] != id
                        || task["execution_source"] != "pwa" || task["state"] != "SUBMITTING"
                    {
                        return Err(Error::invalid("invalid_pwa_task_binding"));
                    }
                    let app = required(&task,"app")?.to_owned();
                    if task["when"] == "idle" {
                        let occupied: bool = tx.query_row(
                            "SELECT EXISTS(SELECT 1 FROM tasks WHERE archived=0 AND app=?1
                               AND state IN ('SUBMITTING','ACKNOWLEDGED','RUNNING','WAITING')
                               AND json_extract(payload,'$.thread_id')=?2
                               AND coalesce(json_extract(payload,'$.window_id'),'')=?3)",
                            params![app,required(&task,"thread_id")?,task["window_id"].as_str().unwrap_or_default()],
                            |row| row.get(0),
                        )?;
                        if occupied || super::client_seats::shared_has_session(&tx,&app,required(&task,"thread_id")?)? {
                            return Err(Error::invalid("native_session_claimed"));
                        }
                    }
                    row["app"] = json!(app);
                    row["task_id"] = json!(task_id);
                    task["created"] = row["at"].clone();
                    task["updated"] = json!(at);
                    task["operation_input_sha256"] = row["hash"].clone();
                    if task["native_request_id"] == task_id {
                        task["rust_native_checkpoint"] = json!(true);
                    }
                    task["rust_dispatch"] = json!({"authority":{"action":"submit_task","authorization_ref":"paired-pwa",
                        "device_id":device,"computer_id":required(args,"computer_id")?,"principal_id":format!("pwa:{device}")}});
                    tx.execute("INSERT INTO tasks VALUES (?1,?2,?3,'SUBMITTING',0,?4)",
                        params![task_id,device,app,task.to_string()])?;
                    let identity = json!([task["app"],task["transport"].as_str().unwrap_or_default(),
                        task["project"],task["window_id"],task["thread_id"]]);
                    tx.execute("INSERT INTO sessions VALUES (?1,?2) ON CONFLICT(id) DO NOTHING",params![hash(&identity),
                        json!({"app":task["app"],"transport":task["transport"],"project":task["project"],
                            "window_id":task["window_id"],"thread_id":task["thread_id"]}).to_string()])?;
                }
                set_operation(&tx,&row)?;
                json!({"recorded":true})
            }
            "finish" => {
                let id = required(args,"id")?;
                let Some(mut row) = operation(&tx,id,device)? else { return Err(Error::unknown()); };
                if matches!(string(&row,"state"),Some("ACKNOWLEDGED"|"FAILED"|"CANCELLED"|"COMPLETED")) {
                    return Ok(Value::Null);
                }
                let receipt = &args["message"];
                if !receipt.is_null() && row["request_id"].is_string() && receipt["requestId"] != row["request_id"] {
                    return Err(Error::invalid("native_observation_identity_mismatch"));
                }
                let ack = receipt["t"] == "sent" && receipt["pending"] != true
                    && (string(receipt,"messageId").is_some() || string(receipt,"queueId").is_some());
                if ack && row["boundary"].is_null() { return Err(Error::unknown()); }
                let state = if ack { "ACKNOWLEDGED" }
                    else if receipt["cancelled"] == true { "CANCELLED" }
                    else if receipt.is_null() || receipt["unknown"] == true || receipt["t"] == "sent" { "UNKNOWN" }
                    else { "FAILED" };
                let now = timestamp();
                row["state"] = json!(state);
                if args["frame"].is_object() { row["frame"] = args["frame"].clone(); }
                row["completedAt"] = json!(now);
                set_operation(&tx,&row)?;
                if let Some(id) = string(&row,"task_id") {
                    if let Some(payload) = tx.query_row("SELECT payload FROM tasks WHERE id=?1 AND device=?2 AND archived=0",
                        params![id,device],|row| row.get::<_,String>(0)).optional()?
                    {
                        let mut task = parse(payload)?;
                        if !matches!(string(&task,"state"),Some("FAILED"|"CANCELLED"|"COMPLETED")) {
                            crate::contract::set_task_state(&mut task, state)?;
                            task["updated"] = json!(now);
                            if ack { task["submitted"] = json!(now); }
                            if state == "UNKNOWN" { task["note"] = json!("native_submit_unconfirmed"); }
                            for (from,to) in [("messageId","native_message_id"),("turnId","native_turn_id"),("queueId","native_queue_id")] {
                                if !receipt[from].is_null() { task[to] = receipt[from].clone(); }
                            }
                            if string(receipt,"queueId").is_some() { task["native_queued"] = json!(receipt["queued"]==true); }
                            tx.execute("UPDATE tasks SET state=?2,payload=?3 WHERE id=?1",params![id,state,task.to_string()])?;
                        }
                    }
                }
                Value::Null
            }
            _ => return Err(Error::invalid("method_not_found")),
        };
        tx.commit()?;
        Ok(result)
    }
}
