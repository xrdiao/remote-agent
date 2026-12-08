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
use storage::{Control, DriverWork, Ledger, Submit};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use uuid::Uuid;
use wire::{Authority, Request, string};

const MAX_FRAME: usize = 256 * 1024;
const CAPABILITIES: &[&str] = &["get_task", "list_tasks", "operation_status", "cancel_task",
    "capacity_snapshot", "capacity_report", "dispatch_claim", "event_read", "retry_task", "reconcile"];

struct Core {
    ledger: Mutex<Ledger>,
    capacity: Mutex<Capacity>,
    generation: String,
    driver: Option<driver::DriverHost>,
}

impl Core {
    async fn dispatch(&self, method: &str, params: &Value) -> Result<Value> {
        if method == "hello" {
            if !params["supported_versions"].as_array().is_some_and(|values| values.iter().any(|value| value.as_u64() == Some(1))) {
                return Err(Error::invalid("unsupported_schema_version"));
            }
            return Ok(json!({"selected_version":1,"boot_generation":self.generation,"capabilities": if self.driver.is_some() { CAPABILITIES.iter().copied().chain(["submit_task", "approve_task", "driver_checkpoint", "driver_execute", "driver_observe", "driver_report"]).collect::<Vec<_>>() } else { CAPABILITIES.to_vec() }}));
        }
        let access = Authority::read(method, params)?;
        if method == "submit_task" { return self.submit(access, params).await; }
        if matches!(method, "cancel_task" | "approve_task") {
            return self.control(access, method, params).await;
        }
        if method == "get_task" { return self.observe(access, params).await; }
        if method == "reconcile" {
            let id = self.ledger.lock().map_err(|_| Error::unavailable())?.reconcile_subject(access, params)?;
            self.observe(access, &json!({"task_id": id})).await?;
            return self.ledger.lock().map_err(|_| Error::unavailable())?.reconciliation_receipt(access, params, &id);
        }
        if method == "driver_checkpoint" && self.driver.is_some() {
            return self.ledger.lock().map_err(|_| Error::unavailable())?.checkpoint_driver(access, params);
        }
        if method.starts_with("driver_") {
            return self.driver_dispatch(access, method, params).await;
        }
        if matches!(method, "capacity_snapshot" | "capacity_report" | "dispatch_claim") {
            let mut capacity = self.capacity.lock().map_err(|_| Error::unavailable())?;
            return match method {
                "capacity_snapshot" => Ok(capacity.snapshot(string(params, "app"))),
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
                    let capacity = self.capacity.lock().map_err(|_| Error::unavailable())?;
                    reply["capacity"] = capacity.snapshot(string(params, "app"))["capacity"].clone();
                }
                Ok(reply)
            }
            "operation_status" => ledger.operation_status(access, params),
            "event_read" => ledger.events(&self.generation, access, params),
            "retry_task" => ledger.retry_unconfirmed(access, params),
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
        let driver = self.driver.as_ref().ok_or(Error::unavailable())?;
        let intent = self.ledger.lock().map_err(|_| Error::unavailable())?.prepare_submit(auth, params)?;
        match intent {
            Submit::Replay(receipt) => Ok(receipt),
            Submit::Dispatch { operation, task, input } => {
                let reply = driver.call("driver_execute", &json!({
                    "authority":auth.as_json(), "action":"submit_task", "operation_id":operation["id"],
                    "task_id":task["task_id"], "attempt_id":operation["dispatch_attempt_id"], "arguments":input,"task":task
                })).await.ok();
                self.ledger.lock().map_err(|_| Error::unknown())?.finish_submit(auth, params, &operation, reply)
            }
        }
    }

    async fn observe(&self, auth: Authority<'_>, params: &Value) -> Result<Value> {
        if let Some(driver) = self.driver.as_ref() {
            let request = self.ledger.lock().map_err(|_| Error::unavailable())?.observation_request(auth, params)?;
            if let Some(request) = request {
                if let Ok(observation) = driver.call("driver_observe", &request).await {
                    self.ledger.lock().map_err(|_| Error::unavailable())?.record_observation(auth,&observation)?;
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
    let config = options()?;
    let mut ledger = Ledger::open(&config.database)?;
    if config.driver_socket.is_some() {
        ledger.recover_pending_dispatches()?;
    }
    let core = Arc::new(Core { ledger: Mutex::new(ledger),
        capacity: Mutex::new(Capacity::new(config.capacity)), generation: Uuid::new_v4().to_string(), driver: config.driver_socket.map(driver::DriverHost::new) });
    serve(config.socket, core).await?;
    Ok(())
}
