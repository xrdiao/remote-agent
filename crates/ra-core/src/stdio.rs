use crate::{Core, Error, MAX_FRAME, Request, Result, read_frame, start_workers};
use serde_json::{Value, json};
use std::{collections::HashMap, io, sync::{Arc, Mutex}};
use tokio::{io::{AsyncWriteExt, BufReader}, sync::{Semaphore, mpsc, oneshot}};
use uuid::Uuid;

pub struct DriverPort {
    output: mpsc::Sender<Value>,
    pending: Mutex<HashMap<String, oneshot::Sender<Value>>>,
}

impl DriverPort {
    pub fn new() -> (Arc<Self>, mpsc::Receiver<Value>) {
        let (output, frames) = mpsc::channel(128);
        (Arc::new(Self { output, pending: Mutex::new(HashMap::new()) }), frames)
    }

    pub async fn call(&self, method: &str, params: &Value) -> Result<Value> {
        let id = Uuid::new_v4().to_string();
        let (sender, receiver) = oneshot::channel();
        self.pending.lock().map_err(|_| Error::unavailable())?.insert(id.clone(), sender);
        // A driver call can be dropped by its parent timeout without receiving a response.
        let _request = Pending { driver: self, id: &id };
        self.output.send(json!({"channel":"driver","frame":{
            "id":id,"schema_version":1,"method":method,"params":params
        }})).await.map_err(|_| Error::unavailable())?;
        let result = receiver.await.map_err(|_| Error::unavailable())?;
        result.get("result").cloned().ok_or(Error::unknown())
    }

    fn reply(&self, frame: Value) -> io::Result<()> {
        let id = frame["id"].as_str().filter(|id| !id.is_empty()).ok_or(io::ErrorKind::InvalidData)?;
        if frame["schema_version"] != 1 || frame.get("result").is_some() == frame.get("error").is_some() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let sender = self.pending.lock().map_err(|_| io::ErrorKind::Other)?.remove(id);
        if let Some(sender) = sender { let _ = sender.send(frame); }
        Ok(())
    }
}

struct Pending<'a> {
    driver: &'a DriverPort,
    id: &'a str,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.driver.pending.lock() { pending.remove(self.id); }
    }
}

async fn respond(output: &mpsc::Sender<Value>, id: &str, result: Result<Value>) -> io::Result<()> {
    let mut frame = json!({"id":id,"schema_version":1});
    match result {
        Ok(result) => frame["result"] = result,
        Err(error) => frame["error"] = json!(error),
    }
    output.send(json!({"channel":"core","frame":frame})).await.map_err(|_| io::ErrorKind::BrokenPipe.into())
}

pub async fn serve(core: Arc<Core>, driver: Arc<DriverPort>, mut frames: mpsc::Receiver<Value>) -> io::Result<()> {
    let mut writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(frame) = frames.recv().await {
            let bytes = serde_json::to_vec(&frame)?;
            if bytes.len() >= MAX_FRAME { return Err(io::ErrorKind::InvalidData.into()); }
            stdout.write_all(&bytes).await?;
            stdout.write_all(b"\n").await?;
            stdout.flush().await?;
        }
        Ok(())
    });
    let mut reader = BufReader::new(tokio::io::stdin());
    let requests = Arc::new(Semaphore::new(128));
    let mut bytes = Vec::new();
    let mut negotiated = false;
    loop {
        tokio::select! {
            result = &mut writer => return result.map_err(io::Error::other)?,
            frame = read_frame(&mut reader, &mut bytes) => if !frame? { break; },
        }
        let mut incoming: Value = serde_json::from_slice(&bytes)?;
        if incoming["channel"] == "driver" {
            driver.reply(incoming["frame"].take())?;
            continue;
        }
        if incoming["channel"] != "core" { return Err(io::ErrorKind::InvalidData.into()); }
        let req: Request = serde_json::from_value(incoming["frame"].take())?;
        if req.id.is_empty() || req.schema_version != 1 { return Err(io::ErrorKind::InvalidData.into()); }
        if !negotiated {
            let result = if req.method == "hello" { core.dispatch(&req.method, &req.params).await }
                else { Err(Error::invalid("hello_required")) };
            negotiated = result.is_ok();
            if negotiated { start_workers(&core); }
            respond(&driver.output, &req.id, result).await?;
            continue;
        }
        let permit = Arc::clone(&requests).try_acquire_owned();
        let Ok(permit) = permit else {
            respond(&driver.output, &req.id, Err(Error::unavailable())).await?;
            continue;
        };
        let output = driver.output.clone();
        let core = Arc::clone(&core);
        tokio::spawn(async move {
            let _permit = permit;
            let reply = core.dispatch(&req.method, &req.params).await;
            let _ = respond(&output, &req.id, reply).await;
        });
    }
    writer.abort();
    Ok(())
}
