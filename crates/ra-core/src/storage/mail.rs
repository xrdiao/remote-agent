use super::{Ledger, binding, binding_id, parse, request_binding, row_operation, row_task};
use crate::wire::{Authority, hash, request_key, required, string, timestamp};
use crate::{Error, Result};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use uuid::Uuid;

#[path = "mail_groups.rs"]
mod groups;
pub(super) use groups::{belongs,coordinator};

pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS mail_inbox (
            seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL,
            message TEXT NOT NULL, read_at INTEGER, ack_at INTEGER, wake TEXT, wake_id TEXT, wake_turn TEXT, wake_after INTEGER NOT NULL DEFAULT 0
         ) STRICT;
         CREATE INDEX IF NOT EXISTS mail_unread ON mail_inbox(recipient,seq) WHERE read_at IS NULL;",
    )?;
    // Older ledgers can predate either wake column. The caller owns the migration transaction.
    for (column, sql) in [
        ("wake_turn", "ALTER TABLE mail_inbox ADD COLUMN wake_turn TEXT"),
        ("wake_after", "ALTER TABLE mail_inbox ADD COLUMN wake_after INTEGER NOT NULL DEFAULT 0"),
    ] {
        let present: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('mail_inbox') WHERE name=?1)",
            [column], |row| row.get(0),
        )?;
        if !present {
            db.execute_batch(sql)?;
        }
    }
    Ok(())
}

fn principal(device: &str, owner: &str) -> String {
    format!("principal:{}", hash(&json!([device, owner])))
}

fn owner_address(row: &Value) -> Result<String> {
    let authority = &row["rust_dispatch"]["authority"];
    let device = string(row, "device_id").or_else(|| string(row, "device"))
        .or_else(|| string(authority,"device_id")).ok_or(Error::invalid("mail_owner_missing"))?;
    let owner = string(row, "principal_id").or_else(|| string(row, "controller_client"))
        .or_else(|| string(authority,"principal_id")).ok_or(Error::invalid("mail_owner_missing"))?;
    Ok(principal(device, owner))
}

fn validate(kind: &str, body: &str) -> Result<()> {
    if !matches!(kind, "progress" | "result" | "question" | "escalation" | "heartbeat" | "note")
        || body.is_empty() || body.len() > 16384 || body.contains('\0')
    {
        return Err(Error::invalid("invalid_mail"));
    }
    Ok(())
}

fn insert(db: &Connection, id: &str, to: &str, from: &str, kind: &str, body: &str) -> Result<Value> {
    let message = json!({"message_id":id,"to":to,"from":from,"kind":kind,"body":body,
        "delivered_at":timestamp(),"wake_requested":matches!(kind,"result"|"question"|"escalation")});
    let wake = ((to.starts_with("task:") || to.starts_with("dispatch:")) && message["wake_requested"] == true).then_some("pending");
    db.execute("INSERT INTO mail_inbox(id,recipient,message,wake,wake_id) VALUES (?1,?2,?3,?4,?5)
        ON CONFLICT(id) DO NOTHING", params![id,to,message.to_string(),wake,Uuid::new_v4().to_string()])?;
    Ok(message)
}

pub(super) fn notify(db: &Connection, row: &Value, kind: &str, body: &str, key: &str) -> Result<()> {
    validate(kind, body)?;
    let to = match string(row,"notify_to") {
        Some(address) => address.to_owned(),
        None => owner_address(row)?,
    };
    let from = string(row,"task_id").map(|id| format!("task:{id}")).unwrap_or_else(|| "ra".into());
    let id = hash(&json!(["mail/internal",to,from,key]));
    insert(db,&id,&to,&from,kind,body)?;
    Ok(())
}

fn task_recipient(db: &Connection, auth: Authority<'_>, address: &str) -> Result<String> {
    match ordinary_recipient(db, auth, address) {
        Err(e) if e.code == "mailbox_not_found" => groups::exact(db, auth, address),
        result => result,
    }
}

fn ordinary_recipient(db: &Connection, auth: Authority<'_>, address: &str) -> Result<String> {
    let (namespace, id) = address.split_once(':').ok_or(Error::invalid("mailbox_not_found"))?;
    let task_id: String = match namespace {
        "task" => id.to_owned(),
        "session" | "dispatch" => {
            let sql = if namespace == "session" {
                "SELECT id FROM tasks WHERE device=?1 AND archived=0 AND json_extract(payload,'$.thread_id')=?2
                  ORDER BY rowid DESC"
            } else {
                "SELECT json_extract(payload,'$.task_id') FROM operations
                  WHERE device=?1 AND json_extract(payload,'$.dispatch_attempt_id')=?2"
            };
            let mut stmt = db.prepare_cached(sql)?;
            let rows = stmt.query_map(params![auth.device_id,id], |row| row.get::<_,String>(0))?;
            let mut found = None;
            for row in rows {
                let task = row?;
                if owned_task(db, auth, &task).is_ok() {
                    found = Some(task);
                    break;
                }
            }
            found.ok_or(Error::invalid("mailbox_not_found"))?
        }
        _ => return Err(Error::invalid("mailbox_not_found")),
    };
    owned_task(db, auth, &task_id)?;
    Ok(format!("task:{task_id}"))
}

fn owned_task(db: &Connection, auth: Authority<'_>, id: &str) -> Result<Value> {
    let (task, _) = row_task(db, auth, id).map_err(|err| {
        if err.code == "task_not_found" { Error::invalid("mailbox_not_found") } else { err }
    })?;
    let operation = row_operation(db,auth,required(&task,"operation_id")?).map_err(|err| {
        if err.code == "operation_not_found" { Error::invalid("mailbox_not_found") } else { err }
    })?;
    if operation["controller_client"] != auth.principal_id {
        return Err(Error::invalid("mailbox_not_found"));
    }
    Ok(task)
}

fn inbox(db: &Connection, auth: Authority<'_>, args: &Value) -> Result<String> {
    match string(args,"mailbox") {
        None => Ok(principal(auth.device_id,auth.principal_id)),
        Some(address) => task_recipient(db,auth,address),
    }
}

fn view(db: &Connection, recipient: &str, message_id: Option<&str>) -> Result<Option<Value>> {
    let raw = db.query_row(
        "SELECT message,read_at,ack_at,wake FROM mail_inbox
         WHERE recipient=?1 AND ((?2 IS NULL AND read_at IS NULL) OR id=?2)
         ORDER BY seq LIMIT 1",
        params![recipient,message_id], |r| Ok((r.get::<_,String>(0)?,r.get::<_,Option<u64>>(1)?,r.get::<_,Option<u64>>(2)?,r.get::<_,Option<String>>(3)?)),
    ).optional()?;
    raw.map(|(raw, read, ack, wake)| {
        let mut message = parse(raw)?;
        message["read_at"] = json!(read);
        message["ack_at"] = json!(ack);
        message["wake_state"] = json!(wake);
        Ok(message)
    }).transpose()
}

fn receipt(action: &str, key: &str, operation: &Value) -> Value {
    let mut outcome = crate::contract::mcp_operation_row(operation);
    outcome["operation_id"] = operation["id"].clone();
    outcome["operation"] = json!(action);
    outcome["next_call"] = json!({"name":"ra_read","arguments":{"action":"operation_status",
        "params":{"action":action,"client_request_id":key}}});
    outcome
}

fn next_wait(args: &Value, version: &str) -> Value {
    let mut params = json!({"if_version":version,"wait_ms":25000});
    if let Some(address) = string(args,"mailbox") { params["mailbox"] = json!(address); }
    json!({"name":"ra_read","arguments":{"action":"mail_wait","params":params}})
}

impl Ledger {
    pub fn mail(&mut self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        // External senders use the OAuth principal. Only a bound native
        // invocation can author a message as an individual dispatch.
        if auth.action == "mail_send" && args.get("mailbox").is_some() && args["native_dispatch"] != true {
            return Err(Error::invalid("invalid_args"));
        }
        if matches!(auth.action,"mail_wait"|"mail_peek") {
            let address = inbox(&self.db,auth,args)?;
            let message = view(&self.db,&address,None)?;
            let version = hash(&json!([address,message]));
            let unchanged = args["if_version"] == version.as_str();
            let mut outcome = json!({"version":version,"unchanged":unchanged,"next_call":next_wait(args,&version)});
            if !unchanged { outcome["message"] = json!(message); }
            return Ok(outcome);
        }
        if auth.action == "mail_status" {
            let action = required(args,"write_action")?;
            if !matches!(action,"mail_send"|"mail_read"|"mail_ack") {
                return Err(Error::invalid("invalid_receipt_reference"));
            }
            let key = request_key(args)?;
            let saved = binding(&self.db,&binding_id(auth,action,key))?.ok_or(Error::invalid("operation_not_found"))?;
            let operation = row_operation(&self.db,auth,required(&saved,"id")?)?;
            if operation["name"] != action {
                return Err(Error::invalid("operation_not_found"));
            }
            return Ok(receipt(action,key,&operation));
        }
        let key = request_key(args)?;
        let receipt_key = binding_id(auth,auth.action,key);
        let mut intent = args.clone();
        let fields = intent.as_object_mut().ok_or(Error::invalid("invalid_args"))?;
        fields.remove("authority");
        fields.remove("routed_intent");
        let digest = hash(&intent);
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(saved) = binding(&tx,&receipt_key)? {
            if saved["fingerprint"] != digest {
                return Err(Error::invalid("operation_id_conflict"));
            }
            let operation = row_operation(&tx,auth,required(&saved,"id")?)?;
            return Ok(receipt(auth.action,key,&operation));
        }
        let id = Uuid::new_v4().to_string();
        let address = inbox(&tx,auth,args)?;
        let result = match auth.action {
            "mail_send" => {
                let kind = required(args,"kind")?;
                let body = required(args,"body")?;
                validate(kind,body)?;
                super::health::activity(&tx, &address, kind)?;
                let to = match (string(args,"to"),string(args,"reply_to_message_id")) {
                    (Some(to),None) if to.starts_with("work:") || to.starts_with("node:") => to.to_owned(),
                    (Some(to),None) => task_recipient(&tx,auth,to)?,
                    (None,Some(reply_id)) => {
                        let original = view(&tx,&address,Some(reply_id))?.ok_or(Error::invalid("mail_not_found"))?;
                        let sender = required(&original,"from")?;
                        if sender == "ra" { return Err(Error::invalid("mailbox_not_found")); }
                        sender.to_owned()
                    }
                    (None,None) if args["native_dispatch"] == true => principal(auth.device_id,auth.principal_id),
                    _ => return Err(Error::invalid("invalid_args")),
                };
                if to.starts_with("work:") || to.starts_with("node:") {
                    groups::broadcast(&tx,auth,&id,&to,&address,kind,body)?
                } else {
                    insert(&tx,&id,&to,&address,kind,body)?
                }
            }
            "mail_read" if args["peek"] == true => json!(view(&tx,&address,None)?),
            "mail_read" | "mail_ack" => {
                let current = view(&tx,&address,string(args,"message_id"))?;
                match current {
                    None if auth.action == "mail_read" => Value::Null,
                    None => return Err(Error::invalid("mail_not_found")),
                    Some(message) => {
                        let message_id = required(&message,"message_id")?;
                        let at = timestamp();
                        tx.execute("UPDATE mail_inbox SET read_at=coalesce(read_at,?2),
                            ack_at=CASE WHEN ?3 THEN coalesce(ack_at,?2) ELSE ack_at END WHERE id=?1",
                            params![message_id,at,auth.action=="mail_ack"])?;
                        json!(view(&tx,&address,Some(message_id))?)
                    }
                }
            }
            _ => return Err(Error::invalid("unsupported_method")),
        };
        let at = timestamp();
        let mut operation = json!({"id":id,"name":auth.action,"state":"COMPLETED","result":result,
            "at":at,"completedAt":at,"device":auth.device_id,"controller_client":auth.principal_id,"hash":digest});
        if let Some(owner) = auth.operation_owner() {
            operation["operation_owner"] = json!(owner);
        }
        if let Some(scope) = auth.workspace_scope {
            operation["mail_scope"] = json!(scope);
        }
        tx.execute("INSERT INTO operations VALUES (?1,?2,'mcp','COMPLETED',?3)",
            params![id,auth.device_id,operation.to_string()])?;
        tx.execute("INSERT INTO request_keys VALUES (?1,?2)",
            params![receipt_key,request_binding(&id,&digest,args).to_string()])?;
        let outcome = receipt(auth.action,key,&operation);
        tx.commit()?;
        Ok(outcome)
    }
}

impl Ledger {
    fn native_mail_task(&self, args: &Value) -> Result<Value> {
        let thread = required(args,"thread_id")?;
        let request = string(args,"native_request_id");
        let turn = required(args,"native_turn_id")?;
        let task = self.db.query_row(
            "SELECT payload FROM tasks WHERE archived=0 AND json_extract(payload,'$.thread_id')=?1
             AND (id=?2 OR json_extract(payload,'$.native_turn_id')=?3
               OR id IN (SELECT substr(recipient,6) FROM mail_inbox
                 WHERE (wake_id=?2 OR wake_turn=?3) AND wake IN ('unknown','submitted')))
             ORDER BY rowid DESC LIMIT 1",
            params![thread,request,turn], |r| r.get::<_,String>(0)).optional()?.map(parse).transpose()?
            .ok_or(Error::invalid("mailbox_not_found"))?;
        if task["state"] == "CANCELLED" || task["state"] == "UNKNOWN" {
            return Err(Error::invalid("mailbox_not_found"));
        }
        Ok(task)
    }

    pub fn native_mail_authority(&self, args: &Value) -> Result<Value> {
        let task = self.native_mail_task(args)?;
        self.native_mail_owner(&task)
    }

    pub(super) fn native_mail_owner(&self, task: &Value) -> Result<Value> {
        let raw: String = self.db.query_row("SELECT payload FROM operations WHERE id=?1",
            [required(task,"operation_id")?], |r| r.get(0))?;
        let operation = parse(raw)?;
        let authority = operation.get("mail_authority").or_else(|| task.pointer("/rust_dispatch/authority"))
            .ok_or(Error::invalid("mail_owner_missing"))?;
        Ok(authority.clone())
    }

    pub fn native_mail(&mut self, args: &Value) -> Result<Value> {
        let task = self.native_mail_task(args)?;
        self.bound_native_mail(&task, args)
    }

    pub(super) fn bound_native_mail(&mut self, task: &Value, args: &Value) -> Result<Value> {
        let task_id = required(task,"task_id")?;
        let authority = self.native_mail_owner(task)?;
        let dispatch: String = self.db.query_row(
            "SELECT json_extract(payload,'$.dispatch_attempt_id') FROM operations WHERE id=?1",
            [required(task,"operation_id")?], |r| r.get(0))?;
        let action = required(args,"action")?;
        let mut input = args["input"].clone();
        let object = input.as_object_mut().ok_or(Error::invalid("invalid_args"))?;
        object.remove("authority");
        object.insert("mailbox".into(),json!(format!("task:{task_id}")));
        if matches!(action,"gate_create"|"gate_status") {
            for field in ["gate_id","work_id","human_device","answer"] { object.remove(field); }
            object.insert("task_id".into(),json!(task_id));
        } else if action == "worker_result" {
            if object.get("task_id").is_some_and(|id| id != task_id)
                || object.get("dispatch_id").is_some_and(|id| id != &dispatch)
            {
                return Err(Error::invalid("dispatch_not_found"));
            }
            object.insert("task_id".into(),json!(task_id));
            object.insert("dispatch_id".into(),json!(dispatch));
        } else if !matches!(action,"mail_peek"|"mail_read"|"mail_ack"|"mail_send"|"mail_status") {
            return Err(Error::invalid("unsupported_method"));
        }
        if action == "mail_send" && object.contains_key("to") {
            return Err(Error::invalid("invalid_args"));
        }
        if action != "worker_result" {
            if let Some(key) = string(&input,"client_request_id") {
                input["client_request_id"] = json!(format!("native-mail:{}",hash(&json!([task_id,key]))));
            }
        }
        input["native_dispatch"] = json!(true);
        input["authority"] = authority.clone();
        input["authority"]["action"] = json!(action);
        let auth = Authority::read(action,&input)?;
        if action == "worker_result" {
            self.worker_result_action(auth,&input)
        } else if matches!(action,"gate_create"|"gate_status") {
            self.gate(auth,&input)
        } else {
            self.mail(auth,&input)
        }
    }

    pub fn claim_mail_wake(&mut self) -> Result<Option<Value>> {
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row = tx.query_row(
            "SELECT m.id,m.wake_id,t.payload,o.payload FROM mail_inbox m
                JOIN tasks t ON m.recipient='task:' || t.id
                JOIN operations o ON o.id=json_extract(t.payload,'$.operation_id')
             WHERE m.wake='pending' AND m.read_at IS NULL AND t.archived=0 AND m.wake_after<=?1
                AND t.state IN ('ACKNOWLEDGED','RUNNING','WAITING','COMPLETED','FAILED')
                AND json_extract(t.payload,'$.thread_id') <> ''
             ORDER BY m.seq LIMIT 1", [timestamp()],
             |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?)),
        ).optional()?;
        let Some((id,wake_id,task,operation)) = row else {
            let group = groups::claim(&tx)?;
            tx.commit()?;
            return Ok(group);
        };
        let task = parse(task)?;
        let operation = parse(operation)?;
        // Commit the ambiguous state before invoking the native transport.
        // An interrupted native send must never cause an automatic repeat.
        tx.execute("UPDATE mail_inbox SET wake='unknown' WHERE id=?1",[&id])?;
        tx.commit()?;
        Ok(Some(json!({"message_id":id,"wake_id":wake_id,"task_id":task["task_id"],"task":task,
            "operation_id":operation["id"],"attempt_id":operation["dispatch_attempt_id"],
            "authority":operation.get("mail_authority").unwrap_or(&task["rust_dispatch"]["authority"])})))
    }

    pub fn finish_mail_wake(&self, id: &str, outcome: &str, turn: Option<&str>) -> Result<()> {
        let retry_after = if outcome == "pending" { timestamp() + 1000 } else { 0 };
        self.db.execute("UPDATE mail_inbox SET wake=?2,wake_turn=?3,wake_after=?4 WHERE id=?1 AND wake='unknown'",
            params![id,outcome,turn,retry_after])?;
        Ok(())
    }
}

#[cfg(test)]
#[path = "mail_tests.rs"]
mod tests;
