use super::{Ledger, parse};
use crate::{error::{Error, Result}, wire::required};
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

}
