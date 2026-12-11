use super::{Ledger, parse};
use crate::{error::{Error, Result}, wire::{hash, required, string, timestamp}};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use uuid::Uuid;

fn operation(db: &Connection, id: &str, device: &str, source: &str) -> Result<Option<Value>> {
    db.query_row("SELECT payload FROM operations WHERE id=?1 AND device=?2 AND source=?3",
        params![id,device,source], |row| row.get::<_,String>(0)).optional()?.map(parse).transpose()
}

fn set_operation(db: &Connection, row: &Value, source: &str) -> Result<()> {
    let changed = db.execute("UPDATE operations SET state=?2,payload=?3 WHERE id=?1 AND source=?4",
        params![required(row,"id")?,required(row,"state")?,row.to_string(),source])?;
    if changed != 1 { return Err(Error::unknown()); }
    Ok(())
}

impl Ledger {
    pub fn external_send(&mut self, method: &str, args: &Value) -> Result<Value> {
        let device = required(args,"device")?;
        let source = required(args,"source")?;
        let id = required(args,"id")?;
        if Uuid::parse_str(id).is_err() || source == "mcp" || source == "hub" {
            return Err(Error::invalid("invalid_external_operation"));
        }
        if method == "replay" {
            return Ok(operation(&self.db,id,device,source)?
                .and_then(|row| row.get("frame").cloned()).unwrap_or(Value::Null));
        }
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let result = match method {
            "reserve" => {
                let proposal = args["record"].as_object().ok_or(Error::invalid("invalid_external_operation"))?;
                let mut row = Value::Object(proposal.clone());
                if let Some(row) = operation(&tx,id,device,source)? {
                    return Ok(if row["hash"] == args["record"]["hash"] {
                        json!({"id":id,"replay":true,"frame":row["frame"]})
                    } else { json!({"conflict":true}) });
                }
                required(&row,"hash")?;
                required(&row,"name")?;
                if source == "pwa" && row["name"] == "send_message" {
                    let client = format!("pwa:{device}");
                    let key = hash(&json!(["remote-agent-mcp-operation-v2", client, device, "send_message",
                        required(&row,"pwa_id")?]));
                    // Live UI input carries a transport-specific intent. Fence the key in
                    // the shared journal and keep the original receipt on its own ID.
                    if let Some(saved) = super::binding(&tx, &key)? {
                        return Ok(json!({"id":required(&saved,"id")?,"conflict":true}));
                    }
                    let binding = json!({"id":id,"fingerprint":hash(&json!(["pwa-native-input",row["hash"]]))});
                    tx.execute("INSERT INTO request_keys VALUES (?1,?2)", params![key,binding.to_string()])?;
                    row["controller_client"] = json!(client);
                }
                row["id"] = json!(id);
                row["device"] = json!(device);
                row["source"] = json!(source);
                row["rust_managed"] = json!(true);
                row["state"] = json!("RECEIVED");
                row["at"] = json!(timestamp());
                row["dispatch_attempt_id"] = json!(Uuid::new_v4().to_string());
                tx.execute("INSERT INTO operations VALUES (?1,?2,?3,'RECEIVED',?4)",params![id,device,source,row.to_string()])?;
                json!({"id":id})
            }
            "fence" => {
                let mut row = operation(&tx,id,device,source)?.ok_or(Error::unknown())?;
                if row["state"] != "RECEIVED" { return Err(Error::unknown()); }
                let at = timestamp();
                row["state"] = json!("STARTED");
                row["boundary"] = args["proof"].clone();
                row["boundary"]["at"] = json!(at);
                if let Some(task) = args.get("task").filter(|value| !value.is_null()) {
                    let mut task = task.clone();
                    let task_id = required(&task,"task_id")?.to_owned();
                    if Uuid::parse_str(&task_id).is_err() || task["device"] != device || task["operation_id"] != id
                        || task["execution_source"] != source || task["state"] != "SUBMITTING"
                    {
                        return Err(Error::invalid("invalid_external_task_binding"));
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
                    let authority = crate::wire::Authority::read("submit_task", args)?;
                    if authority.device_id != device { return Err(Error::invalid("invalid_authority")); }
                    if let Some(owner)=authority.hub_event_owner { task["hub_event_owner"]=json!(owner); }
                    task["rust_dispatch"] = json!({"authority":authority.as_json()});
                    tx.execute("INSERT INTO tasks VALUES (?1,?2,?3,'SUBMITTING',0,?4)",
                        params![task_id,device,app,task.to_string()])?;
                    let identity = json!([task["app"],task["transport"].as_str().unwrap_or_default(),
                        task["project"],task["window_id"],task["thread_id"]]);
                    tx.execute("INSERT INTO sessions VALUES (?1,?2) ON CONFLICT(id) DO NOTHING",params![hash(&identity),
                        json!({"app":task["app"],"transport":task["transport"],"project":task["project"],
                            "window_id":task["window_id"],"thread_id":task["thread_id"]}).to_string()])?;
                }
                set_operation(&tx,&row,source)?;
                json!({"recorded":true})
            }
            "finish" => {
                let Some(mut row) = operation(&tx,id,device,source)? else { return Err(Error::unknown()); };
                if matches!(string(&row,"state"),Some("ACKNOWLEDGED"|"FAILED"|"CANCELLED"|"COMPLETED")) {
                    return Ok(Value::Null);
                }
                let receipt = &args["receipt"];
                if !receipt.is_null() && row["request_id"].is_string() && receipt["request_id"] != row["request_id"] {
                    return Err(Error::invalid("native_observation_identity_mismatch"));
                }
                let state = required(args,"state")?;
                let ack = state == "ACKNOWLEDGED";
                if !matches!(state,"ACKNOWLEDGED"|"CANCELLED"|"UNKNOWN"|"FAILED") {
                    return Err(Error::invalid("invalid_external_receipt"));
                }
                if ack && (row["boundary"].is_null() ||
                    string(receipt,"native_message_id").is_none() && string(receipt,"native_queue_id").is_none())
                {
                    return Err(Error::unknown());
                }
                let now = timestamp();
                row["state"] = json!(state);
                if ack { row["result"] = receipt.clone(); }
                if args["projection"].is_object() { row["frame"] = args["projection"].clone(); }
                row["completedAt"] = json!(now);
                set_operation(&tx,&row,source)?;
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
                            for field in ["native_message_id","native_turn_id","native_queue_id"] {
                                if !receipt[field].is_null() { task[field] = receipt[field].clone(); }
                            }
                            if string(receipt,"native_queue_id").is_some() {
                                task["native_queued"] = json!(receipt["native_queued"]==true);
                            }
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
