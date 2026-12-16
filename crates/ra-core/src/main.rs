mod capacity;
mod contract;
mod driver;
mod driver_catalog;
mod health;
mod error;
mod isolation_git;
mod storage;
mod mail_runtime;
mod stdio;
mod wire;

use capacity::Capacity;
use error::{Error, Result};
use serde_json::{Value, json};
use std::{io, path::PathBuf, sync::{Arc, Mutex}};
use storage::{Control, Dispatch, DriverWork, Ledger, Submit};
use tokio::io::{AsyncBufRead, AsyncBufReadExt};
#[cfg(unix)]
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use uuid::Uuid;
use wire::{Authority, Request, string};

const BUILD_COMMIT: &str = env!("RA_CORE_BUILD_COMMIT");
const RELEASE_MANIFEST_SHA256: Option<&str> = option_env!("RA_CORE_RELEASE_MANIFEST_SHA256");
const WRITER_BUSY_EXIT: i32 = 73;
const MAX_FRAME: usize = 16 * 1024 * 1024;
const CAPABILITIES: &[&str] = &["get_task", "list_tasks", "operation_status", "cancel_task",
    "capacity_snapshot", "capacity_report", "dispatch_claim", "check_transition", "event_read", "retry_task", "reconcile"];

struct Core {
    ledger: Arc<tokio::sync::Mutex<Ledger>>,
    reader: Arc<tokio::sync::Mutex<Ledger>>,
    sqlite_settings: Value,
    capacity: Mutex<Capacity>,
    dispatch_limit: u64,
    fusion_worker_limit: u64,
    driver_phase_fences: bool,
    cancel_confirmation_ms: u64,
    generation: String,
    driver: Option<driver::DriverHost>,
}

impl Core {
    async fn with_ledger<T: Send + 'static>(
        self: &Arc<Self>, read_only: bool,
        run: impl FnOnce(&Self, &mut Ledger) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let core = Arc::clone(self);
        let executor = if read_only { &self.reader } else { &self.ledger };
        let mut ledger = Arc::clone(executor).lock_owned().await;
        tokio::task::spawn_blocking(move || run(&core, &mut ledger))
            .await.map_err(|_| Error::unavailable())?
    }

    async fn dispatch(self: &Arc<Self>, method: &str, params: &Value) -> Result<Value> {
        if method == "hello" {
            if !params["supported_versions"].as_array().is_some_and(|values| values.iter().any(|value| value.as_u64() == Some(1))) {
                return Err(Error::invalid("unsupported_schema_version"));
            }
            let capabilities = if self.driver.is_some() {
                CAPABILITIES.iter().copied().chain(["submit_task", "approve_task", "driver_checkpoint", "driver_execute", "driver_observe", "driver_report"]).collect::<Vec<_>>()
            } else { CAPABILITIES.to_vec() };
            let sqlite = &self.sqlite_settings;
            return Ok(json!({"selected_version":1,"boot_generation":self.generation,
                "build_commit":BUILD_COMMIT,"release_manifest_sha256":RELEASE_MANIFEST_SHA256,"capabilities":capabilities,"sqlite":sqlite}));
        }
        if matches!(method, "submit_task" | "retry_task") {
            return self.submit(params.clone(), method.to_owned()).await;
        }
        if matches!(method, "cancel_task" | "approve_task") {
            return self.control(method.to_owned(), params.clone()).await;
        }
        if method == "fusion_health_sample" {
            let input = params.clone();
            let effect = self.with_ledger(false, move |_, ledger| ledger.fusion_health_sample(&input)).await?;
            if let Some(nudge) = effect { self.deliver_health_nudge(nudge); }
            return Ok(json!({"observed":true}));
        }
        if method == "settle_task_occupancy" {
            return self.check_task_occupancy(params.clone(), false).await
                .map(|value| value.unwrap_or(Value::Null));
        }
        if method == "get_task" && params["observe"] != false {
            return self.observe(params.clone()).await;
        }
        if method == "operation_status" {
            self.observe_approval(params).await?;
        }
        if method == "reconcile" {
            let original = params.clone();
            let id = self.with_ledger(true, move |_, ledger| {
                let access = Authority::read("reconcile", &original)?;
                ledger.reconcile_subject(access, &original)
            }).await?;
            self.observe(json!({"task_id":id, "authority":params["authority"]})).await?;
            if let Some(operation_id) = string(params, "operation_id") {
                self.observe_approval(&json!({"operation_id":operation_id, "authority":params["authority"]})).await?;
            }
            let original = params.clone();
            return self.with_ledger(false, move |_, ledger| {
                ledger.reconciliation_receipt(Authority::read("reconcile", &original)?, &original, &id)
            }).await;
        }
        if method.starts_with("driver_") && method != "driver_checkpoint" {
            return self.driver_dispatch(method.to_owned(), params.clone()).await;
        }
        if method == "mail_wait" { return mail_runtime::wait(self, params).await; }
        let method = method.to_owned();
        let params = params.clone();
        let read_only = matches!(method.as_str(), "get_task" | "list_tasks" | "capacity_snapshot"
            | "operation_status" | "receipt_binding" | "event_read" | "check_transition" | "list_task_occupancy"
            | "worker_mail_authority" | "native_mail_authority" | "mail_peek" | "mail_status" | "document_snapshot" | "operation_scan_external" | "external_send_replay"
            | "grant_activations" | "grant_work" | "resolve_task_project");
        self.with_ledger(read_only, move |core, ledger| core.dispatch_local(ledger, &method, &params)).await
    }

    fn dispatch_local(&self, ledger: &mut Ledger, method: &str, params: &Value) -> Result<Value> {
        if matches!(method, "worker_mail_authority" | "worker_mail") { return ledger.worker_mail(method, params); }
        if method == "native_mail_authority" { return ledger.native_mail_authority(params); }
        if method == "fusion_mail" { return ledger.fusion_mail(params); }
        if method == "native_mail" { return ledger.native_mail(params); }
        if let Some(action) = method.strip_prefix("host_journal_") { return ledger.host_journal(action,params); }
        if let Some(action) = method.strip_prefix("delivery_") { return ledger.delivery(action,params); }
        if let Some(action) = method.strip_prefix("grant_") { return ledger.grants(action,params); }
        if let Some(action) = method.strip_prefix("external_send_") { return ledger.external_send(action,params); }
        if method == "operation_scan_external" { return ledger.scan_external_operations(params); }
        if method == "work_gate_pending" { return ledger.work_gate_pending(params); }
        if method == "document_snapshot" { return ledger.document_snapshot(params); }
        if method == "document_commit" { return ledger.document_commit(params,self.fusion_worker_limit); }
        if method == "fusion_worker_result_internal" { return ledger.fusion_worker_result(params); }
        let access = Authority::read(method, params)?;
        if matches!(method, "mail_peek" | "mail_status" | "mail_send" | "mail_read" | "mail_ack") {
            return ledger.mail(access, params);
        }
        if matches!(method, "worker_result" | "task_abandon") { return ledger.worker_result_action(access, params); }
        if matches!(method, "lease_file" | "release_file") {
            return ledger.isolated_file_lease(access, params);
        }
        if method == "resolve_task_project" {
            return storage::resolve_task_project(wire::required(params,"project_path")?,
                access.workspace_scope.ok_or(Error::invalid("invalid_authority"))?);
        }
        if matches!(method,"gate_create"|"gate_resolve"|"gate_status") {
            return ledger.gate(access, params);
        }
        if method == "check_transition" {
            contract::check_transition(wire::required(params,"entity")?, wire::required(params,"from")?, wire::required(params,"to")?)?;
            return Ok(json!({"allowed":true}));
        }
        if method == "get_task" { return ledger.get_task(access, params); }
        if method == "driver_checkpoint" && self.driver.is_some() {
            if params.get("approval").is_some() {
                return ledger.checkpoint_approval(access, params);
            }
            if params["phase"] == "creating" {
                return ledger.checkpoint_driver(access, params);
            }
            let constraints = self.capacity.lock().map_err(|_| Error::unavailable())?.dispatch_constraints();
            let app = wire::required(params,"app")?;
            let session = format!("session:{}",wire::required(params,"thread_id")?);
            if constraints["occupied"].as_array().is_some_and(|occupied| {
                occupied.iter().any(|seat| seat[1] == app && seat[2] == session)
            }) { return Err(Error::invalid("native_session_claimed")); }
            ledger.check_external_session(app,wire::required(params,"thread_id")?)?;
            return ledger.checkpoint_driver(access, params);
        }
        if matches!(method, "capacity_snapshot" | "capacity_report" | "dispatch_claim") {
            let occupied = ledger.occupied_dispatch_seats(access)?;
            let shared = ledger.shared_dispatch_seats()?;
            let mut capacity = self.capacity.lock().map_err(|_| Error::unavailable())?;
            let visible = capacity.set_durable(occupied, shared);
            return match method {
                "capacity_snapshot" if params["host_view"] == true =>
                {
                    let app = string(params, "app");
                    let mut snapshot = capacity.host_snapshot(access.device_id, app, &visible);
                    drop(capacity);
                    if params["include_inference"] == true {
                        snapshot["inference"] = ledger.recent_inference(access, app)?;
                    }
                    Ok(snapshot)
                }
                "capacity_snapshot" => Ok(capacity.snapshot(access.device_id,string(params, "app"))),
                "capacity_report" => capacity.report(access, params),
                "dispatch_claim" => capacity.claim(access, params),
                _ => unreachable!(),
            };
        }
        match method {
            "list_tasks" => {
                let mut reply = ledger.list_tasks(access, params)?;
                if params["include_capacity"] == true {
                    let occupied = ledger.occupied_dispatch_seats(access)?;
                    let shared = ledger.shared_dispatch_seats()?;
                    let mut capacity = self.capacity.lock().map_err(|_| Error::unavailable())?;
                    let visible = capacity.set_durable(occupied, shared);
                    let app = string(params, "app");
                    let snapshot = if params["mcp_v3"] == true { capacity.host_snapshot(access.device_id, app, &visible) }
                        else { capacity.snapshot(access.device_id, app) };
                    reply["capacity"] = snapshot["capacity"].clone();
                }
                Ok(reply)
            }
            "operation_status" => ledger.operation_status(access, params),
            "list_task_occupancy" => ledger.list_task_occupancy(access, params),
            "receipt_binding" => ledger.receipt_binding(access,params),
            "reject_public_write" => ledger.reject_public_write(access, params),
            "event_read" => ledger.events(&self.generation, access, params),
            _ => Err(Error::invalid("method_not_found")),
        }
    }
    async fn control(self: &Arc<Self>, method: String, params: Value) -> Result<Value> {
        let before = params.clone();
        let planned = self.with_ledger(false, move |core, ledger| {
            let auth = Authority::read(&method, &before)?;
            let planned = ledger.prepare_control(auth, &method, &before, core.driver.is_some(), core.cancel_confirmation_ms)?;
            match planned {
                Control::LocalCancel => Ok(Control::Replay(ledger.cancel_queued(auth, &before)?)),
                _ => Ok(planned),
            }
        }).await?;
        match planned {
            Control::Replay(result) => Ok(result),
            Control::LocalCancel => unreachable!(),
            Control::Dispatch(work) => {
                let driver = self.driver.as_ref().ok_or(Error::unavailable())?;
                let reply = driver.call("driver_execute", &work).await.ok();
                self.with_ledger(false, move |_, ledger| {
                    let method = wire::required(&params["authority"], "action")?;
                    ledger.finish_control(Authority::read(method, &params)?, &params, &work, reply)
                }).await
            }
        }
    }

    async fn submit(self: &Arc<Self>, params: Value, method: String) -> Result<Value> {
        let (intent, work) = self.with_ledger(false, move |core, ledger| {
            let auth = Authority::read(&method, &params)?;
            let intent = if method == "retry_task" {
                ledger.prepare_retry(auth, &params, core.driver.is_some())?
            } else if core.driver.is_some() {
                ledger.prepare_submit(auth, &params)?
            } else {
                return Err(Error::unavailable());
            };
            // Claim the just-admitted task on the same writer turn, before
            // the background scheduler can independently claim the same ID.
            let work = match &intent {
                Submit::Prepared { task_id, .. } => core.claim_on_writer(ledger, Some(task_id))?,
                Submit::Replay(_) => None,
            };
            Ok((intent, work))
        }).await?;
        match (intent, work) {
            (_, Some(work)) => self.execute_submit(work).await,
            (Submit::Replay(receipt), None) => Ok(receipt),
            (Submit::Prepared { queued, .. }, None) => Ok(queued),
        }
    }

    fn claim_on_writer(&self, ledger: &mut Ledger, preferred: Option<&str>) -> Result<Option<Dispatch>> {
        let mut constraints = self.capacity.lock().map_err(|_| Error::unavailable())?.dispatch_constraints();
        constraints["shared"] = json!(ledger.shared_dispatch_seats()?);
        ledger.claim_dispatch(preferred, self.dispatch_limit, &constraints, self.driver_phase_fences)
    }

    async fn claim(self: &Arc<Self>, preferred: Option<String>) -> Result<Option<Dispatch>> {
        self.with_ledger(false, move |core, ledger| core.claim_on_writer(ledger, preferred.as_deref())).await
    }

    async fn execute_submit(self: &Arc<Self>, work: Dispatch) -> Result<Value> {
        let driver = self.driver.as_ref().ok_or(Error::unavailable())?;
        let auth = Authority::read(wire::required(&work.operation,"name")?, &work.intent)?;
        let mut arguments = work.intent["arguments"].clone();
        if let Some(prompt) = work.task.get("native_prompt") {
            arguments["prompt"] = prompt.clone();
        }
        let reply = driver.call("driver_execute", &json!({
            "authority":auth.as_json(), "action":"submit_task", "operation_id":work.operation["id"],
            "task_id":work.task["task_id"], "attempt_id":work.operation["dispatch_attempt_id"],
            "arguments":arguments, "task":work.task, "held_sessions":work.held_sessions
        })).await.ok();
        self.with_ledger(false, move |_, ledger| {
            let auth = Authority::read(wire::required(&work.operation, "name")?, &work.intent)?;
            ledger.finish_submit(auth, &work.intent, &work.operation, reply)
        }).await
    }

    async fn check_task_occupancy(self: &Arc<Self>, params: Value, automatic: bool) -> Result<Option<Value>> {
        let before = params.clone();
        let (prior, request) = self.with_ledger(true, move |_, ledger| {
            if !automatic {
                let auth = Authority::read("settle_task_occupancy", &before)?;
                if let Some(prior) = ledger.occupancy_replay(auth,&before)? { return Ok((Some(prior),None)); }
            }
            Ok((None,ledger.occupancy_request(wire::required(&before,"task_id")?,automatic)?))
        }).await?;
        if prior.is_some() { return Ok(prior); }
        let observed = match (&self.driver, &request) {
            (Some(driver),Some(request)) => driver.call("driver_observe",request).await.unwrap_or(Value::Null),
            _ => Value::Null,
        };
        let result = self.with_ledger(false, move |_, ledger| {
            let actor = if automatic { None } else { Some(Authority::read("settle_task_occupancy",&params)?) };
            ledger.settle_task_occupancy(actor,&params,request.as_ref(),&observed)
        }).await?;
        if !automatic { return Ok(result); }
        if let Some(nudge) = result { self.deliver_health_nudge(nudge); }
        Ok(None)
    }

    async fn observe(self: &Arc<Self>, params: Value) -> Result<Value> {
        if let Some(driver) = self.driver.as_ref() {
            let input = params.clone();
            let request = self.with_ledger(true, move |_, ledger| {
                let method = wire::required(&input["authority"], "action")?;
                ledger.observation_request(Authority::read(method, &input)?, &input)
            }).await?;
            if let Some(request) = request {
                let observation = driver.call("driver_observe", &request).await;
                if observation.is_ok() || request["task"]["rust_recovery_pending"] == true {
                    let observation = match observation {
                        Ok(row) if row["exact"] == true || row.get("task_id").is_some() => row,
                        _ => json!({"task_id":request["task_id"],"exact":false}),
                    };
                    let input = params.clone();
                    self.with_ledger(false, move |_, ledger| {
                        let method = wire::required(&input["authority"], "action")?;
                        // Checkpointed sends can be withdrawn before a native message exists.
                        if observation["occupancy"] == "queue_cancelled" && request["task"]["native_queued"] == true {
                            ledger.settle_task_occupancy(None, &input, Some(&request), &observation)?;
                            return Ok(());
                        }
                        ledger.record_observation(Authority::read(method, &input)?, &request["task"], &observation)
                    }).await?;
                }
            }
        }
        self.with_ledger(true, move |_, ledger| {
            let method = wire::required(&params["authority"], "action")?;
            ledger.get_task(Authority::read(method, &params)?, &params)
        }).await
    }

    async fn observe_approval(self: &Arc<Self>, params: &Value) -> Result<()> {
        let Some(driver) = self.driver.as_ref() else { return Ok(()); };
        let input = params.clone();
        let request = self.with_ledger(true, move |_, ledger| {
            let method = wire::required(&input["authority"], "action")?;
            ledger.approval_observation_request(Authority::read(method, &input)?, &input)
        }).await?;
        let Some(request) = request else { return Ok(()); };
        if let Ok(observation) = driver.call("driver_observe", &request).await {
            self.with_ledger(false, move |_, ledger| {
                let method = wire::required(&request["authority"], "action")?;
                ledger.record_approval_observation(Authority::read(method, &request)?, &request, &observation)
            }).await?;
        }
        Ok(())
    }

    async fn driver_dispatch(self: &Arc<Self>, method: String, params: Value) -> Result<Value> {
        let driver = self.driver.as_ref().ok_or(Error::unavailable())?;
        if params.get("occupancy_check").is_some() { return Err(Error::invalid("invalid_driver_request")); }
        let input = params.clone();
        let work = self.with_ledger(false, move |_, ledger| {
            ledger.driver_work(Authority::read(&method, &input)?, &method, &input)
        }).await?;
        match work {
            DriverWork::Observe => driver.call("driver_observe", &params).await,
            DriverWork::Execute => driver.call("driver_execute", &params).await,
            DriverWork::Report => {
                driver.call("driver_report", &params).await?;
                Ok(json!({"observation_id": params["observation_id"], "recorded":true, "duplicate":false}))
            }
            DriverWork::Duplicate => {
                Ok(json!({"observation_id": params["observation_id"], "recorded":false, "duplicate":true}))
            }
        }
    }

}

fn start_workers(core: &Arc<Core>) {
    if core.driver.is_some() {
        tokio::spawn(dispatch_worker(Arc::clone(core)));
        tokio::spawn(observation_worker(Arc::clone(core)));
        tokio::spawn(mail_runtime::wake_worker(Arc::clone(core)));
        tokio::spawn(isolation_merge_worker(Arc::clone(core)));
    }
}

async fn isolation_merge_worker(core: Arc<Core>) {
    let mut tick = tokio::time::interval(std::time::Duration::from_millis(500));
    loop {
        tick.tick().await;
        let task = match core.with_ledger(false, |_, ledger| ledger.claim_isolation_merge()).await {
            Ok(Some(task)) => task,
            Ok(None) => continue,
            Err(error) => {
                eprintln!("ra-core isolation claim: {error}");
                continue;
            }
        };
        let Some(driver) = core.driver.as_ref() else { continue; };
        let authorization = json!({"authority":task["isolated_workspace"]["authority"], "task":task});
        let authorize = || async {
            match driver.call("driver_isolation_authorize", &authorization).await {
                Ok(reply) if reply["authorized"] == true => Ok(()),
                Ok(_) => Err("Isolation merge authorization revoked".to_owned()),
                Err(_) => Err("Isolation merge authorization could not be verified".to_owned()),
            }
        };
        let checks = async {
            authorize().await?;
            let claimed = task.clone();
            let checked = tokio::task::spawn_blocking(move || storage::check_merge(&claimed)).await
                .map_err(|_| "Isolation check interrupted".to_owned())??;
            authorize().await?;
            Ok::<_, String>(checked)
        }.await;
        let result = match checks {
            Err(error) => Some(Err(error)),
            Ok(checked) => {
                let claimed = task.clone();
                tokio::task::spawn_blocking(move || storage::apply_merge(&claimed, checked)).await.ok()
            }
        };
        if let Err(error) = core.with_ledger(false, move |_, ledger| ledger.finish_isolation_merge(&task,result)).await {
            eprintln!("ra-core isolation receipt: {error}");
        }
    }
}

async fn dispatch_worker(core: Arc<Core>) {
    let mut tick = tokio::time::interval(std::time::Duration::from_millis(200));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut running = tokio::task::JoinSet::new();
    loop {
        tick.tick().await;
        while let Some(result) = running.try_join_next() {
            if let Err(error) = result { eprintln!("dispatch worker: {error}"); }
        }
        while running.len() < 16 {
            match core.claim(None).await {
                Ok(Some(work)) => {
                    let core = Arc::clone(&core);
                    running.spawn(async move {
                        if let Err(error) = core.execute_submit(work).await {
                            eprintln!("queued dispatch: {error}");
                        }
                    });
                }
                Ok(None) => break,
                Err(error) => {
                    eprintln!("claim dispatch: {error}");
                    break;
                }
            };
        }
    }
}

async fn observation_worker(core: Arc<Core>) {
    let mut tick = tokio::time::interval_at(
        tokio::time::Instant::now() + std::time::Duration::from_secs(1),
        std::time::Duration::from_secs(1)
    );
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut cursor = 0;
    let mut running = tokio::task::JoinSet::new();
    let mut active = std::collections::HashSet::new();
    loop {
        tick.tick().await;
        while let Some(result) = running.try_join_next() {
            match result {
                Ok(task_id) => { active.remove(&task_id); }
                Err(error) => {
                    eprintln!("observation worker: {error}");
                    active.clear();
                }
            }
        }
        for _ in 0..(8usize.saturating_sub(running.len())) {
            let next = core.with_ledger(true, move |_, ledger| ledger.next_dispatch_observation(cursor)).await;
            let (rowid, request) = match next {
                Ok(Some(row)) => row,
                Ok(None) => { cursor = 0; break; }
                Err(error) => { eprintln!("select observation: {error}"); break; }
            };
            cursor = rowid;
            let Some(id) = string(&request,"task_id").map(str::to_owned) else { continue; };
            if !active.insert(id.clone()) { continue; }
            let core = Arc::clone(&core);
            running.spawn(async move {
                let observation = if request["state"] == "UNKNOWN"
                    || request["needs_receipt"] == true && request["authority"].is_object() {
                    core.observe(request).await.map(|_| ())
                } else {
                    core.check_task_occupancy(request,true).await.map(|_| ())
                };
                if let Err(error) = observation { eprintln!("task observation: {error}"); }
                id
            });
        }
        if let Err(error) = core.with_ledger(false, |_, ledger| ledger.expire_cancel_deadlines()).await {
            eprintln!("expire cancel deadlines: {error}");
        }
    }
}

async fn read_frame<R: AsyncBufRead + Unpin>(reader: &mut R, bytes: &mut Vec<u8>) -> io::Result<bool> {
    bytes.clear();
    loop {
        let chunk = reader.fill_buf().await?;
        if chunk.is_empty() { return Ok(false); }
        let newline = chunk.iter().position(|byte| *byte == b'\n');
        let take = newline.map_or(chunk.len(), |n| n + 1);
        if bytes.len() + take > MAX_FRAME {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "NDJSON frame is too large"));
        }
        bytes.extend_from_slice(&chunk[..take]);
        reader.consume(take);
        if newline.is_some() { return Ok(true); }
    }
}

#[cfg(unix)]
async fn connection<S: AsyncRead + AsyncWrite + Unpin>(stream: S, core: Arc<Core>) -> io::Result<()> {
    let (read, mut write) = tokio::io::split(stream);
    let mut reader = BufReader::new(read);
    let mut bytes = Vec::new();
    let mut negotiated = false;
    while read_frame(&mut reader, &mut bytes).await? {
        let request: serde_json::Result<Request> = serde_json::from_slice(&bytes);
        let response = match request {
            Err(_) => json!({"id":null, "schema_version":1, "error":Error::invalid("invalid_request")}),
            Ok(req) => {
                let mut result = json!({"id": req.id, "schema_version":1});
                let reply = if req.id.is_empty() {
                    Err(Error::invalid("invalid_request"))
                } else if req.schema_version != 1 {
                    Err(Error::invalid("unsupported_schema_version"))
                } else if !negotiated && req.method != "hello" {
                    Err(Error::invalid("hello_required"))
                } else {
                    core.dispatch(&req.method, &req.params).await
                };
                match reply {
                    Ok(payload) => {
                        if req.method == "hello" { negotiated = true; }
                        result["result"] = payload;
                    }
                    Err(error) => result["error"] = json!(error),
                }
                result
            }
        };
        let mut line = serde_json::to_vec(&response)?;
        line.push(b'\n');
        write.write_all(&line).await?;
    }
    Ok(())
}

#[cfg(unix)]
async fn serve(file: PathBuf, core: Arc<Core>, parent_pid: Option<u32>) -> io::Result<()> {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    use tokio::net::{UnixListener, UnixStream};
    let directory = file.parent().ok_or(io::ErrorKind::InvalidInput)?;
    if std::fs::metadata(directory)?.permissions().mode() & 0o077 != 0 {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "socket directory must be private"));
    }
    if let Ok(metadata) = std::fs::symlink_metadata(&file) {
        if !metadata.file_type().is_socket() {
            return Err(io::Error::new(io::ErrorKind::AlreadyExists, "socket path is occupied"));
        }
        match UnixStream::connect(&file).await {
            Ok(_) => return Err(io::Error::new(io::ErrorKind::AddrInUse, "socket is active")),
            Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => std::fs::remove_file(&file)?,
            Err(error) => return Err(error),
        }
    }
    let listener = UnixListener::bind(&file)?;
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600))?;
    start_workers(&core);
    let shutdown = tokio::signal::ctrl_c();
    let parent_gone = async {
        let Some(parent_pid) = parent_pid else { return std::future::pending::<()>().await; };
        loop {
            // SAFETY: getppid reads process metadata and has no arguments.
            if unsafe { libc::getppid() } as u32 != parent_pid { break; }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    };
    tokio::pin!(shutdown, parent_gone);
    loop {
        tokio::select! {
            _ = &mut shutdown => break,
            _ = &mut parent_gone => break,
            peer = listener.accept() => {
                let (stream, _) = peer?;
                let core = Arc::clone(&core);
                tokio::spawn(async move { let _ = connection(stream, core).await; });
            }
        }
    }
    drop(listener);
    std::fs::remove_file(file)
}

#[cfg(windows)]
async fn serve(_pipe: PathBuf, _core: Arc<Core>, _parent_pid: Option<u32>) -> io::Result<()> {
    Err(io::Error::new(io::ErrorKind::PermissionDenied, "Windows core requires inherited stdio"))
}

#[derive(Debug)]
struct Options {
    database: PathBuf,
    driver_catalog: String,
    socket: Option<PathBuf>,
    stdio: bool,
    driver_socket: Option<PathBuf>,
    parent_pid: Option<u32>,
    driver_phase_fences: bool,
    cancel_confirmation_ms: u64,
    capacity: u64,
    fusion_worker_limit: u64,
}

fn options() -> std::result::Result<Options, Box<dyn std::error::Error>> {
    let mut args = std::env::args_os().skip(1);
    let mut database = None;
    let mut driver_catalog = None;
    let mut socket = None;
    let mut driver_socket = None;
    let mut parent_pid = None;
    let mut driver_phase_fences = false;
    let mut cancel_confirmation_ms = 10_000;
    let mut capacity = 3;
    let mut fusion_worker_limit = 3;
    let mut stdio = false;
    while let Some(flag) = args.next() {
        let value = args.next().ok_or("missing option value")?;
        match flag.to_str() {
            Some("--database") if database.is_none() => database = Some(PathBuf::from(value)),
            Some("--expected-build-commit") if value != BUILD_COMMIT => {
                return Err(format!("rust_core_build_commit_mismatch: expected {}, binary {BUILD_COMMIT}", value.to_string_lossy()).into());
            }
            Some("--expected-build-commit") => {}
            Some("--driver-catalog") if driver_catalog.is_none() => {
                driver_catalog = Some(value.into_string().map_err(|_| "invalid driver catalog encoding")?);
            }
            Some("--socket") if socket.is_none() => socket = Some(PathBuf::from(value)),
            Some("--driver-socket") if driver_socket.is_none() => driver_socket = Some(PathBuf::from(value)),
            Some("--transport") if value == "stdio" => stdio = true,
            Some("--driver-phase-fences") if value == "required" => driver_phase_fences = true,
            Some("--cancel-confirmation-ms") => {
                cancel_confirmation_ms = value.to_str().ok_or("invalid cancel confirmation interval")?.parse()?;
                if !(1..=i32::MAX as u64).contains(&cancel_confirmation_ms) {
                    return Err("invalid cancel confirmation interval".into());
                }
            }
            Some("--parent-pid") if cfg!(unix) && parent_pid.is_none() => {
                let pid = value.to_str().ok_or("invalid parent pid")?.parse::<u32>()?;
                if pid == 0 { return Err("invalid parent pid".into()); }
                parent_pid = Some(pid);
            }
            Some("--capacity") => {
                capacity = value.to_str().ok_or("invalid capacity")?.parse()?;
                if !(1..=100).contains(&capacity) { return Err("invalid capacity".into()); }
            }
            Some("--fusion-worker-capacity") => {
                fusion_worker_limit = value.to_str().ok_or("invalid Fusion Worker capacity")?.parse()?;
                if !(1..=100).contains(&fusion_worker_limit) { return Err("invalid Fusion Worker capacity".into()); }
            }
            _ => return Err("unsupported command-line option".into()),
        }
    }
    if cfg!(windows) && !stdio { return Err("Windows core requires inherited stdio".into()); }
    if stdio && (socket.is_some() || driver_socket.is_some() || parent_pid.is_some()) || !stdio && socket.is_none() {
        return Err("provide socket paths or select stdio transport".into());
    }
    Ok(Options { database: database.ok_or("missing --database")?, driver_catalog: driver_catalog.unwrap_or_else(|| "[]".to_owned()), socket, stdio, driver_socket, capacity, fusion_worker_limit, parent_pid, driver_phase_fences, cancel_confirmation_ms })
}

#[cfg(target_os = "linux")]
fn bind_parent_lifetime(parent_pid: Option<u32>) -> io::Result<()> {
    let Some(parent_pid) = parent_pid else { return Ok(()); };
    // SAFETY: prctl takes an integer signal and does not retain memory.
    if unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM, 0, 0, 0) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: getppid reads process metadata and has no arguments.
    if unsafe { libc::getppid() } as u32 != parent_pid {
        return Err(io::Error::new(io::ErrorKind::BrokenPipe, "core parent exited"));
    }
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    if std::env::args_os().skip(1).eq([std::ffi::OsString::from("--build-commit")]) {
        println!("{BUILD_COMMIT}");
        return Ok(());
    }
    if std::env::args_os().skip(1).eq([std::ffi::OsString::from("--release-manifest-sha256")]) {
        println!("{}", RELEASE_MANIFEST_SHA256.unwrap_or_default());
        return Ok(());
    }
    let config = options()?;
    driver_catalog::install(&config.driver_catalog)?;
    #[cfg(target_os = "linux")]
    bind_parent_lifetime(config.parent_pid)?;
    let _writer = match storage::acquire_writer(&config.database) {
        Ok(handle) => handle,
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
            eprintln!("kernel_data_directory_already_in_use");
            std::process::exit(WRITER_BUSY_EXIT);
        }
        Err(error) => return Err(error.into()),
    };
    let mut ledger = Ledger::open(&config.database)?;
    if config.stdio || config.driver_socket.is_some() {
        ledger.recover_pending_dispatches()?;
    }
    let reader = Ledger::open_reader(&config.database)?;
    let sqlite_settings = ledger.settings().clone();
    let stdio = config.stdio.then(stdio::DriverPort::new);
    let driver = match &stdio {
        Some((port, _)) => Some(driver::DriverHost::Stdio(Arc::clone(port))),
        None => config.driver_socket.map(driver::DriverHost::new),
    };
    let core = Arc::new(Core { ledger: Arc::new(tokio::sync::Mutex::new(ledger)),
        reader: Arc::new(tokio::sync::Mutex::new(reader)), sqlite_settings,
        dispatch_limit: config.capacity, fusion_worker_limit: config.fusion_worker_limit, driver_phase_fences: config.driver_phase_fences,
        cancel_confirmation_ms: config.cancel_confirmation_ms, capacity: Mutex::new(Capacity::new(config.capacity, config.fusion_worker_limit)),
        generation: Uuid::new_v4().to_string(), driver });
    if let Some((port, frames)) = stdio {
        stdio::serve(core, port, frames).await?;
    } else {
        serve(config.socket.expect("validated socket option"), core, config.parent_pid).await?;
    }
    Ok(())
}
