use super::{Ledger, parse};
use crate::{error::{Error, Result}, wire::{Authority, required, timestamp}};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

pub struct Dispatch {
    pub operation: Value,
    pub task: Value,
    pub intent: Value,
    pub held_sessions: Vec<(String, String)>,
}

impl Ledger {
    pub fn claim_dispatch(&mut self, preferred: Option<&str>, limit: u64, constraints: &Value, phase_fences: bool) -> Result<Option<Dispatch>> {
        let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let raw: Option<(String, String)> = tx.query_row(
            "SELECT queued.payload, submit.payload FROM tasks AS queued
             JOIN operations AS submit ON submit.id=json_extract(queued.payload,'$.operation_id')
             WHERE queued.state='QUEUED' AND queued.archived=0
               AND NOT EXISTS (SELECT 1 FROM decision_gates AS g WHERE g.kind='task'
                       AND g.subject=queued.id AND g.answer IS NULL)
               AND queued.app IN (SELECT value FROM json_each(?4))
               AND submit.state='QUEUED' AND json_extract(submit.payload,'$.rust_managed')=1
               AND json_type(queued.payload,'$.rust_dispatch')='object'
               AND (?1 IS NULL OR (queued.device,queued.app)=(
                   SELECT device,app FROM tasks WHERE id=?1
               ))
               AND NOT EXISTS (SELECT 1 FROM json_each(?3,'$.incomplete') AS source
                    WHERE json_extract(source.value,'$[0]')=queued.device AND json_extract(source.value,'$[1]')=queued.app)
               AND NOT EXISTS (SELECT 1 FROM tasks AS recovering
                    WHERE recovering.device=queued.device AND recovering.app=queued.app AND recovering.archived=0
                      AND recovering.state IN ('ACKNOWLEDGED','RUNNING','WAITING','UNKNOWN')
                      AND json_extract(recovering.payload,'$.rust_recovery_pending')=1)
               AND (SELECT count(*) FROM (
                    SELECT CASE WHEN coalesce(json_extract(occupying.payload,'$.thread_id'),'')=''
                       THEN 'pending:' || occupying.id
                       ELSE 'session:' || json_extract(occupying.payload,'$.thread_id') END AS seat
                    FROM tasks AS occupying WHERE occupying.device=queued.device AND occupying.app=queued.app
                      AND occupying.archived=0 AND (occupying.state IN ('SUBMITTING','ACKNOWLEDGED','RUNNING','WAITING')
                      OR (occupying.state='UNKNOWN' AND json_extract(occupying.payload,'$.error')='stop_unknown'
                          AND json_extract(occupying.payload,'$.worker_abandoned_at') IS NULL))
                    UNION SELECT json_extract(source.value,'$[2]') FROM json_each(?3,'$.occupied') AS source
                    WHERE json_extract(source.value,'$[0]')=queued.device AND json_extract(source.value,'$[1]')=queued.app
                    UNION SELECT json_extract(source.value,'$[1]') FROM json_each(?3,'$.shared') AS source
                    WHERE json_extract(source.value,'$[0]')=queued.app AND json_extract(source.value,'$[2]')='ordinary'
                   )) < ?2
               AND NOT EXISTS (SELECT 1 FROM json_each(?3,'$.shared') AS source
                    WHERE json_extract(source.value,'$[0]')=queued.app
                      AND json_extract(source.value,'$[1]')='session:' || json_extract(queued.payload,'$.thread_id'))
               AND NOT EXISTS (SELECT 1 FROM json_each(?3,'$.occupied') AS source
                    WHERE json_extract(source.value,'$[1]')=queued.app
                      AND json_extract(source.value,'$[2]')='session:' || json_extract(queued.payload,'$.thread_id'))
               AND NOT EXISTS (SELECT 1 FROM tasks AS occupying
                    WHERE occupying.app=queued.app AND occupying.archived=0
                      AND (occupying.state IN ('SUBMITTING','ACKNOWLEDGED','RUNNING','WAITING')
                      OR (occupying.state='UNKNOWN' AND json_extract(occupying.payload,'$.error')='stop_unknown'
                          AND json_extract(occupying.payload,'$.worker_abandoned_at') IS NULL))
                      AND json_extract(queued.payload,'$.thread_id')<>''
                      AND json_extract(occupying.payload,'$.thread_id')=json_extract(queued.payload,'$.thread_id')
                      AND coalesce(json_extract(occupying.payload,'$.window_id'),'')=coalesce(json_extract(queued.payload,'$.window_id'),'')
               )
             ORDER BY queued.rowid LIMIT 1",
            params![preferred, limit, constraints.to_string(), json!(crate::driver_catalog::catalog().active()).to_string()], |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?;
        let Some((task, operation)) = raw else { return Ok(None); };
        let mut task = parse(task)?;
        let mut operation = parse(operation)?;
        let task_id = required(&task,"task_id")?.to_owned();
        if preferred.is_some_and(|id| id != task_id) { return Ok(None); }
        let intent = task["rust_dispatch"].clone();
        let action = required(&operation,"name")?;
        if !matches!(action,"submit_task"|"retry_task") { return Err(Error::invalid("invalid_queued_dispatch")); }
        let auth = Authority::read(action, &intent)?;
        if task["device"] != auth.device_id || operation["controller_client"] != auth.principal_id
            || operation["task_id"] != task_id
        {
            return Err(Error::invalid("invalid_queued_dispatch"));
        }
        let held_sessions = {
            let mut stmt = tx.prepare_cached(
                "SELECT coalesce(json_extract(payload,'$.window_id'),''),
                        json_extract(payload,'$.thread_id') FROM tasks
                 WHERE app=?1 AND archived=0 AND id<>?2 AND json_extract(payload,'$.thread_id')<>''
                   AND (state IN ('SUBMITTING','ACKNOWLEDGED','RUNNING','WAITING')
                     OR (state='UNKNOWN' AND json_extract(payload,'$.error')='stop_unknown'
                         AND json_extract(payload,'$.worker_abandoned_at') IS NULL))"
            )?;
            stmt.query_map(params![required(&task,"app")?,task_id], |row| Ok((row.get(0)?,row.get(1)?)))?
                .collect::<std::result::Result<Vec<_>,_>>()?
        };
        let now = timestamp();
        if !phase_fences {
            task["rust_dispatch"] = json!({"authority":auth.as_json()});
        }
        task["dispatch_id"] = operation["dispatch_attempt_id"].clone();
        if task["worker_result_required"] == true {
            let prompt = required(&intent["arguments"], "prompt")?;
            let dispatch = required(&operation, "dispatch_attempt_id")?;
            task["native_prompt"] = json!(crate::mail_runtime::dispatch_prompt(prompt, &task_id, dispatch));
        }
        task["state"] = json!("SUBMITTING");
        task["updated"] = json!(now);
        task["note"] = json!("");
        let phase = if phase_fences { "submit_preflight" } else { "submitting" };
        task["dispatch_boundary"] = json!({"phase":phase,"at":now,"request_id":task_id});
        operation["state"] = json!("STARTED");
        tx.execute("UPDATE operations SET state='STARTED',payload=?2 WHERE id=?1",
            params![required(&operation,"id")?,operation.to_string()])?;
        tx.execute("UPDATE tasks SET state='SUBMITTING',payload=?2 WHERE id=?1",
            params![task_id,task.to_string()])?;
        tx.commit()?;
        Ok(Some(Dispatch { operation, task, intent, held_sessions }))
    }

    pub fn occupied_dispatch_seats(&self, auth: Authority<'_>) -> Result<Vec<(String,String,String,bool)>> {
        // Apply the listing's owner rule only to occupied rows. Never export another caller's IDs.
        let mut stmt = self.db.prepare_cached(&format!(
            "SELECT t.device,t.app,CASE WHEN coalesce(json_extract(t.payload,'$.thread_id'),'')=''
                 THEN 'pending:' || t.id ELSE 'session:' || json_extract(t.payload,'$.thread_id') END,
                 t.device=? AND (? IS NULL OR t.id IN (SELECT id FROM task_listing WHERE scope=?))
                   AND (? IS NULL OR coalesce(({}),0))
             FROM tasks t LEFT JOIN operations o ON o.id=json_extract(t.payload,'$.operation_id')
             WHERE t.archived=0 AND (t.state IN ('SUBMITTING','ACKNOWLEDGED','RUNNING','WAITING')
                     OR (t.state='UNKNOWN' AND json_extract(t.payload,'$.error')='stop_unknown'
                         AND json_extract(t.payload,'$.worker_abandoned_at') IS NULL))",
            super::task_index::OWNER_MATCH
        ))?;
        Ok(stmt.query_map(params![auth.device_id,auth.workspace_scope,auth.workspace_scope,auth.hub_event_owner,
            auth.hub_event_owner,auth.principal_id,auth.operation_owner().unwrap_or("")],
            |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn next_dispatch_observation(&self, after: i64) -> Result<Option<(i64, Value)>> {
        let mut stmt = self.db.prepare_cached(
            "SELECT rowid,id,json_extract(payload,'$.rust_dispatch.authority'),state,
                    coalesce(json_extract(payload,'$.native_message_id'),'')=''
                    AND (coalesce(json_extract(payload,'$.native_queued'),0)<>1
                      OR coalesce(json_extract(payload,'$.rust_native_checkpoint'),0)=1) FROM tasks
             WHERE rowid>?1 AND archived=0
               AND (state IN ('ACKNOWLEDGED','RUNNING','WAITING')
                 OR (state='UNKNOWN' AND json_extract(payload,'$.rust_recovery_pending')=1
                   AND json_type(payload,'$.rust_dispatch.authority')='object'))
             ORDER BY rowid LIMIT 1"
        )?;
        let row: Option<(i64, String, Option<String>, String, bool)> = stmt.query_row([after],
            |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?))).optional()?;
        row.map(|(rowid,id,authority,state,needs_receipt)| {
            let authority = authority.map(parse).transpose()?;
            Ok((rowid,json!({"authority":authority,"task_id":id,"state":state,"needs_receipt":needs_receipt})))
        }).transpose()
    }
}
