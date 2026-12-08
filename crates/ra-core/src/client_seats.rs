use super::*;
use std::collections::HashSet;

pub(super) fn shared_seats(db: &Connection) -> Result<Vec<(String,String)>> {
    let mut query = db.prepare_cached(
        "SELECT json_extract(seat.value,'$.app'),
                CASE WHEN coalesce(json_extract(seat.value,'$.threadId'),'') <> ''
                     THEN 'session:' || json_extract(seat.value,'$.threadId')
                     ELSE 'fusion:' || json_extract(seat.value,'$.id') END
         FROM core_metadata AS owner, json_each(CASE WHEN owner.key LIKE 'fusion_capacity:%' THEN owner.value ELSE '[]' END) AS seat
         WHERE owner.key LIKE 'fusion_capacity:%'
           AND json_extract(seat.value,'$.occupies') <> 0
         UNION
         SELECT 'opencode',
                CASE WHEN coalesce(json_extract(payload,'$.job.threadId'),'') <> ''
                     THEN 'session:' || json_extract(payload,'$.job.threadId')
                     ELSE 'peer:' || id END
         FROM operations WHERE source='peer-native'
           AND json_extract(payload,'$.job.phase') IN ('opening','open','stopped')
           AND json_extract(payload,'$.job.terminal') IS NULL
           AND json_extract(payload,'$.job.occupancyRelease') IS NULL")?;
    let values = query.query_map([],|row| Ok((row.get(0)?,row.get(1)?)))?;
    Ok(values.collect::<std::result::Result<Vec<_>,_>>()?)
}

pub(super) fn task_has_session(db: &Connection, app: &str, thread: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM tasks WHERE archived=0 AND app=?1
          AND state IN ('SUBMITTING','ACKNOWLEDGED','RUNNING','WAITING')
          AND json_extract(payload,'$.thread_id')=?2)",params![app,thread], |row| row.get(0))?)
}

pub(super) fn shared_has_session(db: &Connection, app: &str, thread: &str) -> Result<bool> {
    let id = format!("session:{thread}");
    Ok(shared_seats(db)?.iter().any(|seat| seat.0 == app && seat.1 == id))
}

fn observes_native_main_turn(run: &Value, seat_id: &str, app: &str, thread: &str) -> bool {
    let Some(binding_id) = string(&run["main"], "bindingId") else { return false; };
    let bound = run["bindings"].as_array().is_some_and(|bindings| bindings.iter().any(|binding| {
        binding["id"] == binding_id && binding["role"] == "main"
            && binding["app"] == app && binding["threadId"] == thread
    }));
    bound && run["attempts"].as_array().is_some_and(|attempts| attempts.iter().any(|attempt| {
        let native = &attempt["native"];
        attempt["id"] == seat_id && attempt["kind"] == "main" && attempt["bindingId"] == binding_id
            && attempt["origin"] == "user" && attempt["submission"] == "accepted"
            && attempt["acceptedAt"].as_u64().is_some_and(|at| at > 0)
            && native["threadId"] == thread
            && string(native,"turnId").is_some() && string(native,"messageId").is_some()
    }))
}

pub(super) fn fusion_seats(db: &Connection, key: &str, run: &Value, next: &Value) -> Result<()> {
    let rows = next.as_array().ok_or(Error::invalid("invalid_fusion_occupancy"))?;
    let old: Option<String> = db.query_row("SELECT value FROM core_metadata WHERE key=?1",[key],|row| row.get(0)).optional()?;
    let old = old.map(parse).transpose()?.unwrap_or_else(||json!([]));
    let mut seats = HashSet::new();
    for seat in rows {
        let id = required(seat,"id")?;
        let app = required(seat,"app")?;
        if !seats.insert(id) || !seat["occupies"].is_boolean() { return Err(Error::invalid("invalid_fusion_occupancy")); }
        let Some(thread) = string(seat,"threadId") else { continue; };
        // An observed main turn is already running in the Driver. Recording it does
        // not authorize another send. The shared seat is keyed by the same session.
        if seat["occupies"] == true && !observes_native_main_turn(run,id,app,thread)
            && !old.as_array().is_some_and(|rows| rows.iter().any(|previous|
                previous["id"] == id && previous["threadId"] == thread && previous["occupies"] == true))
            && task_has_session(db,app,thread)?
        {
            return Err(Error::invalid("native_session_claimed"));
        }
    }
    db.execute("INSERT INTO core_metadata VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key,next.to_string()])?;
    Ok(())
}

impl Ledger {
    pub fn shared_dispatch_seats(&self) -> Result<Vec<(String,String)>> { shared_seats(&self.db) }

    pub fn check_external_session(&self, app: &str, thread: &str) -> Result<()> {
        if shared_has_session(&self.db,app,thread)? { return Err(Error::invalid("native_session_claimed")); }
        Ok(())
    }
}
