use crate::contract::{mcp_operation_row, mcp_task_row, operation_view, task_state, task_view, valid_scope};
use crate::error::{Error, Result};
use crate::wire::{Authority, hash, request_key, required, string, timestamp};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use std::{path::Path, time::Duration};
use uuid::Uuid;

const APP_ID: u32 = 0x52414332;

pub struct Ledger {
    db: Connection,
    sqlite_settings: Value,
}

fn parse(value: String) -> Result<Value> {
    serde_json::from_str(&value).map_err(|_| Error::invalid("invalid_ledger_record"))
}

fn storage_issue(db: &Connection, kind: &str, id: &str) -> Result<()> {
    let known: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM import_issues WHERE kind = ?1 AND id = ?2)", params![kind, id], |r| r.get(0))?;
    if known {
        return Err(if kind == "task" { Error::invalid("invalid_task_record") } else { Error::unknown() });
    }
    Ok(())
}

fn row_task(db: &Connection, authority: Authority<'_>, id: &str) -> Result<(Value, bool)> {
    storage_issue(db, "task", id)?;
    let raw = db.query_row("SELECT payload, archived FROM tasks WHERE id = ?1 AND device = ?2",
        params![id, authority.device_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?))).optional()?;
    let (payload, archived) = raw.ok_or(Error::invalid("task_not_found"))?;
    let row = parse(payload)?;
    if !valid_scope(&row, authority) {
        return Err(Error::invalid("task_not_found"));
    }
    // A shared local Relay device is not the owner of every Hub principal's
    // task. New rows bind the Hub subject; pre-v3 rows must prove the original
    // controller through their authoritative operation.
    if let Some(owner) = authority.hub_event_owner {
        let owned = match string(&row,"hub_event_owner") {
            Some(saved) => saved == owner,
            None => string(&row,"operation_id").is_some_and(|op| row_operation(db,authority,op).is_ok_and(|operation| string(&operation,"controller_client")==Some(authority.principal_id))),
        };
        if !owned { return Err(Error::invalid("task_not_found")); }
    }
    Ok((row, archived))
}

fn row_operation(db: &Connection, authority: Authority<'_>, id: &str) -> Result<Value> {
    storage_issue(db, "operation", id)?;
    let raw = db.query_row("SELECT payload FROM operations WHERE id = ?1 AND device = ?2",
        params![id, authority.device_id], |r| r.get::<_, String>(0)).optional()?;
    let row = parse(raw.ok_or(Error::invalid("operation_not_found"))?)?;
    if string(&row, "mail_scope").is_some_and(|scope| authority.workspace_scope != Some(scope)) {
        return Err(Error::invalid("operation_not_found"));
    }
    if let Some(scope) = string(&row, "lease_scope") {
        if authority.workspace_scope != Some(scope) { return Err(Error::invalid("operation_not_found")); }
    }
    if string(&row, "controller_client").is_some_and(|owner| owner != authority.principal_id)
        || string(&row, "operation_owner") != authority.operation_owner()
    {
        return Err(Error::invalid("operation_not_found"));
    }
    Ok(row)
}

fn binding_id(auth: Authority<'_>, action: &str, key: &str) -> String {
    hash(&json!(["remote-agent-mcp-operation-v2", auth.principal_id, auth.device_id, action, key]))
}

fn binding(db: &Connection, id: &str) -> Result<Option<Value>> {
    storage_issue(db, "binding", id)?;
    db.query_row("SELECT payload FROM request_keys WHERE id = ?1", [id], |r| r.get::<_, String>(0)).optional()?
        .map(parse).transpose()
}

fn request_binding(id: &str, digest: &str, args: &Value) -> Value {
    let mut row = json!({"id":id,"fingerprint":digest});
    if let Some(intent) = string(args,"routed_intent") { row["routed_intent"] = json!(intent); }
    row
}

fn task_result(db: &Connection, auth: Authority<'_>, row: &Value) -> Result<Option<Value>> {
    if let Some(id) = string(row, "task_id") {
        return match row_task(db, auth, id) {
            Ok((task, archived)) => Ok(Some(task_view(&task, archived, auth)?)),
            Err(error) if error.code == "task_not_found" && auth.workspace_scope.is_none() => Ok(None),
            Err(error) => Err(error),
        };
    }
    Ok(None)
}

// Share the existing SQLite inode as the writer admission boundary. This
// leaves WAL readers and SQLite's transaction byte ranges independent.
pub fn acquire_writer(file: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let handle = match std::fs::symlink_metadata(file) {
        Ok(metadata) if metadata.file_type().is_file() => options.open(file)?,
        Ok(_) => return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid_core_database_file")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            match options.clone().create_new(true).open(file) {
                Ok(created) => created,
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    if !std::fs::symlink_metadata(file)?.file_type().is_file() {
                        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid_core_database_file"));
                    }
                    options.open(file)?
                }
                Err(error) => return Err(error),
            }
        }
        Err(error) => return Err(error),
    };
    lock_writer(&handle)?;
    Ok(handle)
}

#[cfg(unix)]
fn lock_writer(handle: &std::fs::File) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;
    // SAFETY: the live File owns the descriptor, and flock retains no pointer.
    let rc = unsafe { libc::flock(handle.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if rc == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

#[cfg(windows)]
fn lock_writer(handle: &std::fs::File) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::ERROR_LOCK_VIOLATION;
    use windows_sys::Win32::Storage::FileSystem::{LockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY};
    use windows_sys::Win32::System::IO::OVERLAPPED;
    let mut range = OVERLAPPED::default();
    // This byte lies beyond SQLite's maximum database size.
    range.Anonymous.Anonymous.OffsetHigh = 0x4000_0000;
    // SAFETY: the handle remains valid. FAIL_IMMEDIATELY on a synchronous
    // file handle means this call cannot retain the stack-backed range.
    let rc = unsafe {
        LockFileEx(handle.as_raw_handle(), LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &mut range)
    };
    if rc != 0 { return Ok(()); }
    let error = std::io::Error::last_os_error();
    if error.raw_os_error() == Some(ERROR_LOCK_VIOLATION as i32) {
        return Err(std::io::Error::from(std::io::ErrorKind::WouldBlock));
    }
    Err(error)
}

impl Ledger {
    pub fn open(file: &Path) -> Result<Self> {
        if !std::fs::symlink_metadata(file).is_ok_and(|metadata| metadata.file_type().is_file()) {
            return Err(Error::invalid("invalid_core_database_file"));
        }
        let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        db.busy_timeout(Duration::from_secs(1))?;
        db.execute_batch("PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;")?;
        let app = db.query_row("PRAGMA application_id", [], |row| row.get::<_, u32>(0))?;
        let version = db.query_row("PRAGMA user_version", [], |row| row.get::<_, u32>(0))?;
        if (app, version) == (0, 0) {
            let tx = db.transaction_with_behavior(TransactionBehavior::Exclusive)?;
            let has_tables = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%')", [],
                |row| row.get::<_, bool>(0),
            )?;
            if has_tables {
                return Err(Error::invalid("invalid_core_database_identity"));
            }
            tx.pragma_update(None, "application_id", APP_ID)?;
            tx.pragma_update(None, "user_version", 1)?;
            tx.execute_batch(include_str!("../../../server/core/schema.sql"))?;
            tx.execute_batch(include_str!("../../../server/core/workspace-schema.sql"))?;
            tx.commit()?;
        } else if (app, version) != (APP_ID, 1) {
            return Err(Error::invalid("invalid_core_database_identity"));
        }
        let journal_mode: String = db.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
        if journal_mode != "wal" {
            return Err(Error::invalid("core_database_requires_wal"));
        }
        let sqlite_settings = json!({
            "journal_mode": journal_mode,
            "synchronous": db.query_row("PRAGMA synchronous", [], |row| row.get::<_, u32>(0))?,
            "busy_timeout": db.query_row("PRAGMA busy_timeout", [], |row| row.get::<_, u32>(0))?,
        });
        {
            let tx = db.transaction_with_behavior(TransactionBehavior::Exclusive)?;
            tx.execute_batch(
                "CREATE INDEX IF NOT EXISTS operations_by_source ON operations(source);
                 CREATE INDEX IF NOT EXISTS tasks_recent_inference
                     ON tasks(device, json_extract(payload,'$.hub_event_owner'), json_extract(payload,'$.inference.at') DESC)
                     WHERE archived=0 AND json_extract(payload,'$.inference.at') IS NOT NULL;
                 CREATE INDEX IF NOT EXISTS tasks_dispatch_active ON tasks(app, device) WHERE archived=0
                     AND state IN ('SUBMITTING','ACKNOWLEDGED','RUNNING','WAITING');"
            )?;
            task_index::initialize(&tx)?;
            health::initialize(&tx)?;
            document_store::initialize(&tx)?;
            delivery::initialize(&tx)?;
            gates::initialize(&tx)?;
            isolation::initialize(&tx)?;
            worker_results::initialize(&tx)?;
            mail::initialize(&tx)?;
            tx.commit()?;
        }
        Ok(Self { db, sqlite_settings })
    }

    pub fn open_reader(file: &Path) -> Result<Self> {
        let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        db.busy_timeout(Duration::from_secs(1))?;
        db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;")?;
        Ok(Self { db, sqlite_settings: Value::Null })
    }

    pub fn settings(&self) -> &Value {
        &self.sqlite_settings
    }

    pub fn get_task(&self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let (mut row, archived) = row_task(&self.db, auth, required(args, "task_id")?)?;
        if gates::pending(&self.db,"task",required(args,"task_id")?)? {
            row["gate_pending"] = json!(true);
        }
        worker_results::describe_dispatch(&self.db, auth, &mut row)?;
        if args["mcp_v3"] == true {
            if let Some(health) = health::status(&self.db, &format!("task:{}",required(args,"task_id")?))? {
                row["worker_health"] = health;
            }
            return Ok(json!({"task":mcp_task_row(&row,archived)}));
        }
        Ok(json!({"task": task_view(&row, archived, auth)?}))
    }

    // Keep recent observations on their original task. Never export a task,
    // message or provider response to the node directory.
    pub fn recent_inference(&self, auth: Authority<'_>, app: Option<&str>) -> Result<Value> {
        let now = timestamp();
        let mut query = self.db.prepare_cached(
            // Collapse repeats before transport, never before scope checks. The
            // host still has to filter individual projects against its workspace.
            "WITH recent AS (
                SELECT app, id, json_extract(payload,'$.inference') AS sample,
                       coalesce(json_extract(payload,'$.isolated_workspace.source'),json_extract(payload,'$.project')) AS project,
                       json_extract(payload,'$.inference.at') AS observed
                FROM tasks WHERE archived=0 AND device=?1 AND json_extract(payload,'$.hub_event_owner') IS ?2
                  AND json_extract(payload,'$.inference.at') IS NOT NULL
                  AND json_extract(payload,'$.inference.at') BETWEEN ?3 AND ?4
                  AND (?5 IS NULL OR app=?5)
                  AND (?6 IS NULL OR coalesce(json_extract(payload,'$.project_scope'),json_extract(payload,'$.project'))=?6)
             ), ranked AS (
                SELECT app, sample, project, observed, id, row_number() OVER (
                    PARTITION BY app, project, coalesce(json_extract(sample,'$.model'),json_extract(sample,'$.requested_model')),
                        (json_extract(sample,'$.model') IS NULL AND json_extract(sample,'$.state')='succeeded')
                    ORDER BY observed DESC, json_extract(sample,'$.state')='temporarily_unavailable' DESC, id DESC
                ) AS position FROM recent
             )
             SELECT app, sample, project FROM ranked WHERE position=1
             ORDER BY observed DESC, json_extract(sample,'$.state')='temporarily_unavailable' DESC, id DESC")?;
        let mut rows = query.query(params![auth.device_id, auth.hub_event_owner, now.saturating_sub(1_800_000),
            now, app, auth.workspace_scope])?;
        let mut samples = Vec::new();
        while let Some(row) = rows.next()? {
            let sample = parse(row.get(1)?)?;
            samples.push(json!({"app":row.get::<_,String>(0)?, "project":row.get::<_,String>(2)?, "sample":sample}));
        }
        Ok(Value::Array(samples))
    }

    pub fn list_tasks(&mut self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let app = string(args, "app");
        let scope = string(args, "project_path");
        let exact = string(args, "project_match") == Some("directory");
        let requested = string(args, "legacy_state");
        let canonical = string(args, "state");
        let attention = string(args, "order") == Some("attention");
        let limit = args["limit"].as_u64().unwrap_or(10).clamp(1, 100) as usize;
        let read = self.db.unchecked_transaction()?;
        let mut tasks = task_index::list(&read, auth, args)?;
        let rank = |phase: &str| {
            if !attention { return u8::from(phase == "finished"); }
            match phase { "waiting" => 0, "executing" => 1, "unknown" => 3, "finished" => 4, _ => 2 }
        };
        tasks.sort_by(|a, b| rank(&a.phase).cmp(&rank(&b.phase)).then_with(|| {
            if a.phase == "finished" { b.created.cmp(&a.created) } else { a.created.cmp(&b.created) }
        }).then_with(|| a.id.cmp(&b.id)));
        let count = tasks.len();
        let ids: Vec<&str> = tasks.iter().map(|row| row.id.as_str()).collect();
        let cursor_id = hash(&json!([auth.device_id, app, scope, exact, requested, canonical, limit, ids, attention]));
        let mut offset = 0;
        if let Some(cursor) = string(args, "cursor") {
            let (first, digest) = cursor.split_once('.').ok_or(Error::invalid("invalid_cursor"))?;
            if digest != cursor_id { return Err(Error::invalid("task_cursor_stale")); }
            offset = first.parse().map_err(|_| Error::invalid("invalid_cursor"))?;
            if offset == 0 || offset >= count { return Err(Error::invalid("invalid_cursor")); }
        }
        let end = (offset + limit).min(count);
        let mut counts = json!({"executing":0,"waiting":0,"native_queued":0,"awaiting_dispatch":0,"awaiting_start":0,"dispatching":0,"unknown":0,"finished":0});
        for row in &tasks {
            let phase = row.phase.as_str();
            counts[phase] = json!(counts[phase].as_u64().unwrap_or_default() + 1);
        }
        let rows = tasks[offset..end].iter().map(|row| {
            let (mut payload, archived) = row_task(&read, auth, &row.id)?;
            if let Some(fields) = payload.as_object_mut() {
                for field in ["output", "progress", "outbound_events", "desktop_callback"] {
                    fields.remove(field);
                }
            }
            if args["mcp_v3"] == true { Ok(mcp_task_row(&payload,archived)) }
            else { task_view(&payload,archived,auth) }
        }).collect::<Result<Vec<_>>>()?;
        read.commit()?;
        Ok(json!({
            "tasks": rows, "next_cursor": (end < count).then(|| format!("{end}.{cursor_id}")), "matched": count,
            "active": counts["executing"].as_u64().unwrap_or_default() + counts["waiting"].as_u64().unwrap_or_default(),
            "counts": counts, "complete": true, "invalid_record_count": 0, "observed_at": timestamp(),
            "state_source": "task_ledger", "fresh": false
        }))
    }

    pub fn reject_public_write(&mut self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let action = required(args, "action")?;
        if !matches!(action, "submit_task" | "approve_task" | "cancel_task" | "retry_task") {
            return Err(Error::invalid("invalid_args"));
        }
        let fingerprint = required(args, "fingerprint")?;
        let error = required(args, "error")?;
        if fingerprint.len() != 64 || !fingerprint.bytes().all(|c| c.is_ascii_hexdigit())
            || error.len() > 100 || !error.bytes().all(|c| c.is_ascii_lowercase() || c == b'_')
        {
            return Err(Error::invalid("invalid_args"));
        }
        let client = request_key(args)?;
        let key = binding_id(auth, action, client);
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(saved) = binding(&tx, &key)? {
            let id = required(&saved, "id")?;
            let row = row_operation(&tx, auth, id)?;
            if let Some(task) = string(&row, "task_id") { row_task(&tx, auth, task)?; }
            return Ok(json!({"id": id, "conflict": saved["fingerprint"] != fingerprint, "retry_subject":row["retry_subject"]}));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let now = timestamp();
        let mut row = json!({
            "id": id, "name": action, "device": auth.device_id, "controller_client": auth.principal_id,
            "state": "FAILED", "error": error, "at": now, "completedAt": now, "hash": fingerprint,
        });
        if let Some(owner) = auth.operation_owner() { row["operation_owner"] = json!(owner); }
        if let Some(hint) = string(args, "hint") { row["hint"] = json!(hint); }
        // The rejected attempt created no task. Bind recovery to the original authorized row
        // without publishing its id as a new submission.
        if action == "retry_task" && error == "task_retry_not_safe" {
            let id = required(args, "task_id")?;
            let (task, _) = row_task(&tx, auth, id)?;
            row["retry_subject"] = json!({"task_id":id, "state":task["state"],
                "missing_report":worker_results::missing_report_after_completion(&task)});
        }
        tx.execute("INSERT INTO request_keys VALUES (?1,?2)", params![key,request_binding(&id,fingerprint,args).to_string()])?;
        tx.execute("INSERT INTO operations VALUES (?1,?2,'mcp','FAILED',?3)", params![id,auth.device_id,row.to_string()])?;
        tx.commit()?;
        Ok(json!({"id": id, "conflict": false, "retry_subject":row["retry_subject"]}))
    }

    pub fn receipt_binding(&self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let action = required(args,"action")?;
        let key = request_key(args)?;
        let row = binding(&self.db,&binding_id(auth,action,key))?.ok_or(Error::invalid("operation_not_found"))?;
        let operation = row_operation(&self.db,auth,required(&row,"id")?)?;
        if operation["name"] != action { return Err(Error::invalid("operation_not_found")); }
        if let Some(task_id) = string(&operation,"task_id") { row_task(&self.db,auth,task_id)?; }
        Ok(json!({"id":operation["id"],"task_id":operation["task_id"],"routed_intent":row["routed_intent"]}))
    }

    fn operation_status_row(&self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let request = string(args, "client_request_id");
        Ok(match (string(args, "operation_id"), request) {
            (Some(id), None) => row_operation(&self.db, auth, id)?,
            (None, Some(request)) => {
                request_key(args)?;
                let action = match required(args, "action")? {
                    "reconcile" => "reconcile_task",
                    other => other
                };
                let saved = binding(&self.db, &binding_id(auth, action, request))?.ok_or(Error::invalid("operation_not_found"))?;
                let row = row_operation(&self.db, auth, required(&saved, "id")?)?;
                if string(&row, "name") != Some(action) {
                    return Err(Error::invalid("operation_not_found"));
                }
                row
            }
            _ => return Err(Error::invalid("invalid_receipt_reference")),
        })
    }

    pub fn operation_status(&self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let request = string(args, "client_request_id");
        let mut row = self.operation_status_row(auth, args)?;
        // A lost stop reply cannot prove the command was acknowledged. The exact
        // bound task can still prove cancellation. Preserve the transport receipt.
        if row["name"] == "cancel_task" && row["state"] == "UNKNOWN" && row["error"] == "stop_unknown" {
            if let Some(id) = string(&row, "task_id") {
                if let Ok((task, _)) = row_task(&self.db, auth, id) {
                    if task["state"] == "CANCELLED" && task["worker_native_state"] == "CANCELLED"
                        && row["id"].is_string() && task["cancel_operation_id"] == row["id"]
                        && task["task_id"] == row["task_id"] {
                        row["original_receipt"] = json!({"state":"UNKNOWN","error":"stop_unknown"});
                        row["state"] = json!("CANCELLED");
                        row["result"] = mcp_task_row(&task, false);
                        row.as_object_mut().unwrap().remove("error");
                    }
                }
            }
        }
        if args["mcp_v3"] == true {
            let mut output = json!({"operation":mcp_operation_row(&row)});
            if let Some(id) = string(&row,"task_id") {
                match row_task(&self.db,auth,id) {
                    Ok((task, archived)) => output["current_task"] = mcp_task_row(&task,archived),
                    Err(error) if error.code == "task_not_found" && auth.workspace_scope.is_none() => (),
                    Err(error) => return Err(error),
                }
            }
            return Ok(output);
        }
        let mut output = json!({"operation": operation_view(&row, auth, request)?});
        if let Some(task) = task_result(&self.db, auth, &row)? { output["current_task"] = task; }
        Ok(output)
    }
}

impl Ledger {
    pub fn cancel_queued(&mut self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let id = required(args, "task_id")?;
        let client = request_key(args)?;
        let digest = hash(&json!([{"task_id": id}]));
        let key = binding_id(auth, "cancel_task", client);
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(saved) = binding(&tx, &key)? {
            if string(&saved, "fingerprint") != Some(&digest) {
                return Err(Error::invalid("operation_id_conflict"));
            }
            let operation = row_operation(&tx, auth, required(&saved, "id")?)?;
            let (task, archived) = row_task(&tx, auth, id)?;
            return Ok(json!({"operation": operation_view(&operation, auth, Some(client))?, "task": task_view(&task, archived, auth)?}));
        }
        let (mut task, archived) = row_task(&tx, auth, id)?;
        if archived || string(&task, "state") == Some("UNKNOWN") {
            return Err(Error::unknown());
        }
        if string(&task, "state") != Some("QUEUED") {
            return Err(Error::unavailable());
        }
        let op_id = Uuid::new_v4().to_string();
        let at = timestamp();
        task["state"] = json!("CANCELLED");
        if task["worker_result_required"] == true {
            task["cancel_operation_id"] = json!(op_id);
            task["worker_task_status"] = json!("cancelled");
        }
        task["updated"] = json!(at);
        if task["rust_dispatch"].is_object() {
            let submit_id = required(&task,"operation_id")?;
            let affected = tx.execute(
                "UPDATE operations SET state='CANCELLED',payload=json_set(payload,
                     '$.state','CANCELLED','$.completedAt',?2)
                 WHERE id=?1 AND state='QUEUED' AND json_extract(payload,'$.task_id')=?3
                   AND json_extract(payload,'$.rust_managed')=1", params![submit_id,at,id]
            )?;
            if affected != 1 { return Err(Error::unknown()); }
            if let Some(row) = task.as_object_mut() { row.remove("rust_dispatch"); }
        }
        let mut operation = json!({
            "id": op_id, "name":"cancel_task", "device":auth.device_id, "controller_client":auth.principal_id,
            "state":"CANCELLED", "at":at, "completedAt":at, "task_id":id,
            "hash": hash(&json!([auth.device_id,"cancel_task",{"task_id":id,"operation_id":op_id}])),
            "result":{"task_id":id,"state":"CANCELLED","app":task["app"],"project":task["project"]}
        });
        if let Some(owner) = auth.operation_owner() { operation["operation_owner"] = json!(owner); }
        let saved = request_binding(&op_id,&digest,args);
        tx.execute("INSERT INTO request_keys VALUES (?1, ?2)", params![key,saved.to_string()])?;
        tx.execute("INSERT INTO operations VALUES (?1,?2,'mcp','CANCELLED',?3)", params![op_id, auth.device_id, operation.to_string()])?;
        tx.execute("UPDATE tasks SET state = 'CANCELLED', payload = ?1 WHERE id = ?2 AND device = ?3 AND archived = 0 AND state = 'QUEUED'",
            params![task.to_string(), id, auth.device_id])?;
        tx.commit()?;
        Ok(json!({"operation": operation_view(&operation, auth, Some(client))?, "task": task_view(&task, false, auth)?}))
    }

    pub fn events(&self, generation: &str, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let app = string(args, "app");
        let project = string(args, "project_path");
        let task = string(args, "task_id");
        let limit = args["limit"].as_u64().unwrap_or(20).clamp(1, 100) as usize;
        let high: i64 = self.db.query_row("SELECT coalesce(max(rowid),0) FROM outbox", [], |row| row.get(0))?;
        let mut until = high;
        let mut start = 0_i64;
        let mut reset = false;
        let identity = hash(&json!([auth.as_json(), app, project, task]));
        if let Some(cursor) = string(args, "cursor") {
            match cursor.split_once(':') {
                Some((boot, position)) if boot == generation && position.bytes().all(|c| c.is_ascii_digit()) => {
                    if let Ok(position) = position.parse::<i64>() {
                        start = position;
                    } else {
                        reset = true;
                    }
                }
                _ => reset = true,
            }
        }
        if let Some(token) = string(args, "snapshot_token") {
            let fields: Vec<&str> = token.split(':').collect();
            if fields.len() != 4 || fields[0] != generation || fields[1] != identity {
                return Err(Error::invalid("invalid_snapshot_token"));
            }
            until = fields[2].parse().map_err(|_| Error::invalid("invalid_snapshot_token"))?;
            start = fields[3].parse().map_err(|_| Error::invalid("invalid_snapshot_token"))?;
            if start < 0 || start > until || until > high {
                return Err(Error::invalid("invalid_snapshot_token"));
            }
            reset = true;
        }
        let mut stmt = self.db.prepare_cached(
            "SELECT o.rowid, o.id, o.payload, t.payload FROM outbox o JOIN tasks t ON t.id = o.task_id \
             WHERE t.device = ?1 AND o.hub_only = 0 AND o.rowid > ?2 AND o.rowid <= ?3 AND (?4 IS NULL OR t.app = ?4) \
             AND (?5 IS NULL OR t.id = ?5) ORDER BY o.rowid"
        )?;
        let mut rows = stmt.query(params![auth.device_id, start, until, app, task])?;
        let mut events = Vec::new();
        let mut end = until;
        let mut more = false;
        while let Some(row) = rows.next()? {
            let record = parse(row.get(3)?)?;
            if !valid_scope(&record, auth) || project.is_some_and(|s| string(&record, "project") != Some(s)) {
                continue;
            }
            if events.len() == limit {
                more = true;
                break;
            }
            end = row.get(0)?;
            let event_id: String = row.get(1)?;
            let event = parse(row.get(2)?)?;
            events.push(json!({
                "schema_version":1, "event_id":event_id, "cursor":format!("{generation}:{end}"),
                "at":event["at"], "name":event["name"], "source":string(&event,"source").unwrap_or("kernel"),
                "computer_id":auth.computer_id, "task_id":record["task_id"], "payload": event
            }));
        }
        if reset {
            let mut reply = json!({"cursor_reset":true, "cursor":format!("{generation}:{until}"), "has_more":more, "snapshot":events});
            if more {
                reply["next_snapshot_token"] = json!(format!("{generation}:{identity}:{until}:{end}"));
            }
            Ok(reply)
        } else {
            if !more { end = high; }
            Ok(json!({"cursor_reset":false, "cursor":format!("{generation}:{end}"), "has_more":more, "events":events}))
        }
    }
}

pub enum DriverWork {
    Execute,
    Observe,
    Report,
    Duplicate,
}

impl Ledger {
    pub fn driver_work(&mut self, auth: Authority<'_>, method: &str, args: &Value) -> Result<DriverWork> {
        let id = required(args, "operation_id")?;
        let attempt = required(args, "attempt_id")?;
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row = row_operation(&tx, auth, id)?;
        if string(&row, "dispatch_attempt_id") != Some(attempt)
            || string(args, "task_id") != string(&row, "task_id")
            || row.get("native_ref").is_some_and(|reference| args.get("native_ref") != Some(reference))
        {
            return Err(Error::invalid("native_observation_identity_mismatch"));
        }
        let disposition = match method {
            "driver_execute" => {
                let key = format!("driver_dispatch:{id}:{attempt}");
                let started: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM core_metadata WHERE key = ?1)", [&key], |r| r.get(0))?;
                if started {
                    DriverWork::Observe
                } else {
                    if !matches!(string(&row,"state"), Some("RECEIVED" | "QUEUED")) {
                        return Err(Error::unknown());
                    }
                    tx.execute("INSERT INTO core_metadata VALUES (?1,'started')", [&key])?;
                    DriverWork::Execute
                }
            }
            "driver_observe" => DriverWork::Observe,
            "driver_report" => {
                let observation = required(args, "observation_id")?;
                let key = format!("driver_observation:{id}:{observation}");
                if tx.execute("INSERT INTO core_metadata VALUES (?1, ?2) ON CONFLICT(key) DO NOTHING", params![key,args.to_string()])? == 1 {
                    DriverWork::Report
                } else {
                    DriverWork::Duplicate
                }
            }
            _ => return Err(Error::invalid("method_not_found")),
        };
        tx.commit()?;
        Ok(disposition)
    }
}

impl Ledger {
    pub fn retry_unconfirmed(&mut self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let id = required(args, "task_id")?;
        let key = request_key(args)?;
        let digest = hash(&json!([{"task_id":id}]));
        let bind_id = binding_id(auth, "retry_task", key);
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (task, _) = row_task(&tx, auth, id)?;
        if let Some(saved) = binding(&tx, &bind_id)? {
            if string(&saved, "fingerprint") != Some(&digest) { return Err(Error::invalid("operation_id_conflict")); }
            let operation = row_operation(&tx, auth, required(&saved, "id")?)?;
            return Ok(json!({"operation":operation_view(&operation,auth,Some(key))?}));
        }
        if string(&task, "state") != Some("UNKNOWN") { return Err(Error::unavailable()); }
        let op = Uuid::new_v4().to_string();
        let now = timestamp();
        let mut operation = json!({
            "id":op, "device":auth.device_id, "controller_client":auth.principal_id, "name":"retry_task",
            "hash":hash(&json!([auth.device_id,"retry_task",{"task_id":id,"operation_id":op}])),
            "state":"FAILED", "at":now, "completedAt":now, "error":"task_retry_not_safe",
            "retry_subject":{"task_id":id, "state":"UNKNOWN"}
        });
        if let Some(owner) = auth.operation_owner() { operation["operation_owner"] = json!(owner); }
        tx.execute("INSERT INTO request_keys VALUES (?1,?2)", params![bind_id,request_binding(&op,&digest,args).to_string()])?;
        tx.execute("INSERT INTO operations VALUES (?1,?2,'mcp','FAILED',?3)", params![op,auth.device_id,operation.to_string()])?;
        if task["project"].is_string() {
            let event = json!({"owner":auth.device_id,"source":"mcp","app":task["app"],"taskId":id,
                "project":task["project"],"hub_event_owner":task["hub_event_owner"],
                "name":"task.retry_rejected","state":"unknown","occurrence":op,"at":now,"deliveries":{}});
            tx.execute("INSERT INTO outbox(id,task_id,payload,hub_only) VALUES(?1,?2,?3,1)",
                params![format!("evt_{}",hash(&json!([auth.device_id,"mcp",id,null,null,"task.retry_rejected",op]))),id,event.to_string()])?;
        }
        tx.commit()?;
        Ok(json!({"operation":operation_view(&operation,auth,Some(key))?}))
    }
}

mod isolation;
pub(crate) use isolation::{apply_merge, check_merge};
#[path = "submission.rs"]
mod submission;
pub(crate) use submission::resolve_task_project;
pub use submission::Submit;

#[path = "control.rs"]
mod control;
pub use control::Control;

#[path = "schedule.rs"]
mod schedule;
pub use schedule::Dispatch;

#[path = "grant_store.rs"]
mod grant_store;

#[path = "external_send.rs"]
mod external_send;

#[path = "delivery.rs"]
mod delivery;

#[path = "document_store.rs"]
mod document_store;

#[path = "host_journal.rs"]
mod host_journal;

#[path = "client_seats.rs"]
mod client_seats;
#[path = "task_occupancy.rs"]
mod task_occupancy;
mod health;
mod gates;

#[path = "task_index.rs"]
mod task_index;

mod worker_results;

#[cfg(test)]
mod crash_test;

#[path = "operation_store.rs"]
mod operation_store;

mod mail;

mod worker_fallback;
