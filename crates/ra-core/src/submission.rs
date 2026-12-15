use super::{Ledger, binding, binding_id, request_binding, row_operation, row_task};
use crate::contract::{operation_view, receipt_result, task_view};
use crate::error::{Error, Result};
use crate::wire::{Authority, hash, request_key, required, string, timestamp};
use rusqlite::{TransactionBehavior, params};
use serde_json::{Value, json};
use uuid::Uuid;

pub enum Submit {
    Replay(Value),
    Prepared { task_id: String, queued: Value },
}

fn result_pair(operation: &Value, task: &Value, auth: Authority<'_>, client: &str) -> Result<Value> {
    Ok(json!({"operation": operation_view(operation, auth, Some(client))?, "task": task_view(task, false, auth)?}))
}

fn canonical_project(value: &str) -> Result<std::path::PathBuf> {
    #[cfg(windows)]
    {
        use std::path::{Component, Path, Prefix};
        let path = Path::new(value);
        // The Node Driver Host only accepts local drive paths. Reject network and
        // device paths before resolving them, including a junction's final target.
        if !path.is_absolute() || !matches!(path.components().next(),
            Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_)))
        {
            return Err(Error::invalid("invalid_task_project"));
        }
    }
    let directory = std::fs::canonicalize(value).map_err(|_| Error::invalid("invalid_task_project"))?;
    if !directory.is_dir() {
        return Err(Error::invalid("invalid_task_project"));
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        if !matches!(directory.components().next(),
            Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::VerbatimDisk(_)))
        {
            return Err(Error::invalid("invalid_task_project"));
        }
        // std::fs::canonicalize returns a verbatim path on Windows. The
        // ordinary drive spelling matches the existing Node ledger and IPC.
        let normal = directory.to_str().and_then(|path| path.strip_prefix(r"\\?\"))
            .ok_or(Error::invalid("invalid_task_project"))?;
        return Ok(normal.into());
    }
    #[cfg(not(windows))]
    Ok(directory)
}

#[cfg(windows)]
fn project_in_scope(directory: &std::path::Path, scope: &str) -> bool {
    canonical_project(scope).is_ok_and(|root| directory.starts_with(root))
}

#[cfg(not(windows))]
fn project_in_scope(directory: &std::path::Path, scope: &str) -> bool {
    directory.starts_with(scope)
}

pub(crate) fn resolve_task_project(value: &str, scope: &str) -> Result<Value> {
    let directory = canonical_project(value)?;
    let root = canonical_project(scope)?;
    let root = root.to_str().ok_or(Error::invalid("invalid_task_project"))?;
    if !project_in_scope(&directory, root) {
        return Err(Error::invalid("task_project_outside_paired_root"));
    }
    let project = directory.to_str().ok_or(Error::invalid("invalid_task_project"))?;
    Ok(json!({"root":project, "platform":std::env::consts::OS}))
}

#[cfg(windows)]
fn same_project(value: Option<&str>, directory: &std::path::Path, project: &str) -> bool {
    value == Some(project) || value.is_some_and(|path| canonical_project(path).is_ok_and(|resolved| resolved == directory))
}

#[cfg(not(windows))]
fn same_project(value: Option<&str>, _directory: &std::path::Path, project: &str) -> bool {
    value == Some(project)
}

impl Ledger {
    pub fn prepare_submit(&mut self, auth: Authority<'_>, args: &Value) -> Result<Submit> {
        self.stage_submit(auth,args,None)
    }

    pub fn prepare_retry(&mut self, auth: Authority<'_>, args: &Value, driver_available: bool) -> Result<Submit> {
        let previous = required(args,"task_id")?;
        let (row, _) = row_task(&self.db,auth,previous)?;
        if row["state"] == "UNKNOWN" && !row["worker_abandoned_at"].is_number() {
            return Ok(Submit::Replay(self.retry_unconfirmed(auth,args)?));
        }
        // A queue cancellation has no native effect. An explicit retry may dispatch it once.
        if row["state"] == "CANCELLED" && (row["worker_task_status"] == "cancelled"
            || row["cancel_operation_id"].is_string())
            && (row["worker_native_state"].is_string() || row["native_message_id"].is_string()) {
            return Err(Error::invalid("task_retry_not_safe"));
        }
        if !matches!(string(&row,"state"),Some("FAILED"|"CANCELLED")) && !row["worker_abandoned_at"].is_number() {
            return Err(Error::invalid("task_retry_not_safe"));
        }
        if super::worker_results::missing_report_after_completion(&row) {
            return Err(Error::invalid("task_retry_not_safe"));
        }
        if !driver_available { return Err(Error::unavailable()); }
        let explicit = !row["worker_abandoned_at"].is_number() && (row["mode"] == "existing_session" && row["automatic_route"] != true
            || row["reason"] == "explicit_continuation") && string(&row,"thread_id").is_some();
        if row.get("isolated_workspace").is_some() {
            return Err(Error::invalid("isolated_task_requires_new_submission"));
        }
        let mut input = json!({"app":row["app"],"project_path":row["project"],"prompt":row["prompt"],
            "client_request_id":request_key(args)?,"session_policy":if explicit { "reuse" }
                else if row["worker_abandoned_at"].is_number() { "new" }
                else { string(&row,"session_policy").unwrap_or("reuse") }});
        for name in ["model","effort","fast","when"] {
            if let Some(value) = string(&row,name) { input[name] = json!(value); }
        }
        if let Some(mode) = string(&row,"requested_approval_mode") { input["approval_mode"] = json!(mode); }
        if let Some(scope) = row.get("native_scope") { input["native_scope"] = scope.clone(); }
        if row["exact_project"] == true { input["exact_project"] = json!(true); }
        if explicit { input["continue_task_id"] = json!(previous); }
        if let Some(intent) = args.get("routed_intent") { input["routed_intent"] = intent.clone(); }
        self.stage_submit(auth,&input,Some(previous))
    }

    fn stage_submit(&mut self, auth: Authority<'_>, args: &Value, retry_of: Option<&str>) -> Result<Submit> {
        let client = request_key(args)?;
        let isolation = crate::isolation_git::parameters(args)?;
        let policy = if isolation.is_some() { "new" } else { string(args, "session_policy").unwrap_or("reuse") };
        let previous = string(args, "continue_task_id");
        if !matches!(policy, "new" | "reuse") || policy == "new" && previous.is_some() {
            return Err(Error::invalid("invalid_session_policy"));
        }
        let reference = args.get("native_ref");
        if policy == "new" && reference.and_then(|row| string(row,"thread_id")).is_some() {
            return Err(Error::invalid("invalid_session_policy"));
        }
        if isolation.is_some() && (reference.is_some() || args.get("native_scope").is_some()) {
            return Err(Error::invalid("invalid_task_isolation_scope"));
        }
        let inherited = previous.map(|id| row_task(&self.db, auth, id)).transpose()?.map(|(row, _)| row);
        if inherited.as_ref().is_some_and(|row| row.get("isolated_workspace").is_some()) {
            return Err(Error::invalid("isolated_task_requires_new_submission"));
        }
        let exact_project = args["exact_project"] == true || inherited.as_ref().is_some_and(|row| row["exact_project"] == true);
        let inherited_scope = inherited.as_ref().and_then(|task| task.get("native_scope"));
        let native_scope = args.get("native_scope").or(inherited_scope);
        if let Some(scope) = native_scope {
            let valid_paths = scope["paths"].as_array().is_some_and(|paths| !paths.is_empty() && paths.len() <= 64 &&
                paths.iter().all(|value| value.as_str().is_some_and(|path| !path.is_empty() && path.len() <= 320
                    && !path.starts_with('/') && !path.contains(['\\','*','?','[',']','\0',':'])
                    && !path.split('/').any(|part| part == ".."))));
            if scope.as_object().is_none_or(|row| row.len() != 2) || !matches!(string(scope,"access"),Some("read"|"write"))
                || !valid_paths || reference.is_some() || previous.is_none() && policy != "new"
                || previous.is_some() && inherited_scope != Some(scope) {
                return Err(Error::invalid("invalid_native_task_scope"));
            }
        }
        let app = string(args, "app").or_else(|| inherited.as_ref().and_then(|r| string(r,"app")))
            .or_else(|| reference.and_then(|r| string(r,"app"))).ok_or(Error::invalid("invalid_app"))?;
        if !crate::driver_catalog::catalog().supports(app) {
            return Err(Error::invalid("invalid_app"));
        }
        let raw_path = string(args,"project_path").or_else(|| inherited.as_ref().and_then(|r|string(r,"project")))
            .or_else(||reference.and_then(|r|string(r,"project_path"))).ok_or(Error::invalid("invalid_task_project"))?;
        let directory = canonical_project(raw_path)?;
        let project = directory.to_str().ok_or(Error::invalid("invalid_task_project"))?;
        if exact_project && std::path::Path::new(raw_path) != directory {
            return Err(Error::invalid("workspace_authorization_changed"));
        }
        if auth.workspace_scope.is_some_and(|scope| !project_in_scope(&directory, scope))
            || inherited.as_ref().is_some_and(|r| !same_project(string(r,"project"), &directory, project) || string(r,"app") != Some(app))
            || reference.is_some_and(|r| !same_project(string(r,"project_path"), &directory, project) || string(r,"app") != Some(app))
        {
            return Err(Error::invalid("task_project_mismatch"));
        }
        let prompt = required(args,"prompt")?;
        if prompt.len() > 16_000 { return Err(Error::invalid("invalid_task_prompt")); }
        let mut input = json!({"app":app,"project_path":project,"prompt":prompt});
        for key in ["model","effort","fast","when","approval_mode","exclusive_approval"] {
            if let Some(value) = args.get(key) { input[key] = value.clone(); }
        }
        if let Some(scope) = native_scope { input["native_scope"] = scope.clone(); }
        if exact_project { input["exact_project"] = json!(true); }
        if let Some(address) = reference {
            for key in ["window_id","thread_id","transport"] {
                if let Some(value) = address.get(key) { input[key] = value.clone(); }
            }
        }
        if let Some(options) = &isolation { input["isolation"] = options.clone(); }
        let digest = if let Some(id) = retry_of { hash(&json!([{"task_id":id}])) }
            else { hash(&json!([input, policy, previous])) };
        let key = binding_id(auth, auth.action, client);
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(saved) = binding(&tx, &key)? {
            if string(&saved,"fingerprint") != Some(&digest) { return Err(Error::invalid("operation_id_conflict")); }
            let operation = row_operation(&tx, auth, required(&saved,"id")?)?;
            let Some(id) = string(&operation,"task_id") else {
                return Ok(Submit::Replay(json!({"operation":operation_view(&operation,auth,Some(client))?})));
            };
            let (task, _) = row_task(&tx, auth, id)?;
            return Ok(Submit::Replay(result_pair(&operation,&task,auth,client)?));
        }
        let at = timestamp();
        if let Some(id) = previous.or(retry_of) {
            if super::gates::pending(&tx,"task",id)? { return Err(Error::invalid("gate_pending")); }
        }
        if let Some(prior) = &inherited {
            if string(prior,"thread_id").is_none() || prior["state"] == "UNKNOWN" {
                return Err(Error::invalid("task_continuation_mismatch"));
            }
            if reference.is_some_and(|address| address["thread_id"] != prior["thread_id"]
                || string(address,"window_id").unwrap_or_default() != string(prior,"window_id").unwrap_or_default()
                || string(address,"transport").zip(string(prior,"transport")).is_some_and(|(a,b)| a != b)) {
                return Err(Error::invalid("task_continuation_mismatch"));
            }
        }
        if let Some(previous) = retry_of {
            super::worker_results::check_retry(&tx, auth, previous)?;
        }
        let operation_id = Uuid::new_v4().to_string();
        let task_id = Uuid::new_v4().to_string();
        let attempt = Uuid::new_v4().to_string();
        let identity = hash(&json!([auth.device_id,auth.action,input,
            {"session_policy":policy,"continue_task_id":previous}]));
        let mut operation = json!({
            "id":operation_id, "device":auth.device_id, "controller_client":auth.principal_id,
            "name":auth.action,"hash":identity,"state":"QUEUED","at":at,"task_id":task_id,
            "dispatch_attempt_id":attempt,"rust_managed":true
        });
        operation["mail_authority"] = auth.as_json();
        if let Some(owner) = auth.operation_owner() { operation["operation_owner"] = json!(owner); }
        let checkout = match isolation.as_ref().map(|options| crate::isolation_git::prepare(&directory, &task_id, options)).transpose() {
            Ok(checkout) => checkout,
            Err(error) => {
                operation["state"] = json!("FAILED");
                operation["error"] = json!(error.code);
                operation["completedAt"] = json!(timestamp());
                operation.as_object_mut().expect("operation object").remove("task_id");
                tx.execute("INSERT INTO request_keys VALUES (?1,?2)", params![key,request_binding(&operation_id,&digest,args).to_string()])?;
                tx.execute("INSERT INTO operations VALUES (?1,?2,'mcp','FAILED',?3)", params![operation_id,auth.device_id,operation.to_string()])?;
                tx.commit()?;
                return Ok(Submit::Replay(json!({"operation":operation_view(&operation,auth,Some(client))?})));
            }
        };
        let who = reference.or(inherited.as_ref()).unwrap_or(&Value::Null);
        let task = json!({
            "task_id":task_id,"operation_id":operation_id,"operation_input_sha256":identity,"device":auth.device_id,
            "app":app,"project":project,"project_scope":auth.workspace_scope.unwrap_or(project),"prompt":prompt,
            "state":"QUEUED","worker_result_required":true,"attempt":1,"created":at,"updated":at,"native_request_id":task_id,
            "window_id":who["window_id"].as_str().unwrap_or_default(),"thread_id":who["thread_id"].as_str().unwrap_or_default(),
            "when":input["when"].as_str().unwrap_or("idle"),"model":input["model"].as_str().unwrap_or_default(),
            "effort":input["effort"].as_str().unwrap_or_default(),"fast":input["fast"].as_str().unwrap_or_default(),
            "pending":null,"note":"waiting_for_dispatch_slot","error":"","output":""
        });
        let mut task = task;
        if let Some(mut checkout) = checkout {
            checkout["principal_id"] = json!(auth.principal_id);
            checkout["authority"] = auth.as_json();
            task["project"] = checkout["path"].clone();
            input["project_path"] = checkout["path"].clone();
            task["isolated_workspace"] = checkout;
        }
        if let Some(scope) = native_scope { task["native_scope"] = scope.clone(); }
        if exact_project { task["exact_project"] = json!(true); }
        task["session_policy"] = json!(policy);
        if let Some(owner) = auth.hub_event_owner { task["hub_event_owner"] = json!(owner); }
        if let Some(id) = retry_of { task["retry_of"] = json!(id); }
        if let Some(mode) = string(&input,"approval_mode") { task["requested_approval_mode"] = json!(mode); }
        input["session_policy"] = json!(policy);
        if let Some(id) = previous { input["continue_task_id"] = json!(id); }
        task["rust_dispatch"] = json!({"authority":auth.as_json(),"client_request_id":client,"arguments":input});
        if input["exclusive_approval"] == true {
            task["exclusive_approval_client"] = json!(auth.principal_id);
        }
        tx.execute("INSERT INTO request_keys VALUES (?1,?2)", params![key,request_binding(&operation_id,&digest,args).to_string()])?;
        tx.execute("INSERT INTO operations VALUES (?1,?2,'mcp','QUEUED',?3)", params![operation_id,auth.device_id,operation.to_string()])?;
        tx.execute("INSERT INTO tasks VALUES (?1,?2,?3,'QUEUED',0,?4)", params![task_id,auth.device_id,app,task.to_string()])?;
        tx.commit()?;
        Ok(Submit::Prepared { task_id, queued: result_pair(&operation,&task,auth,client)? })
    }

    pub fn finish_submit(&mut self, auth: Authority<'_>, request: &Value, original: &Value, reply: Option<Value>) -> Result<Value> {
        let id = required(original,"id")?;
        let task_id = required(original,"task_id")?;
        let client = request_key(request)?;
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut operation = row_operation(&tx, auth, id)?;
        let (mut task, archived) = row_task(&tx,auth,task_id)?;
        if archived || operation["state"] != "STARTED" || operation["dispatch_attempt_id"] != original["dispatch_attempt_id"] {
            return Err(Error::unknown());
        }
        let evidence = reply.as_ref().filter(|reply| {
            reply["operation_id"] == id && reply["task_id"] == task_id
                && reply["attempt_id"] == original["dispatch_attempt_id"]
                && reply["native_request_id"] == task_id
                && reply["app"] == task["app"] && reply["project_path"] == task["project"]
                && string(reply,"thread_id").is_some()
                && task["dispatch_boundary"]["phase"] != "submit_preflight"
                && (task["rust_native_checkpoint"] != true
                    || reply["thread_id"] == task["thread_id"]
                        && reply["window_id"].as_str().unwrap_or_default() == task["window_id"].as_str().unwrap_or_default()
                        && reply["transport"] == task["transport"])
        });
        let rejected_preflight = reply.as_ref().filter(|reply| {
            task["dispatch_boundary"]["phase"] == "submit_preflight"
                && reply["operation_id"] == id && reply["task_id"] == task_id
                && reply["attempt_id"] == original["dispatch_attempt_id"]
                && string(reply, "preflight_error").is_some()
        });
        let rejected_before_send = evidence.filter(|reply| {
            task["rust_native_checkpoint"] == true && task["dispatch_boundary"]["phase"] == "submitting"
                && reply["state"] == "FAILED" && reply["rejected_before_send"] == true
                && reply["error"] == "native_turn_changed" && reply["native_message_id"].is_null()
                && reply["native_turn_id"].is_null() && reply["native_queue_id"].is_null()
        });
        let state = if rejected_preflight.is_some() || rejected_before_send.is_some() { "FAILED" } else {
            evidence.and_then(|reply| match string(reply,"state") {
            Some("ACKNOWLEDGED" | "RUNNING" | "WAITING" | "COMPLETED" | "FAILED" | "CANCELLED")
                if string(reply,"native_message_id").is_some()
                    || reply["queued"] == true && string(reply,"native_queue_id").is_some() => string(reply,"state"),
            _ => None,
            }).unwrap_or("UNKNOWN")
        };
        if let Some(rejection) = rejected_preflight {
            task["error"] = rejection["preflight_error"].clone();
            operation["error"] = task["error"].clone();
            if let Some(feedback) = rejection.get("setting_feedback") {
                task["setting_feedback"] = feedback.clone();
            }
        }
        if let Some(rejected) = rejected_before_send {
            operation["error"] = rejected["error"].clone();
        }
        if let Some(evidence) = evidence {
            for name in ["thread_id","window_id","transport","native_message_id","native_turn_id","native_queue_id",
                "native_generation_id","native_submission","approval_initialization","sessionRoute","reason","pending","output","note","error"] {
                if let Some(field) = evidence.get(name) { task[name] = field.clone(); }
            }
            task["dispatch_boundary"]["thread_id"] = task["thread_id"].clone();
            task["native_queued"] = json!(evidence["queued"] == true);
            if let Some(msg) = string(&task,"native_message_id") {
                task["dispatch_boundary"]["message_id"] = json!(msg);
            }
        }
        let at = timestamp();
        let state = if rejected_preflight.is_none() && rejected_before_send.is_none()
            && matches!(state, "COMPLETED" | "FAILED" | "CANCELLED") {
            if let Some(completed) = evidence.filter(|reply| state == "COMPLETED" && string(reply,"native_message_id").is_some()) {
                super::worker_fallback::record_report(&tx, &task, &operation, completed)?;
            }
            super::worker_results::ordinary_terminal(&tx, auth, &mut task, &operation, state)?
        } else { state };
        if let Some(authority) = task.pointer("/rust_dispatch/authority").cloned() {
            task["rust_dispatch"] = json!({"authority":authority});
        }
        crate::contract::set_task_state(&mut task, state)?;
        task["updated"] = json!(at);
        if super::isolation::offer_merge(&tx, &task)? {
            task["integration"] = json!({"state":"QUEUED"});
        }
        if state == "UNKNOWN" { task["note"] = json!("native_submit_unconfirmed"); }
        if matches!(state,"COMPLETED"|"FAILED"|"CANCELLED") {
            if let Some(row) = task.as_object_mut() { row.remove("rust_dispatch"); }
        }
        operation["state"] = json!(state);
        operation["completedAt"] = json!(at);
        let public = receipt_result(&task);
        operation["result"] = public;
        tx.execute("UPDATE tasks SET state=?2,payload=?3 WHERE id=?1",params![task_id,state,task.to_string()])?;
        tx.execute("UPDATE operations SET state=?2,payload=?3 WHERE id=?1",params![id,state,operation.to_string()])?;
        if string(&task,"thread_id").is_some() && evidence.is_some() {
            let identity = json!([task["app"],task["transport"].as_str().unwrap_or_default(),
                task["project"],task["window_id"],task["thread_id"]]);
            tx.execute("INSERT INTO sessions VALUES (?1,?2) ON CONFLICT(id) DO NOTHING",params![hash(&identity),
                json!({"app":task["app"],"transport":task["transport"],"project":task["project"],
                    "window_id":task["window_id"],"thread_id":task["thread_id"]}).to_string()])?;
        }
        tx.commit()?;
        result_pair(&operation,&task,auth,client)
    }
}

impl Ledger {
    pub fn reconcile_subject(&self, auth: Authority<'_>, args: &Value) -> Result<String> {
        request_key(args)?;
        let task_id = string(args,"task_id");
        let operation_id = string(args,"operation_id");
        let id = match (task_id, operation_id) {
            (Some(id), None) => id.to_owned(),
            (None, Some(id)) => required(&row_operation(&self.db, auth, id)?, "task_id")?.to_owned(),
            _ => return Err(Error::invalid("invalid_receipt_reference")),
        };
        let (_, archived) = row_task(&self.db, auth, &id)?;
        if archived { return Err(Error::invalid("task_archived_read_only")); }
        Ok(id)
    }

    pub fn reconciliation_receipt(&mut self, auth: Authority<'_>, args: &Value, task_id: &str) -> Result<Value> {
        let client = request_key(args)?;
        let name = "reconcile_task";
        let key = binding_id(auth, name, client);
        let digest = hash(&json!([{"task_id":task_id}]));
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (task, archived) = row_task(&tx, auth, task_id)?;
        let operation = if let Some(saved) = binding(&tx, &key)? {
            if string(&saved,"fingerprint") != Some(&digest) { return Err(Error::invalid("operation_id_conflict")); }
            row_operation(&tx, auth, required(&saved,"id")?)?
        } else {
            let id = Uuid::new_v4().to_string();
            let at = timestamp();
            let state = required(&task, "state")?;
            let public = receipt_result(&task);
            let mut operation = json!({
                "id":id,"name":name,"device":auth.device_id,"controller_client":auth.principal_id,
                "at":at,"completedAt":at,"state":state,"task_id":task_id,"result":public,
                "hash":hash(&json!([auth.device_id,name,{"task_id":task_id}]))
            });
            if let Some(subject) = args.get("operation_id") {
                operation["subject_operation_id"] = subject.clone();
            }
            tx.execute("INSERT INTO request_keys VALUES (?1,?2)", params![key,json!({"id":id,"fingerprint":digest}).to_string()])?;
            tx.execute("INSERT INTO operations VALUES (?1,?2,'mcp',?3,?4)",params![id,auth.device_id,state,operation.to_string()])?;
            operation
        };
        let mut result = json!({"operation":operation_view(&operation,auth,Some(client))?,
            "task":task_view(&task,archived,auth)?});
        if let Some(subject) = string(&operation, "subject_operation_id") {
            result["subject_operation"] = operation_view(&row_operation(&tx,auth,subject)?,auth,None)?;
        }
        tx.commit()?;
        Ok(result)
    }

    pub fn recover_pending_dispatches(&mut self) -> Result<()> {
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let stamp = timestamp();
        let preflights = {
            let mut select = tx.prepare(
                "SELECT t.id,o.id FROM tasks t JOIN operations o ON o.id=json_extract(t.payload,'$.operation_id')
                 WHERE t.archived=0 AND t.state='SUBMITTING' AND o.state='STARTED'
                   AND json_extract(o.payload,'$.rust_managed')=1
                   AND json_extract(t.payload,'$.dispatch_boundary.phase')='submit_preflight'
                   AND json_type(t.payload,'$.rust_dispatch.arguments')='object'
                   AND json_extract(t.payload,'$.rust_dispatch.authority.authorization_ref')
                       NOT IN ('paired-hub','paired-hub-peer')",
            )?;
            select.query_map([], |row| Ok((row.get::<_,String>(0)?, row.get::<_,String>(1)?)))?
                .collect::<std::result::Result<Vec<_>,_>>()?
        };
        for (task, operation) in preflights {
            tx.execute(
                "UPDATE tasks SET state='QUEUED',payload=json_remove(json_set(payload,
                   '$.state','QUEUED','$.note','waiting_for_dispatch_slot','$.updated',?2),'$.dispatch_boundary')
                 WHERE id=?1",
                params![task, stamp],
            )?;
            tx.execute("UPDATE operations SET state='QUEUED',payload=json_set(payload,
                '$.state','QUEUED','$.dispatch_attempt_id',?2) WHERE id=?1",
                params![operation,Uuid::new_v4().to_string()])?;
        }
        tx.execute(
            "UPDATE tasks SET payload=json_set(payload,'$.rust_recovery_pending',json('true'))
              WHERE archived=0 AND json_type(payload,'$.rust_dispatch.authority')='object'
                AND json_extract(payload,'$.thread_id')<>''
                AND (state IN ('ACKNOWLEDGED','RUNNING','WAITING')
                  OR (state='SUBMITTING' AND json_extract(payload,'$.rust_native_checkpoint')=1))
                AND (json_extract(payload,'$.native_message_id') IS NOT NULL
                  OR json_extract(payload,'$.rust_native_checkpoint')=1)",
            [],
        )?;
        tx.execute(
            "UPDATE tasks SET state='UNKNOWN', payload=json_set(payload,
                '$.state','UNKNOWN','$.note','native_submit_unconfirmed','$.updated',?1)
             WHERE state='SUBMITTING' AND json_extract(payload,'$.operation_id') IN (
                 SELECT id FROM operations
                 WHERE state='STARTED' AND json_extract(payload,'$.rust_managed')=1
             )",
            [stamp],
        )?;
        tx.execute(
            "UPDATE operations SET state='UNKNOWN', payload=json_set(payload,
                '$.state','UNKNOWN','$.completedAt',?1)
             WHERE state='STARTED' AND json_extract(payload,'$.rust_managed')=1",
            [stamp],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn checkpoint_driver(&mut self, auth: Authority<'_>, args: &Value) -> Result<Value> {
        let task_id = required(args, "task_id")?;
        let operation_id = required(args, "operation_id")?;
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let operation = row_operation(&tx, auth, operation_id)?;
        let (mut task, archived) = row_task(&tx, auth, task_id)?;
        if archived || task["state"] != "SUBMITTING" || operation["state"] != "STARTED"
            || operation["rust_managed"] != true || operation["dispatch_attempt_id"] != args["attempt_id"]
            || operation["task_id"] != task_id || task["operation_id"] != operation_id
            || task["app"] != args["app"] || task["project"] != args["project_path"]
            || task["native_request_id"] != args["native_request_id"]
            || task["rust_native_checkpoint"] == true
        {
            return Err(Error::invalid("native_checkpoint_rejected"));
        }
        if args["phase"] == "creating" {
            if task["dispatch_boundary"]["phase"] != "submit_preflight" {
                return Err(Error::invalid("native_checkpoint_rejected"));
            }
            task["dispatch_boundary"]["phase"] = json!("creating");
            task["dispatch_boundary"]["at"] = json!(timestamp());
            tx.execute("UPDATE tasks SET payload=?2 WHERE id=?1", params![task_id, task.to_string()])?;
            tx.commit()?;
            return Ok(json!({"recorded":true}));
        }
        let thread = required(args, "thread_id")?;
        let transport = required(args, "transport")?;
        let window = args["window_id"].as_str().ok_or(Error::invalid("invalid_native_binding"))?;
        if string(&task,"thread_id").is_some_and(|id| id != thread || task["window_id"] != window) {
            return Err(Error::invalid("native_observation_identity_mismatch"));
        }
        let session_held: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM tasks WHERE app=?1 AND archived=0 AND id<>?2
                AND state IN ('SUBMITTING','ACKNOWLEDGED','RUNNING','WAITING')
                AND json_extract(payload,'$.thread_id')=?3
                AND coalesce(json_extract(payload,'$.window_id'),'')=?4)",
            params![required(&task,"app")?,task_id,thread,window], |row| row.get(0),
        )?;
        if session_held { return Err(Error::invalid("native_session_claimed")); }
        if args["worker_fallback"] == true && task["worker_result_required"] == true {
            task["worker_fallback"] = json!(true);
            task["native_prompt"] = json!(required(args, "native_prompt")?);
            if let Some(token) = string(args, "worker_mail_token") {
                task["worker_mail_expires_at"] = json!(timestamp() + 600000);
                task["worker_mail_hash"] = json!(hash(&json!([task_id,operation["dispatch_attempt_id"],token])));
            }
        }
        task["thread_id"] = json!(thread);
        task["window_id"] = json!(window);
        task["transport"] = json!(transport);
        task["dispatch_boundary"]["phase"] = json!("submitting");
        task["dispatch_boundary"]["thread_id"] = json!(thread);
        task["rust_native_checkpoint"] = json!(true);
        tx.execute("UPDATE tasks SET payload=?2 WHERE id=?1", params![task_id, task.to_string()])?;
        tx.commit()?;
        Ok(json!({"recorded": true}))
    }

    pub fn observation_request(&self, auth: Authority<'_>, args: &Value) -> Result<Option<Value>> {
        let (task, archived) = row_task(&self.db, auth, required(args, "task_id")?)?;
        if archived || task["worker_abandoned_at"].is_number() || !matches!(string(&task,"state"), Some("ACKNOWLEDGED" | "RUNNING" | "WAITING" | "UNKNOWN"))
            || string(&task,"native_message_id").is_none() && task["rust_native_checkpoint"] != true
        {
            return Ok(None);
        }
        let Some(id) = string(&task,"operation_id") else { return Ok(None); };
        let operation = row_operation(&self.db,auth,id)?;
        if operation["rust_managed"] != true {
            return Ok(None);
        }
        Ok(Some(json!({"authority":auth.as_json(), "operation_id":id, "task_id":task["task_id"],
            "attempt_id":operation["dispatch_attempt_id"],"task":task})))
    }

    pub fn record_observation(&mut self, auth: Authority<'_>, expected: &Value, observed: &Value) -> Result<()> {
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::record_observation_tx(&tx, auth, expected, observed)?;
        tx.commit()?;
        Ok(())
    }

    pub(super) fn record_observation_tx(tx: &rusqlite::Transaction<'_>, auth: Authority<'_>, expected: &Value, observed: &Value) -> Result<()> {
        let id = required(observed,"task_id")?;
        let (mut task, archived) = row_task(tx,auth,id)?;
        if archived || task["worker_abandoned_at"].is_number() || matches!(string(&task,"state"), Some("COMPLETED" | "FAILED" | "CANCELLED")) {
            return Ok(());
        }
        if &task != expected { return Ok(()); }
        let startup = task["rust_recovery_pending"] == true;
        let operation = row_operation(tx,auth,required(&task,"operation_id")?)?;
        if observed["exact"] != true {
            let same_binding = observed["attempt_id"] == operation["dispatch_attempt_id"]
                && observed["operation_id"] == operation["id"] && observed["thread_id"] == task["thread_id"]
                && observed["native_request_id"] == task["native_request_id"];
            let state = required(&task, "state")?.to_string();
            let reason = match string(observed, "occupancy") {
                Some("detached") if same_binding => Some("native_query_detached"),
                Some("idle") if same_binding && task["cancel_requested"] != true => Some("native_idle_without_terminal_result"),
                _ => None,
            };
            let release = if startup && state == "UNKNOWN" {
                Some(("SUBMITTING", "native_dispatch_unconfirmed_after_restart"))
            } else if matches!(state.as_str(), "ACKNOWLEDGED" | "RUNNING" | "WAITING") {
                reason.map(|note| (state.as_str(), note))
            } else { None };
            if let Some((prior, note)) = release {
                crate::contract::set_task_state(&mut task, "UNKNOWN")?;
                let now = timestamp();
                task["note"] = json!(note);
                task["error"] = json!(note);
                task["updated"] = json!(now);
                task["pending"] = Value::Null;
                task["occupancy_release"] = json!({"previous_state":prior,"reason":note,"observed_at":now});
                if startup { task["occupancy_release"]["source"] = json!("relay_startup"); }
                if let Some(row) = task.as_object_mut() {
                    row.remove("cancel_requested");
                    row.remove("cancel_waiting");
                }
                tx.execute("DELETE FROM interactions WHERE task_id=?1",[id])?;
            } else if !startup { return Ok(()); }
            if let Some(row) = task.as_object_mut() { row.remove("rust_recovery_pending"); }
            tx.execute("UPDATE tasks SET state=?2,payload=?3 WHERE id=?1",params![id,task["state"].as_str(),task.to_string()])?;
            return Ok(());
        }
        let recovering_send = task["rust_native_checkpoint"] == true && string(&task,"native_message_id").is_none()
            && operation["state"] == "UNKNOWN" && string(observed,"native_message_id").is_some();
        let queued_delivered = task["native_queued"] == true && string(&task,"native_message_id").is_none()
            && string(observed,"native_message_id").is_some();
        if operation["rust_managed"] != true || observed["attempt_id"] != operation["dispatch_attempt_id"]
            || observed["operation_id"] != operation["id"] || observed["thread_id"] != task["thread_id"]
            || !recovering_send && !queued_delivered && observed["native_message_id"] != task["native_message_id"]
            || observed["native_request_id"] != task["native_request_id"]
            || !task["native_turn_id"].is_null() && !observed["native_turn_id"].is_null()
                && task["native_turn_id"] != observed["native_turn_id"]
        {
            return Err(Error::invalid("native_observation_identity_mismatch"));
        }
        let previous = required(&task,"state")?.to_string();
        let native_state = match required(observed,"state")? {
            state @ ("ACKNOWLEDGED" | "RUNNING" | "WAITING" | "COMPLETED" | "FAILED" | "CANCELLED") => state,
            "UNKNOWN" => return Ok(()),
            _ => return Err(Error::invalid("invalid_task_state")),
        };
        let state = native_state;
        if previous == "UNKNOWN" && task["note"] == "native_cancel_confirmation_timeout"
            && !matches!(state, "COMPLETED" | "FAILED" | "CANCELLED")
        {
            return Ok(());
        }
        if state == "CANCELLED" && string(&task, "cancel_operation_id").is_some() {
            for (key, native_key) in [("cancel_native_turn_id", "native_turn_id"),
                                      ("cancel_native_generation_id", "native_generation_id")] {
                if !task[key].is_null() && task[key] != observed[native_key] {
                    return Err(Error::invalid("native_observation_identity_mismatch"));
                }
            }
        }
        let terminal = matches!(native_state, "COMPLETED" | "FAILED" | "CANCELLED");
        let state = if terminal {
            if native_state == "COMPLETED" && string(observed, "native_message_id").is_some() {
                super::worker_fallback::record_report(tx, &task, &operation, observed)?;
            }
            if let Some(row) = task.as_object_mut() {
                row.remove("cancel_requested");
                row.remove("cancel_waiting");
            }
            if matches!(string(&task, "note"), Some("native_cancel_requested_unconfirmed" | "native_cancel_confirmation_timeout")) {
                task["note"] = json!("");
            }
            task["error"] = json!(string(observed, "error").unwrap_or_default());
            super::worker_results::ordinary_terminal(tx, auth, &mut task, &operation, native_state)?
        } else { native_state };
        let at = timestamp();
        crate::contract::set_task_state(&mut task, state)?;
        for field in ["native_result_id", "native_turn_id", "native_submission", "output", "error"] {
            if let Some(value) = observed.get(field).filter(|value| !value.is_null()) {
                task[field] = value.clone();
            }
        }
        if recovering_send || queued_delivered {
            task["native_queued"] = json!(false);
            task["native_message_id"] = observed["native_message_id"].clone();
            task["dispatch_boundary"]["message_id"] = observed["native_message_id"].clone();
            if task["note"] == "native_submit_unconfirmed" { task["note"] = json!(""); }
        }
        // Record only a matched native turn. A request, ACK, local tool error,
        // cancellation or missing result alone cannot prove model availability.
        let retry = string(observed, "retry_reason");
        let failure = string(observed, "error");
        let reason = match native_state {
            "RUNNING" if matches!(retry, Some("native_provider_retry" | "native_model_unavailable_retry")) => retry,
            "FAILED" if failure.is_some_and(|code| code.strip_prefix("native_provider_http_")
                .and_then(|status| status.parse::<u16>().ok()).is_some_and(|status| matches!(status, 401 | 403 | 404 | 408 | 426 | 429 | 500..=599))) => failure,
            _ => None,
        };
        let success = native_state == "COMPLETED" && string(observed,"native_result_id").is_some();
        if success || reason.is_some() {
            let mut sample = json!({"state": if success { "succeeded" } else { "temporarily_unavailable" }});
            if let Some(code) = reason { sample["reason"] = json!(code); }
            if let Some(model) = string(observed,"actual_model").filter(|_| success) {
                sample["model"] = json!(model);
            } else if let Some(requested) = string(&task,"model") {
                sample["requested_model"] = json!(requested);
            }
            // Re-reading the same retry must not churn the ledger or extend its lifetime.
            if success || task["inference"]["reason"] != sample["reason"] || task["retry_reason"].is_null() {
                sample["at"] = json!(at);
                task["inference"] = sample;
            }
        } else if native_state == "RUNNING" && task["retry_reason"].is_string() {
            if let Some(row) = task.as_object_mut() { row.remove("inference"); }
        }
        // Transient provider backoff belongs only to this exact, still-running turn.
        if state == "RUNNING" && matches!(string(observed, "retry_reason"),
            Some("native_provider_retry" | "native_model_unavailable_retry")) {
            task["retry_reason"] = observed["retry_reason"].clone();
        } else if let Some(row) = task.as_object_mut() {
            row.remove("retry_reason");
        }
        task["pending"] = if terminal { Value::Null } else { observed["pending"].clone() };
        if let Some(row) = task.as_object_mut() { row.remove("rust_recovery_pending"); }
        if &task == expected { return Ok(()); }
        task["updated"] = json!(at);
        if super::isolation::offer_merge(tx, &task)? {
            task["integration"] = json!({"state":"QUEUED"});
        }
        let terminal = match state { "COMPLETED" => Some("completed"),"FAILED"=>Some("failed"),"CANCELLED"=>Some("cancelled"),_=>None };
        let mut attention = Vec::new();
        if let Some(terminal) = terminal.filter(|_| previous != state) {
            if let Some(row) = task.as_object_mut() { row.remove("rust_dispatch"); }
            attention.push((format!("task.{terminal}"), terminal, terminal.to_string()));
        }
        if state == "WAITING" {
            if let Some(request) = string(&task["pending"], "id").filter(|_| {
                let proof = &task["pending"]["native"];
                proof == true || proof.is_object()
            }) {
                let (name,status) = match string(&task["pending"],"kind") {
                    Some("question") => ("task.question_required","waiting_question"),
                    _ => ("task.approval_required","waiting_approval"),
                };
                attention.push((name.to_owned(),status,request.to_owned()));
            }
        }
        for (name, state, occurrence) in attention {
            let source = "mcp";
            let event_id = format!("evt_{}", hash(&json!([auth.device_id,source,id,null,null,name,occurrence])));
            let mut event = json!({"owner":auth.device_id,"source":source,"app":task["app"],"taskId":id,
                "threadId":task["thread_id"],"project":task["project"],"projectScope":task["project_scope"],
                "nativeMessageId":task["native_message_id"],"nativeTurnId":task["native_turn_id"],
                "name":name,"state":state,"occurrence":occurrence,"at":at,"deliveries":{}});
            if let Some(owner)=string(&task,"hub_event_owner") { event["hub_event_owner"]=json!(owner); }
            if tx.execute("INSERT INTO outbox(id,task_id,payload) VALUES (?1,?2,?3) ON CONFLICT(id) DO NOTHING",params![event_id,id,event.to_string()])? == 1 {
                if !task["outbound_events"].is_array() { task["outbound_events"] = json!([]); }
                if let Some(events) = task["outbound_events"].as_array_mut() { events.push(event); }
            }
        }
        tx.execute("DELETE FROM interactions WHERE task_id=?1",[id])?;
        if let Some(request) = string(&task["pending"],"id") {
            tx.execute("INSERT INTO interactions VALUES (?1,?2,?3)",params![id,request,task["pending"].to_string()])?;
        }
        tx.execute("UPDATE tasks SET state=?2,payload=?3 WHERE id=?1",params![id,state,task.to_string()])?;
        if recovering_send {
            let mut receipt = operation;
            let public = receipt_result(&task);
            receipt["state"] = json!("ACKNOWLEDGED");
            receipt["result"] = public;
            receipt["reconciledAt"] = json!(at);
            receipt["original_receipt"] = json!({"state":"UNKNOWN","reason":"native_submit_unconfirmed"});
            tx.execute("UPDATE operations SET state='ACKNOWLEDGED',payload=?2 WHERE id=?1",
                params![required(&receipt,"id")?, receipt.to_string()])?;
        }
        Ok(())
    }
}

#[cfg(all(test, windows))]
mod windows_project_tests {
    use super::*;

    #[test]
    fn regular_drive_spelling_matches_scoped_and_foreign_separators() {
        let temp = canonical_project(std::env::temp_dir().to_str().unwrap()).unwrap();
        let scoped = temp.join(format!("ra-windows-scope-{}", Uuid::new_v4()));
        let project = scoped.join("project");
        std::fs::create_dir_all(&project).unwrap();
        let directory = canonical_project(project.to_str().unwrap()).unwrap();
        let canonical = directory.to_str().unwrap();
        assert!(!canonical.starts_with(r"\\?\"));
        assert!(project_in_scope(&directory, scoped.to_str().unwrap()));
        assert!(same_project(Some(&canonical.replace('\\', "/")), &directory, canonical));
        assert!(!project_in_scope(&directory, project.join("different").to_str().unwrap()));
        assert!(canonical_project(r"\\invalid.invalid\share").is_err());
        std::fs::remove_dir_all(scoped).unwrap();
    }
}
