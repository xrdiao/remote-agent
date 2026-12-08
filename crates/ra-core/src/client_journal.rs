use super::{Ledger, parse, client_seats::{fusion_seats, task_has_session}};
use crate::{error::{Error, Result}, wire::{hash, required, string}};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const OWNER: &str = "fusion_owner:";
const PEER_SOURCE: &str = "peer-native";

fn serialized(db: &Connection, sql: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare_cached(sql)?;
    let rows = stmt.query_map([], |row| row.get::<_,String>(0))?;
    let mut values = Vec::new();
    for row in rows { values.push(parse(row?)?); }
    Ok(values)
}

impl Ledger {
    pub fn peer(&mut self, method: &str, args: &Value) -> Result<Value> {
        if method == "load" {
            let rows = serialized(&self.db,"SELECT payload FROM operations WHERE source='peer-native'")?;
            let mut jobs = serde_json::Map::new();
            for row in rows { jobs.insert(required(&row,"key")?.into(),row["job"].clone()); }
            return Ok(Value::Object(jobs));
        }
        if method != "commit" { return Err(Error::invalid("method_not_found")); }
        let changes = args["changes"].as_array().ok_or(Error::invalid("invalid_peer_native_journal"))?;
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for pair in changes {
            let key = required(pair,"key")?;
            let job = &pair["job"];
            let grant = required(job,"grant")?;
            if key != format!("{grant}:{}",required(job,"id")?) {
                return Err(Error::invalid("invalid_peer_native_journal"));
            }
            let id = format!("{:x}",Sha256::digest(format!("{PEER_SOURCE}\0{key}").as_bytes()));
            let saved: Option<String> = tx.query_row("SELECT payload FROM operations WHERE id=?1",[&id],
                |row| row.get(0)).optional()?;
            let old = saved.map(parse).transpose()?;
            if old.as_ref().is_some_and(|row| row["source"] != PEER_SOURCE) {
                return Err(Error::invalid("operation_id_conflict"));
            }
            let actual = old.as_ref().map_or(&Value::Null,|row| &row["job"]);
            if actual == job { continue; }
            if actual != &pair["previous"] {
                return Err(Error::invalid("peer_native_revision_conflict"));
            }
            if let Some(thread) = string(job,"threadId") {
                if string(actual,"threadId") != Some(thread) && job["phase"] == "open"
                    && task_has_session(&tx,"opencode",thread)? {
                    return Err(Error::invalid("native_session_claimed"));
                }
            }
            let state = string(&job["terminal"],"state").unwrap_or(required(job,"phase")?);
            let row = json!({"id":id,"key":key,"device":grant,"source":PEER_SOURCE,"state":state,"job":job});
            tx.execute("INSERT INTO operations VALUES (?1,?2,'peer-native',?3,?4)
                ON CONFLICT(id) DO UPDATE SET state=excluded.state,payload=excluded.payload",
                params![id,grant,state,row.to_string()])?;
        }
        tx.commit()?;
        Ok(json!({"recorded":true}))
    }

    pub fn fusion(&mut self, method: &str, args: &Value) -> Result<Value> {
        if method == "load" {
            let mut owners = serde_json::Map::new();
            let mut stmt = self.db.prepare_cached("SELECT key,value FROM core_metadata WHERE key LIKE 'fusion_owner:%'")?;
            for row in stmt.query_map([],|row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?)))? {
                let (key, current) = row?;
                if let Some(device) = key.strip_prefix(OWNER) { owners.insert(device.into(),json!({"current":current,"runs":[]})); }
            }
            for run in serialized(&self.db,"SELECT payload FROM fusion_runs ORDER BY rowid")? {
                let device = required(&run,"deviceId")?;
                if let Some(list) = owners.entry(device).or_insert_with(|| json!({"current":"","runs":[]}))["runs"].as_array_mut() {
                    list.push(run);
                }
            }
            let mut stmt = self.db.prepare_cached("SELECT id,detail FROM import_issues WHERE kind='fusion' ORDER BY id")?;
            let issues = stmt.query_map([], |row| Ok(json!({"id":row.get::<_,String>(0)?,"detail":row.get::<_,String>(1)?})))?
                .collect::<std::result::Result<Vec<_>,_>>()?;
            return Ok(json!({"owners":owners,"issues":issues}));
        }
        if method != "commit" { return Err(Error::invalid("method_not_found")); }
        let run = &args["run"];
        let device = required(run,"deviceId")?;
        let id = required(run,"id")?;
        let current = args["current"].as_str().ok_or(Error::invalid("invalid_fusion_run"))?;
        let rev = run["revision"].as_u64().ok_or(Error::invalid("invalid_fusion_run"))?;
        let bindings = run["bindings"].as_array().ok_or(Error::invalid("invalid_fusion_run"))?;
        let key = hash(&json!([device,id]));
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let issue: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM import_issues WHERE kind='fusion' AND id=?1)",[id],|row| row.get(0))?;
        if issue { return Err(Error::invalid("fusion_run_import_unconfirmed")); }
        let previous: Option<String> = tx.query_row("SELECT payload FROM fusion_runs WHERE id=?1",[&key],|row| row.get(0)).optional()?;
        if let Some(previous) = previous.map(parse).transpose()? {
            if previous["id"] != id || previous["deviceId"] != device || previous["computer"] != run["computer"]
                || previous["revision"].as_u64().is_none_or(|prior| prior > rev || rev > prior.saturating_add(1))
                || previous["revision"] == rev && &previous != run
            {
                return Err(Error::invalid("fusion_revision_conflict"));
            }
        }
        if let Some(seats) = args.get("seats") {
            fusion_seats(&tx,&format!("fusion_capacity:{key}"),seats,true)?;
        }
        tx.execute("INSERT INTO fusion_runs VALUES (?1,?2) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
            params![key,run.to_string()])?;
        tx.execute("INSERT INTO core_metadata VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![format!("{OWNER}{device}"),current])?;
        for binding in bindings {
            let session = hash(&json!([device,id,required(binding,"id")?]));
            let row = json!({"source":"fusion","run_id":id,"device":device,"binding":binding});
            tx.execute("INSERT INTO sessions VALUES (?1,?2) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
                params![session,row.to_string()])?;
        }
        tx.commit()?;
        Ok(json!({"recorded":true}))
    }
}
