use crate::error::{Error, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub id: String,
    pub schema_version: u32,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct Authority<'a> {
    pub principal_id: &'a str,
    pub device_id: &'a str,
    pub computer_id: &'a str,
    pub action: &'a str,
    pub authorization_ref: &'a str,
    pub workspace_scope: Option<&'a str>,
    pub hub_grant: Option<&'a str>,
    pub hub_event_owner: Option<&'a str>,
}

impl<'a> Authority<'a> {
    pub fn read(method: &str, params: &'a Value) -> Result<Self> {
        let access = params.get("authority").ok_or(Error::invalid("invalid_authority"))?;
        let auth = Self::deserialize(access).map_err(|_| Error::invalid("invalid_authority"))?;
        if auth.action != method
            || [auth.principal_id, auth.device_id, auth.computer_id, auth.authorization_ref].iter().any(|key| key.is_empty())
        {
            return Err(Error::invalid("invalid_authority"));
        }
        Ok(auth)
    }

    pub fn operation_owner(&self) -> Option<&str> {
        (self.authorization_ref == "paired-hub-peer").then_some(self.principal_id)
    }

    pub fn as_json(&self) -> Value {
        let mut value = json!({
            "principal_id": self.principal_id, "device_id": self.device_id, "computer_id": self.computer_id,
            "action": self.action, "authorization_ref": self.authorization_ref,
        });
        if let Some(scope) = self.workspace_scope {
            value["workspace_scope"] = json!(scope);
        }
        if let Some(grant) = self.hub_grant { value["hub_grant"] = json!(grant); }
        if let Some(owner) = self.hub_event_owner { value["hub_event_owner"] = json!(owner); }
        value
    }
}

pub fn string<'a>(row: &'a Value, key: &str) -> Option<&'a str> {
    row.get(key).and_then(Value::as_str).filter(|value| !value.is_empty())
}

pub fn required<'a>(row: &'a Value, key: &str) -> Result<&'a str> {
    string(row, key).ok_or(Error::invalid("invalid_args"))
}

pub fn request_key(row: &Value) -> Result<&str> {
    let value = required(row, "client_request_id")?;
    if value.len() > 160 || !value.bytes().all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c)) {
        return Err(Error::invalid("invalid_client_request_id"));
    }
    Ok(value)
}

pub fn hash(value: &Value) -> String {
    format!("{:x}", Sha256::digest(value.to_string().as_bytes()))
}

pub fn timestamp() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}
