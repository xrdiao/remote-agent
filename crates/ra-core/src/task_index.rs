use super::*;
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct TaskIndex {
    pub rows: HashMap<String,Value>,
    initialized: bool,
    pub page: Option<(Value,Value)>,
}

fn list_record(payload: String) -> Result<Value> {
    let mut row = parse(payload)?;
    if let Some(fields) = row.as_object_mut() {
        for field in ["output", "progress", "outbound_events", "desktop_callback"] {
            fields.remove(field);
        }
    }
    Ok(row)
}

impl TaskIndex {
    pub fn initialize(db: &Connection) -> Result<()> {
        db.execute_batch(
            "CREATE TEMP TABLE changed_task_rows (id TEXT PRIMARY KEY) WITHOUT ROWID;
             CREATE TEMP TRIGGER task_list_insert AFTER INSERT ON main.tasks
             BEGIN INSERT OR REPLACE INTO changed_task_rows VALUES (new.id); END;
             CREATE TEMP TRIGGER task_list_update AFTER UPDATE ON main.tasks
             BEGIN INSERT OR REPLACE INTO changed_task_rows VALUES (new.id); END;
             CREATE TEMP TRIGGER task_list_delete AFTER DELETE ON main.tasks
             BEGIN INSERT OR REPLACE INTO changed_task_rows VALUES (old.id); END;"
        )?;
        Ok(())
    }

    pub fn refresh(&mut self, db: &Connection) -> Result<()> {
        let mut changed = false;
        if self.initialized {
            let mut query = db.prepare_cached(
                "SELECT changed.id, task.payload FROM changed_task_rows changed
                 LEFT JOIN tasks task ON task.id=changed.id AND task.archived=0")?;
            let mut rows = query.query([])?;
            while let Some(row) = rows.next()? {
                changed = true;
                let id: String = row.get(0)?;
                if let Some(payload) = row.get::<_,Option<String>>(1)? {
                    self.rows.insert(id,list_record(payload)?);
                } else {
                    self.rows.remove(&id);
                }
            }
        } else {
            let mut query = db.prepare_cached("SELECT id,payload FROM tasks WHERE archived=0")?;
            let mut rows = query.query([])?;
            while let Some(row) = rows.next()? { self.rows.insert(row.get(0)?,list_record(row.get(1)?)?); }
            self.initialized = true;
            changed = true;
        }
        if changed {
            self.page = None;
            db.execute("DELETE FROM changed_task_rows",[])?;
        }
        Ok(())
    }
}
