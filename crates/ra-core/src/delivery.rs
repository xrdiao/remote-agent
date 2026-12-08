use super::*;

impl Ledger {
    pub fn delivery(&mut self, action: &str, input: &Value) -> Result<Value> {
        match action {
            "head" => Ok(json!(self.db.query_row("SELECT coalesce(max(rowid),0) FROM outbox", [], |row| row.get::<_,i64>(0))?)),
            "list" => {
                let after = input["after"].as_i64().unwrap_or(0);
                let pending = input["pending"] == true;
                let limit = input["limit"].as_i64().unwrap_or(100).clamp(1, 250);
                let mut query = self.db.prepare_cached(
                    "SELECT o.rowid, o.payload, t.device, t.app, t.payload FROM outbox o
                     JOIN tasks t ON t.id = o.task_id WHERE o.rowid > ?1 AND t.archived = 0
                     ORDER BY o.rowid LIMIT ?2")?;
                let mut rows = query.query(params![after,limit])?;
                let mut events = Vec::new();
                let mut cursor = after;
                let mut count = 0;
                while let Some(row) = rows.next()? {
                    count += 1;
                    cursor = row.get(0)?;
                    let device: String = row.get(2)?;
                    let app: String = row.get(3)?;
                    let task = parse(row.get(4)?)?;
                    let mut event = parse(row.get(1)?)?;
                    if event["owner"] != device || event["app"] != app || event["project"] != task["project"] {
                        continue;
                    }
                    if !event["deliveries"].is_object() { event["deliveries"] = json!({}); }
                    if pending && event["deliveries"].as_object().is_some_and(|items|
                        items.values().any(|item| item["state"] == "accepted")) { continue; }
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
                let Some(raw) = raw else { return Ok(json!([])); };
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
                     WHERE o.id=?1 AND t.id=?2 AND t.device=?3 AND t.archived=0",params![id,task,owner],
                    |row| Ok((row.get::<_, String>(0)?,row.get::<_, String>(1)?))).optional()?;
                let Some((event,record)) = row else { return Err(Error::invalid("outbound_event_identity_changed")); };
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
