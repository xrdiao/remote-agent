use crate::store::{Store, field, now};
use crate::{Error, Result, crypto, policy};
use rusqlite::params;
use serde_json::{Value, json};

const MISSING: Error = Error::Code("agent_session_not_found");
const ACTIVE_FOR: i64 = 30 * 60 * 1000;
const RECENT_FOR: i64 = 7 * 24 * 60 * 60 * 1000;
const DIRECTORY_BATCH: usize = 128;
const GRAPH_LIMIT: i64 = 64;
const AGENT_FIELDS: &str = "id AS agent_id, computer_id, app, name, updated_at, active_until, retired_at";
const RECEIPT_FIELDS: &str = "seq AS cursor, id AS message_id, sender AS from_agent_id, recipient AS to_agent_id,
    reply_to AS reply_to_message_id, stored_at, delivered_at, read_at";

fn agent_status(mut row: Value, stamp: i64) -> Value {
    row["status"] = json!(if row["retired_at"].is_number() { "retired" }
        else if row["active_until"].as_i64().is_some_and(|until| until > stamp) { "active" }
        else { "offline" });
    row
}

impl Store {
    fn mailbox_node(&self, computer: &str) -> Result<Value> {
        let mut node = self.computer(computer)?;
        if !node.is_null() {
            // Mailboxes live at the Hub and remain usable when a Relay is offline.
            node["online"] = json!(true);
        }
        Ok(node)
    }

    pub(crate) fn mailbox_allows(&self, actor: &Value, row: &Value) -> Result<bool> {
        let node = self.mailbox_node(field(row, "computer_id")?)?;
        Ok(!actor.is_null() && row["node_key"] == node["public"]
            && policy::evaluate(actor, &node, "read", &Value::Null).is_none())
    }

    fn mailbox_contact(&self, actor: &Value, from: &Value, to: &Value) -> Result<bool> {
        let other = self.principal(field(to, "principal_id")?)?;
        Ok(self.mailbox_allows(actor, to)? && self.mailbox_allows(&other, to)?
            && self.mailbox_allows(&other, from)?)
    }

    pub(crate) fn mailbox_session(&self, principal: &str, id: &str, digest: &str) -> Result<Value> {
        self.get("SELECT * FROM agent_mailboxes WHERE id=? AND principal_id=? AND session_digest=?",
            params![id, principal, digest])
    }

    pub(crate) fn initialize_agent_mailboxes(&self) -> Result<()> {
        if !self.all("PRAGMA table_info(agent_mailboxes)", [])?.iter().any(|row| row["name"] == "active_until") {
            self.db.execute_batch("ALTER TABLE agent_mailboxes ADD COLUMN active_until INTEGER;
                ALTER TABLE agent_mailboxes ADD COLUMN retired_at INTEGER;
                ALTER TABLE agent_mailboxes ADD COLUMN native_workspace TEXT;")?;
            self.run("UPDATE agent_mailboxes SET active_until=updated_at+?", [ACTIVE_FOR])?;
        }
        self.db.execute_batch("
            CREATE INDEX IF NOT EXISTS agent_mailboxes_directory ON agent_mailboxes(id) WHERE retired_at IS NULL;
            CREATE INDEX IF NOT EXISTS agent_mailboxes_active ON agent_mailboxes(active_until,id) WHERE retired_at IS NULL;
            CREATE INDEX IF NOT EXISTS agent_messages_recent ON agent_messages(stored_at,sender,recipient);")?;
        Ok(())
    }

    fn touch_mailbox(&self, id: &str) -> Result<()> {
        let stamp = now();
        self.run("UPDATE agent_mailboxes SET updated_at=?,active_until=? WHERE id=? AND retired_at IS NULL",
            params![stamp, stamp + ACTIVE_FOR, id])?;
        Ok(())
    }

    pub fn agent_mailbox(&self, principal: &str, action: &str, input: &Value) -> Result<Value> {
        let actor = self.principal(principal)?;
        if !matches!(actor["role"].as_str(), Some("agent" | "owner")) {
            return Err(Error::Code("authentication_required"));
        }
        if matches!(action, "list_agent_sessions" | "read_inbox" | "authorize_mailbox_events") {
            return self.read_agent_mailbox(principal, &actor, action, input);
        }
        if actor["scope"] != "control" {
            return Err(Error::Code("scope_required"));
        }
        self.atomic(|| {
            let digest = field(input, "session_digest")?;
            let request = field(input, "client_request_id")?;
            let is_register = action == "register_agent";
            let session = if is_register {
                self.get("SELECT * FROM agent_mailboxes WHERE principal_id=? AND session_digest=?",
                    params![principal, digest])?
            } else {
                self.mailbox_session(principal, field(input, "agent_id")?, digest)?
            };
            if (!is_register || !session.is_null()) && (session.is_null() || !self.mailbox_allows(&actor, &session)?) {
                return Err(MISSING);
            }
            let owner = format!("agent-mailbox:{principal}:{digest}");
            let prior = self.mutation_prior(&owner, request, action, input)?;
            if !prior.is_null() {
                return Ok(json!({"result": prior}));
            }
            let mut event = Value::Null;
            let (result, changed) = if is_register {
                self.register_mailbox(principal, &actor, digest, input, &session)?
            } else {
                let id = field(&session, "id")?;
                let result = match action {
                    "update_agent" => self.update_mailbox(&session, input)?,
                    "send_agent_message" => {
                        if session["retired_at"].is_number() {
                            return Err(Error::Code("agent_session_retired"));
                        }
                        let result;
                        (result, event) = self.send_agent_message(&actor, &session, input)?;
                        self.touch_mailbox(id)?;
                        result
                    }
                    "ack_agent_message" => {
                        let result = self.ack_agent_message(id, input)?;
                        self.touch_mailbox(id)?;
                        result
                    }
                    _ => return Err(Error::Code("unsupported_hub_method")),
                };
                (result, true)
            };
            let result = self.mutation_save(&owner, request, action, input, &result)?;
            Ok(json!({"result": result, "changed": changed, "event": event}))
        })
    }

    fn register_mailbox(&self, principal: &str, actor: &Value, digest: &str, input: &Value, session: &Value)
        -> Result<(Value, bool)>
    {
        if !session.is_null() {
            for key in ["computer_id", "app", "native_thread_id", "native_window_id", "native_workspace"] {
                if input.get(key).is_some() && !session[key].is_null() && session[key] != input[key] {
                    return Err(Error::Code("agent_session_conflict"));
                }
            }
            if input["native_thread_id"].is_string() && session["native_thread_id"].is_null() {
                return Err(Error::Code("agent_session_conflict"));
            }
            let id = field(session, "id")?;
            let active = session["retired_at"].is_null();
            if active {
                self.touch_mailbox(id)?;
            }
            return Ok((self.mailbox_agent(id)?, active));
        }
        if ["computer_id", "app", "name"].into_iter().any(|key| !input[key].is_string()) {
            return Err(Error::Code("agent_registration_fields_required"));
        }
        let computer = field(input, "computer_id")?;
        let node = self.mailbox_node(computer)?;
        if let Some(reason) = policy::evaluate(actor, &node, "read", &Value::Null) {
            return Err(Error::Code(reason));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let stamp = now();
        self.run("INSERT INTO agent_mailboxes
            (id, principal_id, session_digest, computer_id, node_key, app, name, native_thread_id, native_window_id,
             native_workspace, updated_at, active_until)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![id, principal, digest, computer, field(&node, "public")?, field(input, "app")?,
                field(input, "name")?, input["native_thread_id"].as_str(), input["native_window_id"].as_str(),
                input["native_workspace"].as_str(), stamp, stamp + ACTIVE_FOR])?;
        Ok((self.mailbox_agent(&id)?, true))
    }

    fn update_mailbox(&self, session: &Value, input: &Value) -> Result<Value> {
        let id = field(session, "id")?;
        let stamp = now();
        let status = input["status"].as_str();
        self.run("UPDATE agent_mailboxes SET name=coalesce(?1,name), updated_at=?2,
            active_until=CASE ?3 WHEN 'active' THEN ?4 WHEN 'offline' THEN NULL WHEN 'retired' THEN NULL ELSE active_until END,
            retired_at=CASE ?3 WHEN 'active' THEN NULL WHEN 'retired' THEN coalesce(retired_at,?2) ELSE retired_at END
            WHERE id=?5", params![input["name"].as_str(), stamp, status, stamp + ACTIVE_FOR, id])?;
        self.mailbox_agent(id)
    }

    fn mailbox_agent(&self, id: &str) -> Result<Value> {
        let row = self.get(&format!("SELECT {AGENT_FIELDS} FROM agent_mailboxes WHERE id=?"), [id])?;
        Ok(agent_status(row, now()))
    }

    fn send_agent_message(&self, actor: &Value, from: &Value, input: &Value) -> Result<(Value, Value)> {
        let sender = field(from, "id")?;
        // Resolve replies inside the same transaction as the receipt and insertion.
        let reply = input["reply_to_message_id"].as_str();
        let original;
        let recipient = if let Some(reply_id) = reply {
            original = self.get("SELECT sender FROM agent_messages WHERE id=? AND recipient=?",
                params![reply_id, sender])?;
            let peer = original["sender"].as_str().ok_or(Error::Code("agent_message_not_found"))?;
            if input["to_agent_id"].as_str().is_some_and(|id| id != peer) {
                return Err(Error::Code("agent_message_not_found"));
            }
            peer
        } else {
            field(input, "to_agent_id")?
        };
        let to = self.get("SELECT * FROM agent_mailboxes WHERE id=?", [recipient])?;
        if to.is_null() || !self.mailbox_contact(actor, from, &to)? {
            return Err(MISSING);
        }
        if to["retired_at"].is_number() {
            return Err(Error::Code("agent_session_retired"));
        }
        let id = uuid::Uuid::new_v4().to_string();
        self.run("INSERT INTO agent_messages (id, sender, recipient, reply_to, body, stored_at) VALUES (?, ?, ?, ?, ?, ?)",
            params![id, sender, recipient, reply, field(input, "body")?, now()])?;
        let receipt = self.message_receipt(&id)?;
        let key = crypto::digest(field(&to, "node_key")?);
        // The reminder and write receipt commit with the message. The body stays in agent_messages.
        let event = self.append(field(&to, "computer_id")?, "mailbox.message", &json!({
            "recipient_owner": to["principal_id"], "agent_id": recipient, "message_id": id,
            "mailbox_cursor": receipt["cursor"], "at": receipt["stored_at"],
        }), Some(&format!("mailbox:{id}")), Some(&key))?;
        Ok((receipt, event))
    }

    fn message_receipt(&self, id: &str) -> Result<Value> {
        self.get(&format!("SELECT {RECEIPT_FIELDS} FROM agent_messages WHERE id=?"), [id])
    }

    fn ack_agent_message(&self, recipient: &str, input: &Value) -> Result<Value> {
        let id = field(input, "message_id")?;
        let read = input["state"] == "read";
        let stamp = now();
        let changed = self.run("UPDATE agent_messages
            SET delivered_at=coalesce(delivered_at, ?1),
                read_at=CASE WHEN ?2 THEN coalesce(read_at, ?1) ELSE read_at END
            WHERE id=?3 AND recipient=?4", params![stamp, read, id, recipient])?;
        if changed == 0 {
            return Err(Error::Code("agent_message_not_found"));
        }
        self.message_receipt(id)
    }

    fn read_agent_mailbox(&self, principal: &str, actor: &Value, action: &str, input: &Value) -> Result<Value> {
        let id = field(input, "agent_id")?;
        let caller = self.mailbox_session(principal, id, field(input, "session_digest")?)?;
        if caller.is_null() || !self.mailbox_allows(actor, &caller)? {
            return Err(MISSING);
        }
        if action == "authorize_mailbox_events" {
            return Ok(json!({"authorized": caller["computer_id"] == input["computer_id"]}));
        }
        let limit = input["limit"].as_u64().unwrap_or(10) as usize;
        if action == "list_agent_sessions" {
            return self.mailbox_directory(actor, &caller, input, limit);
        }
        let before = input["before_cursor"].as_i64();
        let after = input["after_cursor"].as_i64();
        if before.is_some() && after.is_some() {
            return Err(Error::Code("invalid_args"));
        }
        let filter = if input["direction"] == "outbox" { "sender" } else { "recipient" };
        let (comparison, order, cursor) = match before {
            Some(cursor) => ("<", "DESC", cursor),
            None => (">", "ASC", after.unwrap_or(0)),
        };
        let select = format!("SELECT {RECEIPT_FIELDS}, body FROM agent_messages
            WHERE {filter}=? AND seq{comparison}? ORDER BY seq {order} LIMIT ?");
        let mut rows = self.all(&select, params![id, cursor, limit + 1])?;
        let has_more = rows.len() > limit;
        rows.truncate(limit);
        let next_cursor = rows.last().and_then(|row| row["cursor"].as_i64()).unwrap_or(cursor);
        Ok(json!({"messages":rows,"next_cursor":next_cursor,"has_more":has_more}))
    }

    fn mailbox_directory(&self, actor: &Value, caller: &Value, input: &Value, limit: usize) -> Result<Value> {
        let stamp = now();
        let after = input["after_agent_id"].as_str().unwrap_or("");
        let cutoff = if input["visibility"] == "all" { 0 } else { stamp - RECENT_FOR };
        let candidates = self.all(
            "SELECT id, principal_id, computer_id, node_key, app, name, updated_at, active_until, retired_at
             FROM agent_mailboxes WHERE retired_at IS NULL AND id>? AND updated_at>=?
             ORDER BY id LIMIT ?", params![after, cutoff, DIRECTORY_BATCH + 1])?;
        let mut agents = Vec::new();
        let mut next = Value::Null;
        for (index, row) in candidates.iter().take(DIRECTORY_BATCH).enumerate() {
            if self.mailbox_contact(actor, caller, row)? {
                agents.push(agent_status(json!({"agent_id":row["id"],"computer_id":row["computer_id"],
                    "app":row["app"],"name":row["name"],"updated_at":row["updated_at"],
                    "active_until":row["active_until"],"retired_at":row["retired_at"]}), stamp));
            }
            if index + 1 < candidates.len() {
                next = row["id"].clone();
            } else {
                next = Value::Null;
            }
            if agents.len() == limit {
                break;
            }
        }
        Ok(json!({"agents":agents,"next_after_agent_id":next}))
    }

    fn graph_agent(&self, id: &str, stamp: i64, include_retired: bool) -> Result<Value> {
        let row = self.get("SELECT * FROM agent_mailboxes WHERE id=?", [id])?;
        if row.is_null() || (!include_retired && row["retired_at"].is_number()) {
            return Ok(Value::Null);
        }
        let actor = self.principal(field(&row, "principal_id")?)?;
        if !self.mailbox_allows(&actor, &row)? {
            return Ok(Value::Null);
        }
        Ok(agent_status(json!({"agent_id":row["id"],"computer_id":row["computer_id"],"app":row["app"],
            "name":row["name"],"native_thread_id":row["native_thread_id"],"native_window_id":row["native_window_id"],
            "native_workspace":row["native_workspace"],"active_until":row["active_until"],
            "retired_at":row["retired_at"]}), stamp))
    }

    pub fn agent_graph(&self, before: Option<i64>) -> Result<Value> {
        let stamp = now();
        // Select the latest receipt per direction before applying the page limit.
        // One busy pair cannot consume the other pairs' slots.
        let pairs = self.all("WITH latest AS (
            SELECT sender, recipient, max(seq) AS cursor FROM agent_messages
            WHERE stored_at>=?1 GROUP BY sender, recipient HAVING max(seq)<?2
          ) SELECT latest.cursor FROM latest
            JOIN agent_mailboxes a ON a.id=latest.sender AND a.retired_at IS NULL
            JOIN agent_mailboxes b ON b.id=latest.recipient AND b.retired_at IS NULL
            JOIN principals pa ON pa.id=a.principal_id JOIN principals pb ON pb.id=b.principal_id
            JOIN nodes na ON na.computer_id=a.computer_id AND na.public_key=a.node_key AND na.inbound<>'off'
            JOIN nodes nb ON nb.computer_id=b.computer_id AND nb.public_key=b.node_key AND nb.inbound<>'off'
            ORDER BY latest.cursor DESC LIMIT ?3",
            params![stamp - RECENT_FOR, before.unwrap_or(i64::MAX), GRAPH_LIMIT + 1])?;
        let mut agents = std::collections::BTreeMap::new();
        let mut messages = Vec::new();
        let select = format!("SELECT {RECEIPT_FIELDS} FROM agent_messages WHERE seq=?");
        for pair in pairs.iter().take(GRAPH_LIMIT as usize) {
            let row = self.get(&select, [pair["cursor"].as_i64()])?;
            for key in ["from_agent_id", "to_agent_id"] {
                let id = field(&row, key)?;
                if !agents.contains_key(id) {
                    agents.insert(id.to_owned(), self.graph_agent(id, stamp, false)?);
                }
            }
            if ["from_agent_id", "to_agent_id"].into_iter()
                .all(|key| row[key].as_str().is_some_and(|id| !agents[id].is_null())) {
                messages.push(row);
            }
        }
        if before.is_none() {
            let recent = self.all("SELECT m.id FROM agent_mailboxes m
                JOIN principals p ON p.id=m.principal_id
                JOIN nodes n ON n.computer_id=m.computer_id AND n.public_key=m.node_key AND n.inbound<>'off'
                WHERE m.retired_at IS NULL AND m.active_until>? ORDER BY m.active_until DESC,m.id DESC LIMIT ?",
                params![stamp, GRAPH_LIMIT])?;
            for row in recent {
                let id = field(&row, "id")?;
                if !agents.contains_key(id) {
                    agents.insert(id.to_owned(), self.graph_agent(id, stamp, false)?);
                }
            }
        }
        let next = (pairs.len() > GRAPH_LIMIT as usize).then(|| pairs[GRAPH_LIMIT as usize - 1]["cursor"].clone());
        let agents: Vec<_> = agents.into_values().filter(|row| !row.is_null()).collect();
        Ok(json!({"agents":agents,"messages":messages,"next_before_cursor":next}))
    }

    pub fn agent_graph_history(&self, id: &str, before: Option<i64>) -> Result<Value> {
        let stamp = now();
        let participant = self.graph_agent(id, stamp, true)?;
        if participant.is_null() {
            return Err(MISSING);
        }
        let cursor = before.unwrap_or(i64::MAX);
        let mut messages = Vec::new();
        const LIMIT: usize = 20;
        for side in ["sender", "recipient"] {
            let select = format!("SELECT {RECEIPT_FIELDS} FROM agent_messages
                WHERE {side}=? AND seq<? ORDER BY seq DESC LIMIT ?");
            messages.extend(self.all(&select, params![id, cursor, LIMIT + 1])?);
        }
        messages.sort_by_key(|row| std::cmp::Reverse(row["cursor"].as_i64()));
        messages.dedup_by(|a, b| a["cursor"] == b["cursor"]);
        let next = (messages.len() > LIMIT).then(|| messages[LIMIT - 1]["cursor"].clone());
        messages.truncate(LIMIT);
        let mut authorized = Vec::new();
        let mut peers = std::collections::HashMap::from([(id.to_owned(), participant)]);
        for mut row in messages {
            let mut visible = true;
            for (key, name) in [("from_agent_id", "from_name"), ("to_agent_id", "to_name")] {
                let peer = field(&row, key)?.to_owned();
                if !peers.contains_key(&peer) {
                    peers.insert(peer.clone(), self.graph_agent(&peer, stamp, true)?);
                }
                if peers[&peer].is_null() {
                    visible = false;
                    break;
                }
                row[name] = peers[&peer]["name"].clone();
            }
            if visible {
                authorized.push(row);
            }
        }
        Ok(json!({"messages":authorized,"next_before_cursor":next}))
    }
}
