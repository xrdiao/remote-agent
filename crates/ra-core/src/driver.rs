use crate::{error::{Error, Result}, read_frame};
use serde_json::{Value, json};
use std::{path::{Path, PathBuf}, sync::Arc, time::Duration};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use uuid::Uuid;

pub enum DriverHost {
    Socket(PathBuf),
    Stdio(Arc<crate::stdio::DriverPort>),
}

impl DriverHost {
    pub fn new(socket: PathBuf) -> Self {
        Self::Socket(socket)
    }

    pub async fn call(&self, method: &str, arguments: &Value) -> Result<Value> {
        let observing = method == "driver_observe";
        let outcome = tokio::time::timeout(Duration::from_secs(30), self.exchange(method, arguments)).await;
        match outcome {
            Ok(Ok(payload)) => Ok(payload),
            _ if observing => Err(Error::unavailable()),
            _ => Err(Error::unknown()),
        }
    }

    async fn exchange(&self, method: &str, arguments: &Value) -> Result<Value> {
        match self {
            Self::Socket(socket) => {
                let stream = connect(socket).await.map_err(|_| Error::unavailable())?;
                self.transact(stream, method, arguments).await
            }
            Self::Stdio(port) => port.call(method, arguments).await,
        }
    }

    async fn transact<S: AsyncRead + AsyncWrite + Unpin>(&self, stream: S, method: &str, arguments: &Value) -> Result<Value> {
        let id = Uuid::new_v4().to_string();
        let (read, mut write) = tokio::io::split(stream);
        let mut payload = serde_json::to_vec(&json!({
            "id": id, "schema_version": 1, "method": method, "params": arguments
        })).map_err(|_| Error::invalid("invalid_driver_request"))?;
        payload.push(b'\n');
        write.write_all(&payload).await.map_err(|_| Error::unknown())?;
        let mut input = Vec::new();
        if !read_frame(&mut BufReader::new(read), &mut input).await.map_err(|_| Error::unknown())? {
            return Err(Error::unknown());
        }
        let reply: Value = serde_json::from_slice(&input).map_err(|_| Error::unknown())?;
        if reply["id"] != id || reply["schema_version"] != 1 || reply.get("error").is_some() {
            return Err(Error::unknown());
        }
        reply.get("result").cloned().ok_or(Error::unknown())
    }
}

#[cfg(unix)]
async fn connect(path: &Path) -> std::io::Result<tokio::net::UnixStream> {
    tokio::net::UnixStream::connect(path).await
}

#[cfg(windows)]
async fn connect(path: &Path) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    tokio::net::windows::named_pipe::ClientOptions::new().open(path)
}
