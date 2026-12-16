use super::*;

pub(super) const OWNER_MATCH: &str = "json_extract(t.payload,'$.hub_event_owner')=? OR (json_extract(t.payload,'$.hub_event_owner') IS NULL AND json_extract(o.payload,'$.controller_client')=? AND coalesce(json_extract(o.payload,'$.operation_owner'),'')=?)";

pub(super) struct Listing {
    pub id: String,
    pub created: u64,
    pub phase: String,
}

pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(include_str!("task_index.sql"))?;
    Ok(())
}

pub(super) fn list(db: &Connection, auth: Authority<'_>, args: &Value) -> Result<Vec<Listing>> {
    let scope_column = if string(args, "project_match") == Some("directory") { "project" } else { "scope" };
    let options = [
        ("app", string(args, "app")),
        ("state", string(args, "legacy_state")),
        (scope_column, string(args, "project_path")),
        ("scope", auth.workspace_scope),
    ];
    let mut sql = String::from("SELECT id,state,created,phase FROM task_listing WHERE device=?");
    let mut values = vec![auth.device_id];
    for (column, value) in options {
        if let Some(value) = value {
            sql.push_str(" AND ");
            sql.push_str(column);
            sql.push_str("=?");
            values.push(value);
        }
    }
    if let Some(owner)=auth.hub_event_owner {
        sql.push_str(" AND id IN (SELECT t.id FROM tasks t LEFT JOIN operations o ON o.id=json_extract(t.payload,'$.operation_id') WHERE ");
        sql.push_str(OWNER_MATCH);
        sql.push(')');
        values.push(owner);
        values.push(auth.principal_id);
        values.push(auth.operation_owner().unwrap_or(""));
    }
    let canonical = string(args, "state");
    let mut query = db.prepare_cached(&sql)?;
    let mut rows = query.query(rusqlite::params_from_iter(values))?;
    let mut matched = Vec::new();
    while let Some(row) = rows.next()? {
        let state: String = row.get(1)?;
        if canonical.is_some_and(|state_filter| task_state(&state).ok() != Some(state_filter)) {
            continue;
        }
        matched.push(Listing { id: row.get(0)?, created: row.get(2)?, phase: row.get(3)? });
    }
    Ok(matched)
}
