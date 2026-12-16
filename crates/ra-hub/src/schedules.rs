// Store only scheduler checkpoints. Execution receipts remain owned by the Relay.
use crate::{store::{field, int, parse}, Error, Result, Store};
use rusqlite::{params, OptionalExtension};
use serde_json::Value;

impl Store {
    pub fn schedule_save(&self, row: &Value) -> Result<Value> {
        let id = field(row, "id")?;
        let owner = field(row, "owner")?;
        let client = field(row, "client")?;
        let terminal = row["terminal"].as_bool().ok_or(Error::Code("invalid_schedule"))?;
        let updated = int(&row["updated"])?;
        if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit())
            || owner.is_empty() || client.is_empty() || updated < 0 {
            return Err(Error::Code("invalid_schedule"));
        }
        let changed = self.run(
            "INSERT INTO hub_schedules(id,owner,client,terminal,updated,row_json) VALUES(?,?,?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET terminal=excluded.terminal,updated=excluded.updated,row_json=excluded.row_json
             WHERE owner=excluded.owner AND client=excluded.client",
            params![id, owner, client, terminal, updated, row.to_string()],
        )?;
        if changed == 0 {
            return Err(Error::Code("schedule_owner_mismatch"));
        }
        Ok(Value::Bool(true))
    }

    pub fn schedule_get(&self, id: &str) -> Result<Value> {
        let row: Option<String> = self.db.prepare_cached("SELECT row_json FROM hub_schedules WHERE id=?")?
            .query_row([id], |r| r.get(0)).optional()?;
        Ok(row.as_deref().map(parse).transpose()?.unwrap_or(Value::Null))
    }

    pub fn schedule_active(&self) -> Result<Value> {
        let mut query = self.db.prepare_cached(
            "SELECT row_json FROM hub_schedules WHERE terminal=0 ORDER BY updated,id")?;
        let mut active = Vec::new();
        for row in query.query_map([], |r| r.get::<_, String>(0))? {
            active.push(parse(&row?)?);
        }
        Ok(Value::Array(active))
    }

    pub fn schedule_list(&self, owner: &str, client: &str) -> Result<Value> {
        let mut query = self.db.prepare_cached(
            "SELECT id FROM hub_schedules WHERE owner=? AND client=? ORDER BY updated DESC,id LIMIT 20")?;
        let ids = query.query_map([owner, client], |r| r.get::<_, String>(0).map(Value::String))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(Value::Array(ids))
    }
}
