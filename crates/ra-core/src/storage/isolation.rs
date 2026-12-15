use super::{Ledger, binding, binding_id, request_binding, row_operation};
use crate::isolation_git;
use crate::wire::{hash, request_key, required, timestamp, Authority};
use crate::{Error, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::path::{Component, Path};
use uuid::Uuid;

pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch("
        CREATE TABLE IF NOT EXISTS workspace_file_leases (
            path TEXT PRIMARY KEY, lease_id TEXT NOT NULL,
            owner TEXT NOT NULL, expires INTEGER NOT NULL, requested_path TEXT
        );
        CREATE TABLE IF NOT EXISTS isolation_merge_queue (
            task_id TEXT PRIMARY KEY, state TEXT NOT NULL,
            target TEXT NOT NULL, task TEXT NOT NULL, result TEXT
        );
        CREATE INDEX IF NOT EXISTS isolation_merge_state ON isolation_merge_queue(state, target);
        UPDATE tasks SET payload=json_set(payload,'$.integration',json_object('state','UNKNOWN'))
          WHERE id IN (SELECT task_id FROM isolation_merge_queue WHERE state='RUNNING');
        UPDATE isolation_merge_queue SET state='UNKNOWN' WHERE state='RUNNING';
    ")?;
    let has_requested_path: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('workspace_file_leases') WHERE name='requested_path')",
        [], |row| row.get(0))?;
    if !has_requested_path {
        db.execute_batch("ALTER TABLE workspace_file_leases ADD COLUMN requested_path TEXT")?;
    }
    Ok(())
}

fn canonical_lease_file(root: &Path, requested: &Path) -> Result<std::path::PathBuf> {
    let parent = requested.parent().ok_or(Error::invalid("invalid_lease_file_path"))?;
    let parent = parent.canonicalize().map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => Error::invalid("parent_not_found"),
        std::io::ErrorKind::NotADirectory => Error::invalid("path_not_directory"),
        _ => Error::invalid("invalid_lease_file_path"),
    })?;
    if !parent.starts_with(root) { return Err(Error::invalid("invalid_lease_file_path")); }
    if !parent.is_dir() { return Err(Error::invalid("path_not_directory")); }
    let file = parent.join(requested.file_name().ok_or(Error::invalid("invalid_lease_file_path"))?);
    match std::fs::symlink_metadata(&file) {
        Ok(_) => file.canonicalize().ok().filter(|path| path.starts_with(root) && path.is_file())
            .ok_or(Error::invalid("invalid_lease_file_path")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(file),
        Err(_) => Err(Error::invalid("invalid_lease_file_path")),
    }
}

pub(super) fn offer_merge(db: &Connection, task: &Value) -> Result<bool> {
    let Some(checkout) = task.get("isolated_workspace") else { return Ok(false); };
    if task["state"] != "COMPLETED" || !matches!(task["worker_result"]["source"].as_str(), Some("worker" | "native_report"))
        || task["worker_result"]["status"] != "succeeded" || task["worker_native_state"] != "COMPLETED" {
        return Ok(false);
    }
    let target = hash(&json!([checkout["git_dir"],checkout["target_branch"]]));
    let queued = db.execute("INSERT OR IGNORE INTO isolation_merge_queue(task_id,state,target,task)
        VALUES (?1,'QUEUED',?2,?3)", params![required(task,"task_id")?, target, task.to_string()])?;
    Ok(queued > 0)
}

impl Ledger {
    pub fn isolated_file_lease(&mut self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let key = binding_id(auth, auth.action, request_key(args)?);
        let scope = auth.workspace_scope.ok_or(Error::invalid("invalid_authority"))?;
        // A lease is already bound to this principal, device, operation owner and workspace.
        // Keep checking the path for callers that supplied one, even after a rename.
        let file = if auth.action == "release_file" && args.get("project_path").is_none() && args.get("path").is_none() {
            None
        } else {
            let project = Path::new(required(args, "project_path")?);
            let relative = Path::new(required(args, "path")?);
            if relative.as_os_str().is_empty() || relative.components().any(|component| !matches!(component, Component::Normal(_))) {
                return Err(Error::invalid("invalid_lease_file_path"));
            }
            let project_input = project.to_str().ok_or(Error::invalid("invalid_lease_file_path"))?;
            let root = super::resolve_task_project(project_input, scope)?;
            let root = Path::new(required(&root, "root")?);
            let requested = root.join(relative);
            let digest = hash(&json!([scope, root, relative, args["lease_id"], args["ttl_ms"]]));
            Some((root.to_owned(), requested, digest))
        };
        let digest = file.as_ref().map(|(_, _, digest)| digest.clone())
            .unwrap_or_else(|| hash(&json!([scope, "by_lease_id", args["lease_id"]])));
        let owner = hash(&json!([auth.principal_id, auth.device_id, auth.operation_owner(), scope]));
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(saved) = binding(&tx, &key)? {
            if saved["fingerprint"] != digest { return Err(Error::invalid("operation_id_conflict")); }
            let operation = row_operation(&tx, auth, required(&saved, "id")?)?;
            if operation["lease_scope"] != scope { return Err(Error::invalid("operation_not_found")); }
            return Ok(json!({"operation_id":operation["id"]}));
        }
        let now = timestamp();
        let id = Uuid::new_v4().to_string();
        let (state, result, error) = if auth.action == "lease_file" {
            let (root, requested, _) = file.as_ref().ok_or(Error::invalid("invalid_lease_file_path"))?;
            let requested_path = requested.to_str().ok_or(Error::invalid("invalid_lease_file_path"))?;
            let ttl = match args.get("ttl_ms") {
                Some(value) => value.as_u64().ok_or(Error::invalid("invalid_file_lease_ttl"))?,
                None => 120000,
            };
            if !(1000..=3600000).contains(&ttl) { return Err(Error::invalid("invalid_file_lease_ttl")); }
            match canonical_lease_file(root, requested) {
                Err(error) => ("FAILED", json!({}), Some(error.code)),
                Ok(file) => {
                    let path = file.to_str().ok_or(Error::invalid("invalid_lease_file_path"))?;
                    let expires = now + ttl;
                    tx.execute("DELETE FROM workspace_file_leases WHERE expires<=?1", [now])?;
                    let lease = Uuid::new_v4().to_string();
                    let leased = tx.execute("INSERT OR IGNORE INTO workspace_file_leases(path,lease_id,owner,expires,requested_path) VALUES (?1,?2,?3,?4,?5)",
                        params![path,lease,owner,expires,requested_path])? > 0;
                    if leased {
                        ("COMPLETED", json!({"lease_id":lease,"expires_at":expires}), None)
                    } else {
                        let expires: u64 = tx.query_row("SELECT expires FROM workspace_file_leases WHERE path=?1", [path], |row| row.get(0))?;
                        ("FAILED", json!({"expires_at":expires}), Some("file_lease_held"))
                    }
                }
            }
        } else {
            let lease = required(args,"lease_id")?;
            let released = if let Some((root, requested, _)) = file.as_ref() {
                let canonical = canonical_lease_file(root, requested).ok();
                let canonical_path = canonical.as_deref().and_then(Path::to_str);
                let requested_path = requested.to_str().ok_or(Error::invalid("invalid_lease_file_path"))?;
                tx.execute("DELETE FROM workspace_file_leases WHERE lease_id=?1 AND owner=?2 AND expires>?3
                    AND (requested_path=?4 OR path=?5 OR (requested_path IS NULL AND path=?4))",
                    params![lease,owner,now,requested_path,canonical_path])? > 0
            } else {
                tx.execute("DELETE FROM workspace_file_leases WHERE lease_id=?1 AND owner=?2 AND expires>?3",
                    params![lease,owner,now])? > 0
            };
            if released { ("COMPLETED", json!({"released":true,"lease_id":lease}), None) }
            else { ("FAILED", json!({"released":false}), Some("file_lease_not_found")) }
        };
        let mut operation = json!({"id":id,"name":auth.action,"device":auth.device_id,
            "controller_client":auth.principal_id,"lease_scope":scope,"hash":digest,"state":state,"at":now,"completedAt":now,"result":result});
        if let Some(owner) = auth.operation_owner() { operation["operation_owner"] = json!(owner); }
        if let Some(error) = error { operation["error"] = json!(error); }
        tx.execute("INSERT INTO operations VALUES (?1,?2,'mcp',?3,?4)", params![id,auth.device_id,state,operation.to_string()])?;
        tx.execute("INSERT INTO request_keys VALUES (?1,?2)", params![key,request_binding(&id,&digest,args).to_string()])?;
        tx.commit()?;
        Ok(json!({"operation_id":id}))
    }

    pub fn claim_isolation_merge(&mut self) -> Result<Option<Value>> {
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let raw: Option<String> = tx.query_row(
            "SELECT q.task FROM isolation_merge_queue q WHERE q.state='QUEUED'
             AND NOT EXISTS(SELECT 1 FROM isolation_merge_queue a WHERE a.target=q.target AND a.state IN ('RUNNING','UNKNOWN'))
             ORDER BY q.rowid LIMIT 1", [], |row| row.get(0)).optional()?;
        let Some(raw) = raw else { return Ok(None); };
        let task = super::parse(raw)?;
        tx.execute("UPDATE isolation_merge_queue SET state='RUNNING' WHERE task_id=?1", [required(&task,"task_id")?])?;
        tx.commit()?;
        Ok(Some(task))
    }

    pub fn finish_isolation_merge(&mut self, task: &Value, result: Option<std::result::Result<Value, String>>) -> Result<()> {
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let id = required(task,"task_id")?;
        let (state, payload) = match result {
            Some(Ok(receipt)) => ("COMPLETED", receipt),
            Some(Err(output)) => ("FAILED", json!({"output":output})),
            None => ("UNKNOWN", json!({"output":"Git integration was interrupted after authorization. Inspect the original checkout and target branch."})),
        };
        let updated = tx.execute("UPDATE isolation_merge_queue SET state=?2,result=?3 WHERE task_id=?1 AND state='RUNNING'",
            params![id,state,payload.to_string()])?;
        if updated == 1 {
            let raw: String = tx.query_row("SELECT payload FROM tasks WHERE id=?1", [id], |row| row.get(0))?;
            let mut current = super::parse(raw)?;
            current["integration"] = json!({"state":state,"result":payload});
            current["updated"] = json!(timestamp());
            tx.execute("UPDATE tasks SET payload=?2 WHERE id=?1", params![id,current.to_string()])?;
            let mut sender = task.clone();
            if sender["principal_id"].is_null() { sender["principal_id"] = task["isolated_workspace"]["principal_id"].clone(); }
            if sender["device_id"].is_null() { sender["device_id"] = task["device"].clone(); }
            let mut body = format!("Git integration {state}\n{payload}");
            let mut end = body.len().min(16000);
            while !body.is_char_boundary(end) { end -= 1; }
            body.truncate(end);
            super::mail::notify(&tx,&sender,"result",&body,&format!("git-integration:{id}"))?;
            let event_id = format!("evt_{}",hash(&json!(["task.integration_finished",id])));
            let event = json!({"owner":task["device"],"source":"mcp","app":task["app"],"taskId":id,
                "project":task["project"],"projectScope":task["project_scope"],
                "hub_event_owner":task["hub_event_owner"],"name":"task.integration_finished",
                "state":state.to_lowercase(),"occurrence":id,"at":timestamp(),"deliveries":{}});
            tx.execute("INSERT INTO outbox(id,task_id,payload) VALUES (?1,?2,?3) ON CONFLICT(id) DO NOTHING",
                params![event_id,id,event.to_string()])?;
        }
        tx.commit()?;
        Ok(())
    }
}

pub fn check_merge(task: &Value) -> std::result::Result<Value, String> {
    isolation_git::prepare_merge(&task["isolated_workspace"])
}

pub fn apply_merge(task: &Value, receipt: Value) -> std::result::Result<Value, String> {
    isolation_git::apply_merge(&task["isolated_workspace"], receipt)
}
