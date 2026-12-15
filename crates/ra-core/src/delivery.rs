use super::*;

// One sequence for both Core task transitions and durable Fusion document transitions.
// Preserve existing rowids so persisted Hub consumption offsets remain valid.
pub(super) fn initialize(db: &Connection) -> Result<()> {
    let migrated: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('outbox') WHERE name='fusion_key')", [], |r| r.get(0))?;
    if !migrated {
        db.execute_batch(
        "CREATE TABLE outbox_next (
            id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(id),
            payload TEXT NOT NULL CHECK(json_valid(payload)), fusion_key TEXT,
            CHECK((task_id IS NULL) != (fusion_key IS NULL))
         ) STRICT;
         INSERT INTO outbox_next(rowid,id,task_id,payload) SELECT rowid,id,task_id,payload FROM outbox;
         DROP TABLE outbox;
         ALTER TABLE outbox_next RENAME TO outbox;
         CREATE INDEX outbox_by_task ON outbox(task_id);"
        )?;
        let mut stmt = db.prepare("SELECT key,payload FROM documents WHERE collection='workbench-v2'")?;
        let docs = stmt.query_map([], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?
            .collect::<std::result::Result<Vec<_>,_>>()?;
        drop(stmt);
        for (key, payload) in docs { write_fusion_outbox(db, &key, &parse(payload)?)?; }
    }
    let transition_projection: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('outbox') WHERE name='hub_only')", [], |r| r.get(0))?;
    if !transition_projection {
        db.execute_batch(include_str!("hub_task_events.sql"))?;
    }
    let projected: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM core_metadata WHERE key='fusion_main_webhook_v1')",
        [], |row| row.get(0),
    )?;
    if !projected {
        {
            let mut stmt = db.prepare("SELECT key,payload FROM documents WHERE collection='workbench-v2'")?;
            let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
            for row in rows {
                let (key, document) = row?;
                write_fusion_outbox(db, &key, &parse(document)?)?;
            }
        }
        db.execute("INSERT INTO core_metadata VALUES ('fusion_main_webhook_v1','1')", [])?;
    }
    Ok(())
}

// A batch is submitted before a controller exists. Only its consumed result
// events can establish the binding of a later review turn to the original work.
fn batch_review_work<'a>(run: &'a Value, main: &Value) -> Option<&'a str> {
    if main["batchReview"] != true || main["origin"] != "events" { return None; }
    let ids = main["eventIds"].as_array()?;
    let events = run["events"].as_array()?;
    let event_for = |id: &Value| events.iter().find(|event| event["id"] == *id);
    let work_id = event_for(ids.first()?)?["data"]["workId"].as_str()?;
    if work_id.is_empty() || main["workId"].as_str().is_some_and(|id| !id.is_empty() && id != work_id)
        || main["workExecutions"].as_array().is_some_and(|rows| rows.iter().any(|row| row["workId"] != work_id)) {
        return None;
    }
    let batch = &run["works"].as_array()?.iter().find(|row| row["id"] == work_id)?["initialBatch"];
    let receipt = &batch["receipt"];
    let batch_id = receipt["batch_id"].as_str()?;
    if batch["requestId"].as_str()?.is_empty() || batch_id.is_empty()
        || receipt["run_id"] != run["id"] || receipt["work_id"] != work_id { return None; }
    let mut matched = false;
    for id in ids {
        let event = event_for(id)?;
        let data = &event["data"];
        if data["workId"] != work_id { return None; }
        if !matches!(event["type"].as_str(), Some("task_result" | "native_error"))
            || event["deliveredTo"] != main["native"]["turnId"] { continue; }
        let task_id = data["taskId"].as_str()?;
        let dispatch = data["attemptId"].as_str()?;
        if !task_id.is_empty() && !dispatch.is_empty()
            && receipt["attempts"].as_array()?.iter().any(|item| item["taskId"] == task_id && item["attemptId"] == dispatch)
            && run["attempts"].as_array()?.iter().any(|task| task["kind"] == "task" && task["id"] == dispatch
                && task["taskId"] == task_id && task["batchId"] == batch_id && task["workId"] == work_id
                && task["endedAt"].is_u64()) { matched = true; }
    }
    matched.then_some(work_id)
}

pub(super) fn write_fusion_outbox(db: &Connection, key: &str, run: &Value) -> Result<()> {
    let (Some(owner), Some(run_id), Some(attempts), Some(works), Some(bindings)) =
        (run["deviceId"].as_str(),run["id"].as_str(),run["attempts"].as_array(),run["works"].as_array(),run["bindings"].as_array())
        else { return Ok(()); };
    for attempt in attempts {
        if attempt["kind"] == "main" {
            let authority = &run["externalAuthority"];
            let work_id = if attempt["externalRequestId"].is_string() {
                attempt["workId"].as_str()
            } else {
                batch_review_work(run, attempt)
            };
            let (Some(hub_owner), Some(work_id), Some(binding_id), Some(attempt_id), Some(app), Some(at)) = (
                authority["hub_event_owner"].as_str(), work_id, attempt["bindingId"].as_str(),
                attempt["id"].as_str(), attempt["app"].as_str(), attempt["endedAt"].as_u64(),
            ) else { continue; };
            if hub_owner.is_empty() || work_id.is_empty() || run["projectScoped"] != true { continue; }
            let Some(work) = works.iter().find(|row| row["id"] == work_id) else { continue; };
            let project = &work["project"];
            let Some(root) = project["root"].as_str() else { continue; };
            let Some(binding) = bindings.iter().find(|row| row["id"] == binding_id) else { continue; };
            let native = &attempt["native"];
            let terminal = &attempt["nativeTerminal"];
            let observed = &terminal["native"];
            if project["host"].as_str().is_some_and(|host| !host.is_empty())
                || binding["remote"].is_object() || binding["remote"] == true
                || binding["role"] != "main" || binding["app"] != app || binding["project"]["id"] != project["id"]
                || native["threadId"] != binding["threadId"] || !native["threadId"].is_string()
                || !native["turnId"].is_string() || !native["messageId"].is_string()
                || ["threadId", "turnId", "messageId"].iter().any(|id| native[*id] != observed[*id])
                || !terminal["supersededBy"].is_null() { continue; }
            let state = if terminal["confirmedCancellation"] == true { "cancelled" }
                else if terminal["completed"] == true && terminal["error"].as_str() == Some("") { "completed" }
                else if terminal["stopped"] == false && terminal["error"].as_str().is_some_and(|error| !error.is_empty()) { "failed" }
                else { continue; };
            let name = "fusion.main_terminal";
            let id = format!("evt_{}", crate::wire::hash(&json!([owner, "fusion", work_id, run_id, attempt_id, name, attempt_id])));
            let mut event = json!({"owner":owner,"source":"fusion","app":app,"project":root,"hub_event_owner":hub_owner,
                "taskId":work_id,"runId":run_id,"attemptId":attempt_id,"name":name,"state":state,"occurrence":attempt_id,"at":at});
            let delivery = work["deliveries"].as_array().and_then(|items| items.iter().rev()
                .find(|delivery| delivery["mainAttemptId"] == attempt_id));
            if let Some(summary) = delivery.and_then(|delivery| delivery["summary"].as_str())
                .or_else(|| attempt["result"]["text"].as_str()).or_else(|| terminal["error"].as_str()) {
                event["channel_result"] = json!(summary.chars().take(3200).collect::<String>());
            }
            db.execute("INSERT INTO outbox(id,task_id,payload,fusion_key,hub_only) VALUES(?1,NULL,?2,?3,1) ON CONFLICT(id) DO NOTHING",
                params![id,event.to_string(),key])?;
            continue;
        }
        let saved = &attempt["outboundEvent"];
        let (Some(task_id),Some(attempt_id),Some(app),Some(kind),Some(state),Some(at)) =
            (attempt["taskId"].as_str(),attempt["id"].as_str(),attempt["app"].as_str(),
             saved["type"].as_str(),saved["state"].as_str(),saved["at"].as_u64()) else { continue; };
        if attempt["kind"] != "task" || task_id.is_empty() ||
           !matches!(kind,"approval_required"|"question_required"|"blocked"|"completed"|"failed"|"cancelled") ||
           saved["occurrence"].is_null() { continue; }
        let Some(work) = works.iter().find(|w| w["id"] == attempt["workId"]) else { continue; };
        let project = &work["project"];
        if project["host"].as_str().is_some_and(|v| !v.is_empty()) { continue; }
        let Some(root) = project["root"].as_str() else { continue; };
        let binding = bindings.iter().find(|b| b["id"] == attempt["bindingId"]);
        if binding.is_some_and(|b| (b["remote"].is_object() || b["remote"] == true) || b["app"] != app || b["project"]["id"] != project["id"]) ||
           attempt["native"]["threadId"].as_str().is_some_and(|id| Some(id) != binding.and_then(|b| b["threadId"].as_str())) { continue; }
        let name = format!("task.{kind}");
        let id = format!("evt_{}",crate::wire::hash(&json!([owner,"fusion",task_id,run_id,attempt_id,name,saved["occurrence"]])));
        if saved["eventId"].as_str().is_some_and(|v| v != id) { continue; }
        let mut event = json!({"owner":owner,"source":"fusion","app":app,"project":root,
            "taskId":task_id,"runId":run_id,"attemptId":attempt_id,"name":name,"state":state,
            "occurrence":saved["occurrence"],"at":at,"deliveries":saved["deliveries"],
            "threadId":binding.map(|b| &b["threadId"]),"nativeMessageId":attempt["native"]["messageId"],
            "nativeTurnId":attempt["native"]["turnId"],"continuation":saved["continuation"]});
        if let Some(owner) = run["externalAuthority"]["hub_event_owner"].as_str() { event["hub_event_owner"]=json!(owner); }
        db.execute("INSERT INTO outbox(id,task_id,payload,fusion_key) VALUES(?1,NULL,?2,?3) ON CONFLICT(id) DO NOTHING",
            params![id,event.to_string(),key])?;
    }
    Ok(())
}


pub(super) fn write_feedback_outbox(db: &Connection, key: &str, report: &Value) -> Result<()> {
    let resolved = report["resolution"].is_object();
    let name = if resolved { "feedback.resolved" } else { "feedback.received" };
    let state = if resolved { &report["resolution"]["disposition"] } else { &json!("received") };
    let at = if resolved { &report["resolvedAt"] } else { &report["at"] };
    let owner = required(report, "owner")?;
    let id = format!("evt_{}", crate::wire::hash(&json!([owner, "feedback", key, null, null, name, name])));
    let mut event = json!({
        "owner": owner, "source": "feedback", "taskId": key, "app": report["app"],
        "project": report["project"], "reporter": report["reporter"], "at": at, "name": name, "state": state,
        "occurrence": name, "deliveries": {}
    });
    if resolved { event["summary"] = report["resolution"]["summary"].clone(); }
    if let Some(owner) = string(report, "hubOwner") { event["hub_event_owner"] = json!(owner); }
    db.execute(
        "INSERT INTO outbox(id,task_id,payload,fusion_key) VALUES(?1,NULL,?2,?3) ON CONFLICT(id) DO NOTHING",
        params![id, event.to_string(), key])?;
    Ok(())
}

pub(super) fn write_work_feedback_outbox(db: &Connection, key: &str, batch: &Value) -> Result<()> {
    let Some(id) = batch["reports"].as_array().and_then(|rows| rows.first()).and_then(Value::as_str) else { return Ok(()); };
    let owner = required(batch, "owner")?;
    let name = "feedback.batch_ready";
    let event_id = format!("evt_{}", crate::wire::hash(&json!([owner, "feedback", id, null, null, name, name])));
    let event = json!({
        "owner": owner, "source": "feedback", "taskId": id, "app": batch["app"],
        "project": batch["project"], "at": batch["readyAt"], "name": name, "state": "ready",
        "occurrence": name, "hub_event_owner": required(batch, "workPrincipal")?
    });
    db.execute(
        "INSERT INTO outbox(id,task_id,payload,fusion_key,hub_only) VALUES(?1,NULL,?2,?3,1) ON CONFLICT(id) DO NOTHING",
        params![event_id, event.to_string(), key])?;
    Ok(())
}

impl Ledger {
    pub fn delivery(&mut self, action: &str, input: &Value) -> Result<Value> {
        match action {
            "head" => Ok(json!(self.db.query_row("SELECT coalesce(max(rowid),0) FROM outbox", [], |row| row.get::<_,i64>(0))?)),
            "list" => {
                let after = input["after"].as_i64().unwrap_or(0);
                let pending = input["pending"] == true;
                let hub = input["hub"] == true;
                let limit = input["limit"].as_i64().unwrap_or(100).clamp(1, 250);
                let mut query = self.db.prepare_cached(
                    "SELECT o.rowid, o.payload, t.device, t.app, t.payload, o.fusion_key, o.hub_only, t.state FROM outbox o
                     LEFT JOIN tasks t ON t.id = o.task_id WHERE o.rowid > ?1 AND
                       ((o.fusion_key IS NOT NULL AND (?3 OR json_extract(o.payload,'$.source') IN ('feedback','gate'))) OR
                        (o.task_id IS NOT NULL AND (?3 OR (t.archived = 0 AND o.hub_only = 0))))
                     ORDER BY o.rowid LIMIT ?2")?;
                let mut rows = query.query(params![after,limit,hub])?;
                let mut events = Vec::new();
                let mut cursor = after;
                let mut count = 0;
                while let Some(row) = rows.next()? {
                    count += 1;
                    cursor = row.get(0)?;
                    let mut event = parse(row.get(1)?)?;
                    if row.get::<_,Option<String>>(5)?.is_some() {
                        event["hub_cursor"]=json!(cursor);
                        events.push(event);
                        continue;
                    }
                    let device: String = row.get(2)?;
                    let app: String = row.get(3)?;
                    let task = parse(row.get(4)?)?;
                    if event["owner"] != device || event["app"] != app || event["project"] != task["project"] {
                        continue;
                    }
                    if !event["deliveries"].is_object() { event["deliveries"] = json!({}); }
                    if pending && event["deliveries"].as_object().is_some_and(|items|
                        items.values().any(|item| item["state"] == "accepted")) { continue; }
                    if hub {
                        event["hub_cursor"]=json!(cursor);
                        if event.get("hub_event_owner").is_none() && !row.get::<_,bool>(6)? {
                            if let Some(owner)=string(&task,"hub_event_owner") { event["hub_event_owner"]=json!(owner); }
                        }
                        let state: String = row.get(7)?;
                        if event["hub_event_owner"].is_string() &&
                            matches!(event["name"].as_str(), Some("task.completed"|"task.failed"|"task.cancelled"))
                            && event["state"].as_str().is_some_and(|value| state.eq_ignore_ascii_case(value)) {
                            if let Some(summary) = string(&task, "output").or_else(|| string(&task, "error")) {
                                event["channel_result"] = json!(summary.chars().take(3200).collect::<String>());
                            }
                        }
                    }
                    events.push(event);
                }
                Ok(json!({"events":events,"cursor":cursor,"more":count == limit}))
            }
            "active_tasks" => {
                let mut query = self.db.prepare_cached(
                    "SELECT id, device, app, state, json_extract(payload,'$.thread_id'),
                            json_extract(payload,'$.window_id'), json_extract(payload,'$.project'),
                            json_type(payload,'$.exclusive_approval_client')='text'
                            AND coalesce(json_extract(payload,'$.dispatch_isolation.status'),'')<>'released'
                     FROM tasks WHERE archived=0 AND state IN ('SUBMITTING','ACKNOWLEDGED','RUNNING','WAITING')")?;
                let rows = query.query_map([], |row| Ok(json!({
                    "id":row.get::<_,String>(0)?,"owner":row.get::<_,String>(1)?,"app":row.get::<_,String>(2)?,
                    "status":row.get::<_,String>(3)?,"threadId":row.get::<_,Option<String>>(4)?,
                    "windowId":row.get::<_,Option<String>>(5)?,"project":row.get::<_,Option<String>>(6)?,
                    "exclusiveApproval":row.get::<_,Option<bool>>(7)?.unwrap_or(false),
                    "reserved":true,"occupies":true
                })))?.collect::<std::result::Result<Vec<_>,_>>()?;
                Ok(json!(rows))
            }
            "continuations" => {
                let owner = required(input, "owner")?;
                let mut stmt = self.db.prepare_cached(
                    "SELECT payload FROM tasks WHERE device=?1 AND archived=0 AND state='UNKNOWN'
                       AND json_type(payload,'$.pending_continuation.task_id')='text' ORDER BY rowid")?;
                let rows = stmt.query_map([owner], |row| row.get::<_, String>(0))?
                    .collect::<std::result::Result<Vec<_>, _>>()?;
                Ok(json!(rows.into_iter().map(parse).collect::<Result<Vec<_>>>()?))
            }
            "task" => {
                let owner = required(input, "owner")?;
                let task = required(input, "taskId")?;
                let raw: Option<String> = self.db.query_row(
                    "SELECT payload FROM tasks WHERE id=?1 AND device=?2 AND archived=0",
                    params![task, owner], |row| row.get(0)).optional()?;
                let Some(raw) = raw else {
                    let feedback = self.db.query_row(
                        "SELECT payload FROM documents WHERE collection='ra-feedback' AND key=?1
                         AND json_extract(payload,'$.kind')='report' AND json_extract(payload,'$.owner')=?2",
                        params![task,owner], |row| row.get::<_,String>(0)).optional()?;
                    let Some(feedback) = feedback else { return Ok(json!([])); };
                    let row = parse(feedback)?;
                    return Ok(json!([{"taskId":task,"owner":owner,"source":"feedback",
                        "reporter":row["reporter"],"project":row["project"],"app":row["app"]}]));
                };
                let row = parse(raw)?;
                Ok(json!([{"taskId":task,"owner":owner,"source":"mcp",
                    "project":row["project"],"projectScope":row["project_scope"],"app":row["app"],"threadId":row["thread_id"]}]))
            }
            "record" => {
                let owner = required(input, "owner")?;
                let task = required(input, "task_id")?;
                let posted = &input["event"];
                let id = required(posted, "eventId")?;
                let subscription = required(input, "subscription_id")?;
                let tx = self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let row = tx.query_row(
                    "SELECT o.payload,t.payload FROM outbox o JOIN tasks t ON o.task_id=t.id
                     WHERE o.id=?1 AND t.id=?2 AND t.device=?3 AND t.archived=0 AND o.hub_only=0",params![id,task,owner],
                    |row| Ok((row.get::<_, String>(0)?,row.get::<_, String>(1)?))).optional()?;
                let Some((event,record)) = row else {
                    let feedback = tx.query_row(
                        "SELECT payload FROM outbox WHERE id=?1 AND fusion_key=?2
                         AND json_extract(payload,'$.source')='feedback'
                         AND json_extract(payload,'$.owner')=?3",
                        params![id,task,owner], |row| row.get::<_,String>(0)).optional()?;
                    let Some(feedback) = feedback else { return Err(Error::invalid("outbound_event_identity_changed")); };
                    let mut event = parse(feedback)?;
                    if event["name"] != "feedback.resolved" || event["name"] != posted["name"]
                        || event["app"] != posted["data"]["app"] || event["source"] != posted["data"]["source"]
                        || event["at"] != input["at"] {
                        return Err(Error::invalid("outbound_event_identity_changed"));
                    }
                    event["deliveries"][subscription] = input["outcome"].clone();
                    tx.execute("UPDATE outbox SET payload=?2 WHERE id=?1",params![id,event.to_string()])?;
                    tx.commit()?;
                    return Ok(Value::Null);
                };
                let mut event = parse(event)?;
                let mut record = parse(record)?;
                if event["name"] != posted["name"] || event["app"] != posted["data"]["app"]
                    || event["source"] != posted["data"]["source"]
                    || string(&event,"threadId").unwrap_or("") != string(&posted["data"],"thread_id").unwrap_or("")
                    || event["at"] != input["at"] {
                    return Err(Error::invalid("outbound_event_identity_changed"));
                }
                if !event["deliveries"].is_object() { event["deliveries"] = json!({}); }
                event["deliveries"][subscription] = input["outcome"].clone();
                if let Some(events) = record["outbound_events"].as_array_mut() {
                    for item in events.iter_mut() {
                        if item["name"] == event["name"] && item["occurrence"] == event["occurrence"] && item["at"] == event["at"] {
                            *item = event.clone();
                        }
                    }
                }
                if record["desktop_callback"]["type"].as_str().is_some_and(|kind|
                    string(&event,"name").is_some_and(|name| name.strip_prefix("task.") == Some(kind)))
                    && record["desktop_callback"]["at"] == event["at"] {
                    record["desktop_callback"]["deliveries"] = event["deliveries"].clone();
                }
                tx.execute("UPDATE outbox SET payload=?2 WHERE id=?1",params![id,event.to_string()])?;
                tx.execute("UPDATE tasks SET payload=?2 WHERE id=?1",params![task,record.to_string()])?;
                tx.commit()?;
                Ok(Value::Null)
            }
            _ => Err(Error::invalid("method_not_found")),
        }
    }
}
