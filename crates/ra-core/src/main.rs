mod capacity;
mod contract;
mod driver;
mod error;
mod storage;
mod wire;

use capacity::Capacity;
use error::{Error, Result};
use serde_json::{Value, json};
use std::{io, path::PathBuf, sync::{Arc, Mutex}};
use storage::{Control, Dispatch, DriverWork, Ledger, Submit};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use uuid::Uuid;
use wire::{Authority, Request, string};

const BUILD_COMMIT: &str = env!("RA_CORE_BUILD_COMMIT");
const MAX_FRAME: usize = 16 * 1024 * 1024;
const CAPABILITIES: &[&str] = &["get_task", "list_tasks", "operation_status", "cancel_task",
    "capacity_snapshot", "capacity_report", "dispatch_claim", "check_transition", "event_read", "retry_task", "reconcile"];

struct Core {
    ledger: Mutex<Ledger>,
    capacity: Mutex<Capacity>,
    dispatch_limit: u64,
    generation: String,
    driver: Option<driver::DriverHost>,
}

impl Core {
    async fn dispatch(&self, method: &str, params: &Value) -> Result<Value> {
        if method == "hello" {
            if !params["supported_versions"].as_array().is_some_and(|values| values.iter().any(|value| value.as_u64() == Some(1))) {
                return Err(Error::invalid("unsupported_schema_version"));
            }
            let capabilities = if self.driver.is_some() {
                CAPABILITIES.iter().copied().chain(["submit_task", "approve_task", "driver_checkpoint", "driver_execute", "driver_observe", "driver_report"]).collect::<Vec<_>>()
            } else { CAPABILITIES.to_vec() };
            let sqlite = self.ledger.lock().map_err(|_| Error::unavailable())?.settings().clone();
            return Ok(json!({"selected_version":1,"boot_generation":self.generation,
                "build_commit":BUILD_COMMIT,"capabilities":capabilities,"sqlite":sqlite}));
        }
        if let Some(action) = method.strip_prefix("host_journal_") {
            return self.ledger.lock().map_err(|_| Error::unavailable())?.host_journal(action,params);
        }
        if let Some(action) = method.strip_prefix("delivery_") {
            return self.ledger.lock().map_err(|_| Error::unavailable())?.delivery(action,params);
        }
        if let Some(action) = method.strip_prefix("workspace_") {
            return self.ledger.lock().map_err(|_| Error::unavailable())?.workspace(action,params);
        }
        if let Some(action) = method.strip_prefix("pwa_") {
            return self.ledger.lock().map_err(|_| Error::unavailable())?.pwa(action,params);
        }
        if let Some(action) = method.strip_prefix("peer_") {
            return self.ledger.lock().map_err(|_| Error::unavailable())?.peer(action,params);
        }
        if let Some(action) = method.strip_prefix("fusion_") {
            return self.ledger.lock().map_err(|_| Error::unavailable())?.fusion(action,params);
        }
        let access = Authority::read(method, params)?;
        if method == "check_transition" {
            contract::check_transition(wire::required(params,"entity")?, wire::required(params,"from")?, wire::required(params,"to")?)?;
            return Ok(json!({"allowed":true}));
        }
        if matches!(method,"submit_task"|"retry_task") { return self.submit(access, params).await; }
        if matches!(method, "cancel_task" | "approve_task") {
            return self.control(access, method, params).await;
        }
        if method == "get_task" {
            if params["observe"] == false {
                return self.ledger.lock().map_err(|_| Error::unavailable())?.get_task(access,params);
            }
            return self.observe(access, params).await;
        }
        if method == "reconcile" {
            let id = self.ledger.lock().map_err(|_| Error::unavailable())?.reconcile_subject(access, params)?;
            self.observe(access, &json!({"task_id": id})).await?;
            return self.ledger.lock().map_err(|_| Error::unavailable())?.reconciliation_receipt(access, params, &id);
        }
        if method == "driver_checkpoint" && self.driver.is_some() {
            let mut ledger = self.ledger.lock().map_err(|_| Error::unavailable())?;
            let capacity = self.capacity.lock().map_err(|_| Error::unavailable())?;
            let app = wire::required(params,"app")?;
            let session = format!("session:{}",wire::required(params,"thread_id")?);
            if capacity.dispatch_constraints()["occupied"].as_array().is_some_and(|occupied| {
                occupied.iter().any(|seat| seat[1] == app && seat[2] == session)
            }) { return Err(Error::invalid("native_session_claimed")); }
            ledger.check_external_session(app,wire::required(params,"thread_id")?)?;
            return ledger.checkpoint_driver(access, params);
        }
        if method.starts_with("driver_") {
            return self.driver_dispatch(access, method, params).await;
        }
        if matches!(method, "capacity_snapshot" | "capacity_report" | "dispatch_claim") {
            let ledger = self.ledger.lock().map_err(|_| Error::unavailable())?;
            let mut capacity = self.capacity.lock().map_err(|_| Error::unavailable())?;
            capacity.set_durable(ledger.occupied_dispatch_seats()?, ledger.shared_dispatch_seats()?);
            return match method {
                "capacity_snapshot" => Ok(capacity.snapshot(access.device_id,string(params, "app"))),
                "capacity_report" => capacity.report(access, params),
                "dispatch_claim" => capacity.claim(access, params),
                _ => unreachable!(),
            };
        }
        let mut ledger = self.ledger.lock().map_err(|_| Error::unavailable())?;
        match method {
            "list_tasks" => {
                let mut reply = ledger.list_tasks(access, params)?;
                if params["include_capacity"] == true {
                    let mut capacity = self.capacity.lock().map_err(|_| Error::unavailable())?;
                    capacity.set_durable(ledger.occupied_dispatch_seats()?, ledger.shared_dispatch_seats()?);
                    reply["capacity"] = capacity.snapshot(access.device_id,string(params, "app"))["capacity"].clone();
                }
                Ok(reply)
            }
            "operation_status" => ledger.operation_status(access, params),
            "receipt_binding" => ledger.receipt_binding(access,params),
            "event_read" => ledger.events(&self.generation, access, params),
            _ => Err(Error::invalid("method_not_found")),
        }
    }
    async fn control(&self, auth: Authority<'_>, method: &str, params: &Value) -> Result<Value> {
        let planned = self.ledger.lock().map_err(|_| Error::unavailable())?
            .prepare_control(auth, method, params, self.driver.is_some())?;
        match planned {
            Control::LocalCancel => self.ledger.lock().map_err(|_| Error::unavailable())?.cancel_queued(auth,params),
            Control::Replay(result) => Ok(result),
            Control::Dispatch(work) => {
                let driver = self.driver.as_ref().ok_or(Error::unavailable())?;
                let reply = driver.call("driver_execute", &work).await.ok();
                self.ledger.lock().map_err(|_| Error::unknown())?.finish_control(auth,params,&work,reply)
            }
        }
    }

    async fn submit(&self, auth: Authority<'_>, params: &Value) -> Result<Value> {
        let intent = {
            let mut ledger = self.ledger.lock().map_err(|_| Error::unavailable())?;
            if auth.action == "retry_task" {
                ledger.prepare_retry(auth,params,self.driver.is_some())?
            } else {
                if self.driver.is_none() { return Err(Error::unavailable()); }
                ledger.prepare_submit(auth,params)?
            }
        };
        match intent {
            Submit::Replay(receipt) => Ok(receipt),
            Submit::Prepared { task_id, queued } => {
                let work = self.claim(Some(&task_id))?;
                match work {
                    Some(work) => self.execute_submit(work).await,
                    None => Ok(queued),
                }
            }
        }
    }

    fn claim(&self, preferred: Option<&str>) -> Result<Option<Dispatch>> {
        let mut ledger = self.ledger.lock().map_err(|_| Error::unavailable())?;
        let capacity = self.capacity.lock().map_err(|_| Error::unavailable())?;
        let mut constraints = capacity.dispatch_constraints();
        constraints["shared"] = json!(ledger.shared_dispatch_seats()?);
        ledger.claim_dispatch(preferred,self.dispatch_limit,&constraints)
    }

    async fn execute_submit(&self, work: Dispatch) -> Result<Value> {
        let driver = self.driver.as_ref().ok_or(Error::unavailable())?;
        let auth = Authority::read(wire::required(&work.operation,"name")?, &work.intent)?;
        let reply = driver.call("driver_execute", &json!({
            "authority":auth.as_json(), "action":"submit_task", "operation_id":work.operation["id"],
            "task_id":work.task["task_id"], "attempt_id":work.operation["dispatch_attempt_id"],
            "arguments":work.intent["arguments"], "task":work.task, "held_sessions":work.held_sessions
        })).await.ok();
        self.ledger.lock().map_err(|_| Error::unknown())?.finish_submit(auth,&work.intent,&work.operation,reply)
    }

    async fn observe(&self, auth: Authority<'_>, params: &Value) -> Result<Value> {
        if let Some(driver) = self.driver.as_ref() {
            let request = self.ledger.lock().map_err(|_| Error::unavailable())?.observation_request(auth, params)?;
            if let Some(request) = request {
                if let Ok(observation) = driver.call("driver_observe", &request).await {
                    self.ledger.lock().map_err(|_| Error::unavailable())?.record_observation(auth,&request["task"],&observation)?;
                }
            }
        }
        self.ledger.lock().map_err(|_| Error::unavailable())?.get_task(auth,params)
    }

    async fn driver_dispatch(&self, auth: Authority<'_>, method: &str, params: &Value) -> Result<Value> {
        let driver = self.driver.as_ref().ok_or(Error::unavailable())?;
        let work = self.ledger.lock().map_err(|_| Error::unavailable())?.driver_work(auth, method, params)?;
        match work {
            DriverWork::Observe => driver.call("driver_observe", params).await,
            DriverWork::Execute => driver.call("driver_execute", params).await,
            DriverWork::Report => {
                driver.call("driver_report", params).await?;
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
            match core.claim(None) {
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
            let next = core.ledger.lock().map_err(|_| Error::unavailable())
                .and_then(|ledger| ledger.next_dispatch_observation(cursor));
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
                let action = string(&request["authority"], "action").unwrap_or_default();
                if let Ok(authority) = Authority::read(action, &request) {
                    if let Err(error) = core.observe(authority,&request).await {
                        eprintln!("task observation: {error}");
                    }
                }
                id
            });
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
async fn serve(file: PathBuf, core: Arc<Core>) -> io::Result<()> {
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
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            _ = &mut shutdown => break,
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
async fn serve(pipe: PathBuf, core: Arc<Core>) -> io::Result<()> {
    use tokio::net::windows::named_pipe::ServerOptions;
    let mut server = ServerOptions::new().first_pipe_instance(true).reject_remote_clients(true).create(&pipe)?;
    start_workers(&core);
    loop {
        server.connect().await?;
        let next = ServerOptions::new().reject_remote_clients(true).create(&pipe)?;
        let core = Arc::clone(&core);
        tokio::spawn(async move { let _ = connection(server, core).await; });
        server = next;
    }
}

#[derive(Debug)]
struct Options {
    database: PathBuf,
    socket: PathBuf,
    driver_socket: Option<PathBuf>,
    capacity: u64,
}

fn options() -> std::result::Result<Options, Box<dyn std::error::Error>> {
    let mut args = std::env::args_os().skip(1);
    let mut database = None;
    let mut socket = None;
    let mut driver_socket = None;
    let mut capacity = 3;
    while let Some(flag) = args.next() {
        let value = args.next().ok_or("missing option value")?;
        match flag.to_str() {
            Some("--database") if database.is_none() => database = Some(PathBuf::from(value)),
            Some("--expected-build-commit") if value != BUILD_COMMIT => {
                return Err(format!("rust_core_build_commit_mismatch: expected {}, binary {BUILD_COMMIT}", value.to_string_lossy()).into());
            }
            Some("--expected-build-commit") => {}
            Some("--socket") if socket.is_none() => socket = Some(PathBuf::from(value)),
            Some("--driver-socket") if driver_socket.is_none() => driver_socket = Some(PathBuf::from(value)),
            Some("--capacity") => {
                capacity = value.to_str().ok_or("invalid capacity")?.parse()?;
                if !(1..=100).contains(&capacity) { return Err("invalid capacity".into()); }
            }
            _ => return Err("unsupported command-line option".into()),
        }
    }
    Ok(Options { database: database.ok_or("missing --database")?, socket: socket.ok_or("missing --socket")?, driver_socket, capacity })
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    if std::env::args_os().skip(1).eq([std::ffi::OsString::from("--build-commit")]) {
        println!("{BUILD_COMMIT}");
        return Ok(());
    }
    let config = options()?;
    let mut ledger = Ledger::open(&config.database)?;
    ledger.recover_workspace(wire::timestamp() as i64)?;
    if config.driver_socket.is_some() {
        ledger.recover_pending_dispatches()?;
    }
    let core = Arc::new(Core { ledger: Mutex::new(ledger),
        dispatch_limit: config.capacity, capacity: Mutex::new(Capacity::new(config.capacity)), generation: Uuid::new_v4().to_string(), driver: config.driver_socket.map(driver::DriverHost::new) });
    serve(config.socket, core).await?;
    Ok(())
}
