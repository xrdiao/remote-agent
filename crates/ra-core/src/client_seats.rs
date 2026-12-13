use super::*;
use std::collections::HashSet;

fn shared_seats(db: &Connection, except: Option<&str>) -> Result<Vec<(String,String,String)>> {
    let mut query = db.prepare_cached(
        "SELECT json_extract(seat.value,'$.app'),
                CASE WHEN coalesce(json_extract(seat.value,'$.threadId'),'') <> ''
                     THEN 'session:' || json_extract(seat.value,'$.threadId')
                     ELSE 'fusion:' || json_extract(seat.value,'$.id') END,
                coalesce(json_extract(seat.value,'$.pool'),
                  CASE WHEN owner.key LIKE 'fusion_capacity:%' THEN
                    CASE WHEN EXISTS(SELECT 1 FROM documents d, json_each(d.payload,'$.attempts') a
                      WHERE d.collection='workbench-v2' AND d.key=substr(owner.key,length('fusion_capacity:')+1)
                        AND json_extract(a.value,'$.id')=json_extract(seat.value,'$.id')
                        AND json_extract(a.value,'$.kind')='main') THEN 'main' ELSE 'fusion' END
                  ELSE 'ordinary' END)
         FROM core_metadata AS owner, json_each(CASE WHEN owner.key LIKE 'fusion_capacity:%' OR owner.key LIKE 'document-capacity:%' THEN owner.value ELSE '[]' END) AS seat
         WHERE (owner.key LIKE 'fusion_capacity:%' OR owner.key LIKE 'document-capacity:%')
           AND json_extract(seat.value,'$.occupies') <> 0 AND (?1 IS NULL OR owner.key<>?1)
")?;
    let values = query.query_map(params![except],|row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)))?;
    Ok(values.collect::<std::result::Result<Vec<_>,_>>()?)
}

pub(super) fn task_has_session(db: &Connection, app: &str, thread: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM tasks WHERE archived=0 AND app=?1
          AND (state IN ('SUBMITTING','ACKNOWLEDGED','RUNNING','WAITING')
                OR (state='UNKNOWN' AND json_extract(payload,'$.error')='stop_unknown'
                    AND json_extract(payload,'$.worker_abandoned_at') IS NULL))
          AND json_extract(payload,'$.thread_id')=?2)",params![app,thread], |row| row.get(0))?)
}

pub(super) fn shared_has_session(db: &Connection, app: &str, thread: &str) -> Result<bool> {
    let id = format!("session:{thread}");
    Ok(shared_seats(db,None)?.iter().any(|seat| seat.0 == app && seat.1 == id))
}

pub(super) fn store_session_activity(db: &Connection, key: &str, next: &Value, worker_limit: u64) -> Result<()> {
    let input = next.as_array().ok_or(Error::invalid("invalid_fusion_occupancy"))?;
    let mut rows = Vec::with_capacity(input.len());
    for seat in input {
        if let Some(run_key) = key.strip_prefix("fusion_capacity:") {
            let id = required(seat, "id")?;
            let abandoned: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM core_metadata WHERE key=?1)",
                [format!("worker-abandoned:{run_key}:{id}")], |row| row.get(0))?;
            if abandoned { continue; }
        }
        rows.push(seat.clone());
    }
    let old: Option<String> = db.query_row("SELECT value FROM core_metadata WHERE key=?1",[key],|row| row.get(0)).optional()?;
    let old = old.map(parse).transpose()?.unwrap_or_else(||json!([]));
    let mut seats = HashSet::new();
    let mut next_sessions = HashSet::new();
    let others = shared_seats(db,Some(key))?;
    let worker_count = |seats: &[Value], app: &str| seats.iter().filter(|seat|
        seat["app"] == app && seat["occupies"] == true && seat["pool"] == "fusion").count() as u64;
    for seat in &rows {
        let id = required(seat,"id")?;
        let app = required(seat,"app")?;
        if !seats.insert(id) || !seat["occupies"].is_boolean() { return Err(Error::invalid("invalid_fusion_occupancy")); }
        if seat["pool"] == "fusion" && seat["occupies"] == true {
            let count = worker_count(&rows,app);
            let external = others.iter().filter(|(held_app,_,pool)| held_app == app && pool == "fusion").count() as u64;
            if count > worker_count(old.as_array().map_or(&[],Vec::as_slice),app) && count + external > worker_limit {
                return Err(Error::invalid("dispatch_capacity_full"));
            }
        }
        let Some(thread) = string(seat,"threadId") else { continue; };
        if seat["occupies"] == true && !next_sessions.insert((app,thread)) {
            return Err(Error::invalid("native_session_claimed"));
        }
        let session = format!("session:{thread}");
        // An observed main turn is already running in the Driver. Recording it does
        // not authorize another send. The shared seat is keyed by the same session.
        if seat["occupies"] == true && seat["observed_native_receipt"] != true
            && !old.as_array().is_some_and(|rows| rows.iter().any(|previous|
                previous["id"] == id && previous["threadId"] == thread && previous["occupies"] == true))
            && (task_has_session(db,app,thread)? || others.iter().any(|held| held.0 == app && held.1 == session))
        {
            return Err(Error::invalid("native_session_claimed"));
        }
    }
    db.execute("INSERT INTO core_metadata VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key,json!(rows).to_string()])?;
    Ok(())
}

impl Ledger {
    pub fn shared_dispatch_seats(&self) -> Result<Vec<(String,String,String)>> { shared_seats(&self.db,None) }

    pub fn check_external_session(&self, app: &str, thread: &str) -> Result<()> {
        if shared_has_session(&self.db,app,thread)? { return Err(Error::invalid("native_session_claimed")); }
        Ok(())
    }
}
