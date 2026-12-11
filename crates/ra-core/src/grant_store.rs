use super::Ledger;
use crate::error::{Error, Result};
use crate::wire::{required, string};
use rusqlite::{Connection, OptionalExtension, Params, Row, params, types::ValueRef};
use serde_json::{Value, json};
fn row_json(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut object = serde_json::Map::new();
    for (index,name) in row.as_ref().column_names().into_iter().enumerate() {
        let value = match row.get_ref(index)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(value) => json!(value),
            ValueRef::Text(value) => json!(std::str::from_utf8(value)
                .map_err(|error| rusqlite::Error::FromSqlConversionFailure(index,rusqlite::types::Type::Text,Box::new(error)))?),
            other => return Err(rusqlite::Error::InvalidColumnType(index,name.into(),other.data_type())),
        };
        object.insert(name.into(),value);
    }
    Ok(Value::Object(object))
}

fn one(db: &Connection, sql: &str, parameters: impl Params) -> Result<Option<Value>> {
    Ok(db.prepare_cached(sql)?.query_row(parameters,row_json).optional()?)
}

fn rows(db: &Connection, sql: &str, parameters: impl Params) -> Result<Value> {
    let mut stmt = db.prepare_cached(sql)?;
    let collected = stmt.query_map(parameters,row_json)?
        .collect::<std::result::Result<Vec<_>,_>>()?;
    Ok(json!(collected))
}

fn operation(db: &Connection, device: &str, origin: &str, id: &str) -> Result<Option<Value>> {
    one(db,"SELECT * FROM workspace_operations WHERE device=?1 AND origin=?2 AND id=?3",params![device,origin,id])
}


impl Ledger {
    pub fn grants(&self, method: &str, args: &Value) -> Result<Value> {
        let device = required(args,"device")?;
        let origin = required(args,"origin")?;
        let db = &self.db;
        match method {
            "activations" => rows(db,"SELECT * FROM workspace_activations WHERE device=?1 AND origin=?2 ORDER BY verified_at DESC",params![device,origin]),
            "work" => {
                let mut data = if let Some(id) = string(args,"id") {
                    json!(operation(db,device,origin,id)?.into_iter().collect::<Vec<_>>())
                } else {
                    rows(db,"SELECT * FROM workspace_operations WHERE device=?1 AND origin=?2 ORDER BY reserved_at DESC,id DESC LIMIT 100",params![device,origin])?
                };
                for row in data.as_array_mut().into_iter().flatten() {
                    if matches!(string(row,"state"), Some("RESERVED"|"STARTED")) {
                        row["state"] = json!("UNKNOWN");
                        row["error_code"] = json!("legacy_peer_execution_retired");
                    }
                }
                Ok(data)
            }
            _ => Err(Error::invalid("method_not_found")),
        }
    }
}
