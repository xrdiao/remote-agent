use super::{Ledger, client_seats::store_session_activity, parse};
use crate::{error::{Error, Result}, wire::required};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

const LEGACY_WORKBENCH: &str = "workbench-v2";

pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS documents (
            collection TEXT NOT NULL, key TEXT NOT NULL, revision INTEGER NOT NULL,
            payload TEXT NOT NULL CHECK (json_valid(payload)), PRIMARY KEY(collection,key)
         ) STRICT;
         INSERT INTO documents
           SELECT 'workbench-v2',id,
                  CASE WHEN json_type(payload,'$.revision')='integer' THEN json_extract(payload,'$.revision') ELSE 0 END,
                  payload FROM fusion_runs
            WHERE NOT EXISTS (SELECT 1 FROM core_metadata WHERE key='workbench_documents_imported_v1')
           ON CONFLICT(collection,key) DO UPDATE SET revision=excluded.revision,payload=excluded.payload
           WHERE excluded.revision>documents.revision;
         INSERT INTO core_metadata VALUES ('workbench_documents_imported_v1','1')
           ON CONFLICT(key) DO NOTHING;"
    )?;
    Ok(())
}

fn collection(input: &Value) -> Result<&str> {
    let value = required(input, "collection")?;
    if value.len()>64 || !value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte==b'-') {
        return Err(Error::invalid("invalid_document_collection"));
    }
    Ok(value)
}

fn prefix(collection: &str) -> String {
    if collection == LEGACY_WORKBENCH { "fusion_owner:".into() }
    else { format!("document-owner:{collection}:") }
}

fn seats_prefix(collection: &str) -> String {
    if collection == LEGACY_WORKBENCH { "fusion_capacity:".into() }
    else { format!("document-capacity:{collection}:") }
}

impl Ledger {
    pub fn document_snapshot(&self, input: &Value) -> Result<Value> {
        let name = collection(input)?;
        let tx = self.db.unchecked_transaction()?;
        let key_prefix = prefix(name);
        let pointers = {
            let mut query = tx.prepare_cached("SELECT key,value FROM core_metadata WHERE key LIKE ?1")?;
            let mut pointers = serde_json::Map::new();
            let rows = query.query_map([format!("{key_prefix}%")], |row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?)))?;
            for row in rows {
                let (key, value) = row?;
                if let Some(owner) = key.strip_prefix(&key_prefix) { pointers.insert(owner.into(), json!(value)); }
            }
            pointers
        };
        let documents = {
            let mut query = tx.prepare_cached("SELECT payload FROM documents WHERE collection=?1 ORDER BY rowid")?;
            let payloads = query.query_map([name], |row| row.get::<_,String>(0))?;
            let mut documents = Vec::new();
            for payload in payloads { documents.push(parse(payload?)?); }
            documents
        };
        let issues = if name == LEGACY_WORKBENCH {
            let mut stmt = tx.prepare_cached("SELECT id,detail FROM import_issues WHERE kind='fusion' ORDER BY id")?;
            stmt.query_map([], |row| Ok(json!({"id":row.get::<_,String>(0)?,"detail":row.get::<_,String>(1)?})))?
                .collect::<std::result::Result<Vec<_>,_>>()?
        } else { Vec::new() };
        tx.commit()?;
        Ok(json!({"pointers":pointers,"documents":documents,"issues":issues}))
    }

    pub fn document_commit(&mut self, input: &Value, worker_limit: u64) -> Result<Value> {
        let name = collection(input)?;
        let key = required(input, "key")?;
        let owner = required(input, "owner")?;
        let current = input["current"].as_str().ok_or(Error::invalid("invalid_document"))?;
        let revision = input["revision"].as_u64().ok_or(Error::invalid("invalid_document"))?;
        let document = &input["document"];
        let identity = input["identity"].as_object().ok_or(Error::invalid("invalid_document"))?;
        if !document.is_object() || identity.is_empty() ||
            identity.iter().any(|(key, val)| !val.is_string() || document[key] != *val)
        {
            return Err(Error::invalid("invalid_document_identity"));
        }
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if name == LEGACY_WORKBENCH {
            let issue: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM import_issues WHERE kind='fusion' AND id=?1)",
                [required(input, "legacy_id")?], |row| row.get(0))?;
            if issue { return Err(Error::invalid("fusion_run_import_unconfirmed")); }
        }
        let saved: Option<(u64,String)> = tx.query_row("SELECT revision,payload FROM documents WHERE collection=?1 AND key=?2",
            params![name,key], |row| Ok((row.get(0)?,row.get(1)?))).optional()?;
        if let Some((prior, saved)) = saved {
            let saved = parse(saved)?;
            if prior > revision || revision > prior.saturating_add(1) || prior==revision && saved!=*document
                || identity.iter().any(|(key,val)| saved[key] != *val)
            {
                return Err(Error::invalid("document_revision_conflict"));
            }
        }
        if let Some(activity) = input.get("activity") {
            store_session_activity(&tx, &format!("{}{key}",seats_prefix(name)), activity, worker_limit)?;
        }
        tx.execute("INSERT INTO documents VALUES (?1,?2,?3,?4)
            ON CONFLICT(collection,key) DO UPDATE SET revision=excluded.revision,payload=excluded.payload",
            params![name,key,revision,document.to_string()])?;
        tx.execute("INSERT INTO core_metadata VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![format!("{}{owner}",prefix(name)),current])?;
        if let Some(bindings) = input.get("sessions") {
            for binding in bindings.as_array().ok_or(Error::invalid("invalid_document_sessions"))? {
                if !binding["record"].is_object() { return Err(Error::invalid("invalid_document_sessions")); }
                tx.execute("INSERT INTO sessions VALUES (?1,?2) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
                    params![required(binding,"id")?,binding["record"].to_string()])?;
            }
        }
        if name == LEGACY_WORKBENCH { super::delivery::write_fusion_outbox(&tx,key,document)?; }
        if name == "ra-feedback" {
            if document["kind"] == "report" {
                super::delivery::write_feedback_outbox(&tx, key, document)?;
            } else if document["kind"] == "coordinator" && document["worker"] == "work" {
                super::delivery::write_work_feedback_outbox(&tx, key, document)?;
            }
        }
        tx.commit()?;
        Ok(json!({"recorded":true}))
    }
}
