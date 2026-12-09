use super::{Ledger, client_seats::{shared_has_session, task_has_session}, parse};
use crate::{error::{Error, Result}, wire::required};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

impl Ledger {
    pub fn scan_external_operations(&self, input: &Value) -> Result<Value> {
        let source = required(input, "source")?;
        let mut list = self.db.prepare_cached("SELECT payload FROM operations WHERE source=?1 ORDER BY rowid")?;
        let rows = list.query_map([source], |row| row.get::<_, String>(0))?;
        let mut records = Vec::new();
        for row in rows {
            let record = parse(row?)?;
            if record["rust_managed"] == true || record["source"] != source {
                return Err(Error::invalid("ledger_identity_changed"));
            }
            records.push(record);
        }
        Ok(json!(records))
    }

    pub fn compare_and_set_external_operations(&mut self, input: &Value) -> Result<Value> {
        let source = required(input, "source")?;
        let changes = input["changes"].as_array().ok_or(Error::invalid("invalid_operation_batch"))?;
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for change in changes {
            let record = &change["record"];
            let id = required(record, "id")?;
            let device = required(record, "device")?;
            let state = required(record, "state")?;
            if record["source"] != source || record["rust_managed"] == true
                || id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit())
            {
                return Err(Error::invalid("ledger_identity_changed"));
            }
            let previous: Option<String> = tx.query_row(
                "SELECT payload FROM operations WHERE id=?1", [id], |row| row.get(0)
            ).optional()?;
            let previous = previous.map(parse).transpose()?;
            if previous.as_ref().is_some_and(|row| row["source"] != source || row["device"] != device || row["rust_managed"] == true) {
                return Err(Error::invalid("operation_id_conflict"));
            }
            let current = previous.as_ref().unwrap_or(&Value::Null);
            if current == record { continue; }
            if current != &change["expected"] {
                return Err(Error::invalid("external_operation_revision_conflict"));
            }
            if let Some(guard) = change.get("unoccupied_session") {
                let app = required(guard,"app")?;
                let thread = required(guard,"thread_id")?;
                if task_has_session(&tx,app,thread)? || shared_has_session(&tx,app,thread)? {
                    return Err(Error::invalid("native_session_claimed"));
                }
            }
            tx.execute("INSERT INTO operations VALUES (?1,?2,?3,?4,?5)
                ON CONFLICT(id) DO UPDATE SET state=excluded.state,payload=excluded.payload",
                params![id,device,source,state,record.to_string()])?;
        }
        tx.commit()?;
        Ok(json!({"recorded":true}))
    }
}
