use super::*;

impl Ledger {
    pub fn host_journal(&mut self, method: &str, input: &Value) -> Result<Value> {
        let id = required(input,"id")?;
        match method {
            "binding" => {
                if id.len() != 64 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
                    return Err(Error::invalid("operation_receipt_unconfirmed"));
                }
                let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                if let Some(existing) = binding(&tx, id)? { return Ok(existing); }
                let Some(proposed) = input.get("record") else { return Ok(Value::Null); };
                required(proposed,"id")?;
                required(proposed,"fingerprint")?;
                tx.execute("INSERT INTO request_keys VALUES (?1,?2)",params![id,proposed.to_string()])?;
                tx.commit()?;
                Ok(proposed.clone())
            }
            "operation" => {
                Uuid::parse_str(id).map_err(|_| Error::invalid("invalid_operation_id"))?;
                storage_issue(&self.db,"operation",id)?;
                let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let raw: Option<String> = tx.query_row("SELECT payload FROM operations WHERE id=?1",
                    [id], |row| row.get(0)).optional()?;
                let existing = raw.map(parse).transpose()?;
                let Some(proposed) = input.get("record") else { return Ok(existing.unwrap_or(Value::Null)); };
                let source = string(proposed,"source").unwrap_or("mcp");
                if !matches!(source,"mcp"|"hub") || proposed["id"] != id || proposed["rust_managed"] == true {
                    return Err(Error::invalid("ledger_identity_changed"));
                }
                let state = required(proposed,"state")?;
                let device = required(proposed,"device")?;
                required(proposed,"hash")?;
                required(proposed,"name")?;
                if input["create"] == true {
                    if existing.is_some() { return Err(Error::invalid("operation_id_conflict")); }
                    let rejected = state == "FAILED" && proposed["preflight_rejected"] == true
                        && string(proposed, "controller_client").is_some() && string(proposed, "error").is_some()
                        && proposed["completedAt"] == proposed["at"] && proposed["at"].is_u64()
                        && proposed.get("result").is_none() && proposed.get("task_id").is_none();
                    if state != "STARTED" && !rejected { return Err(Error::invalid("ledger_identity_changed")); }
                    tx.execute("INSERT INTO operations VALUES (?1,?2,?3,?4,?5)",
                        params![id,device,source,state,proposed.to_string()])?;
                } else {
                    let previous = existing.ok_or(Error::invalid("operation_not_found"))?;
                    if previous["rust_managed"] == true || previous["source"] != proposed["source"]
                        || ["id","device","name","hash","task_id","controller_client","operation_owner"]
                            .iter().any(|field| previous[*field] != proposed[*field]) {
                        return Err(Error::invalid("ledger_identity_changed"));
                    }
                    tx.execute("UPDATE operations SET state=?2,payload=?3 WHERE id=?1",
                        params![id,state,proposed.to_string()])?;
                }
                tx.commit()?;
                Ok(proposed.clone())
            }
            _ => Err(Error::invalid("method_not_found")),
        }
    }
}
