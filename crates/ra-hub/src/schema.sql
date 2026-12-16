PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS hub_meta (id INTEGER PRIMARY KEY CHECK(id=1), private_key TEXT NOT NULL,
      public_key TEXT NOT NULL, recovery_digest TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS nodes (computer_id TEXT PRIMARY KEY, public_key TEXT NOT NULL UNIQUE,
      alias TEXT NOT NULL UNIQUE, tags_json TEXT NOT NULL, inbound TEXT NOT NULL CHECK(inbound IN ('off','read','control')),
      can_control_peers INTEGER NOT NULL, peer_targets_json TEXT NOT NULL, platform TEXT, root TEXT,
      relay_version TEXT, last_seen_at INTEGER, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS principals (id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('owner','agent','node_agent')),
      label TEXT NOT NULL, public_key_or_client TEXT NOT NULL, origin TEXT NOT NULL,
      scope TEXT NOT NULL CHECK(scope IN ('read','control')), targets_json TEXT NOT NULL,
      can_initiate_pairing INTEGER NOT NULL, last_seen_at INTEGER, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS receipts (id INTEGER PRIMARY KEY, computer_id TEXT NOT NULL, principal_id TEXT NOT NULL,
      action TEXT NOT NULL, operation_id TEXT, request_digest TEXT NOT NULL, intent_digest TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, task_id TEXT, last_access_at INTEGER);
    CREATE UNIQUE INDEX IF NOT EXISTS receipt_operation ON receipts(computer_id,operation_id) WHERE operation_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS receipt_request ON receipts(computer_id,principal_id,action,request_digest);
    CREATE INDEX IF NOT EXISTS receipt_expiry ON receipts(expires_at,id);
    CREATE INDEX IF NOT EXISTS receipt_actor_request ON receipts(principal_id,action,request_digest);
    CREATE INDEX IF NOT EXISTS receipt_task ON receipts(task_id);
    CREATE INDEX IF NOT EXISTS receipt_actor_operation ON receipts(principal_id,operation_id);
    CREATE TABLE IF NOT EXISTS hub_ticket_routes (
      principal_id TEXT NOT NULL, action TEXT NOT NULL, request_digest TEXT NOT NULL,
      receipt_id INTEGER NOT NULL REFERENCES receipts(id), PRIMARY KEY(principal_id,action,request_digest));
    CREATE TABLE IF NOT EXISTS task_index (task_id TEXT NOT NULL, computer_id TEXT NOT NULL,
      last_seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(task_id,computer_id));
    CREATE INDEX IF NOT EXISTS task_index_expiry ON task_index(expires_at);
    CREATE INDEX IF NOT EXISTS task_index_access ON task_index(last_seen_at,task_id,computer_id);
CREATE TABLE IF NOT EXISTS enrollment_windows (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, initiator TEXT NOT NULL, subject TEXT NOT NULL,
      preset_json TEXT NOT NULL, expires_at INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS authorization_requests (
      id TEXT PRIMARY KEY, window_id TEXT, kind TEXT NOT NULL, initiator TEXT NOT NULL,
      subject TEXT NOT NULL, identity_digest TEXT NOT NULL, payload_json TEXT NOT NULL,
      preset_json TEXT NOT NULL, state TEXT NOT NULL, principal_id TEXT, expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS enrollment_expiry ON enrollment_windows(expires_at);
    CREATE INDEX IF NOT EXISTS authorization_expiry ON authorization_requests(expires_at);
    CREATE INDEX IF NOT EXISTS authorization_subject ON authorization_requests(kind,subject,identity_digest);
CREATE TABLE IF NOT EXISTS hub_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT NOT NULL, source_id TEXT,
      type TEXT NOT NULL, data_json TEXT NOT NULL, created_at INTEGER NOT NULL,
      UNIQUE(node_id,source_id));
    CREATE TABLE IF NOT EXISTS hub_event_offsets (
      node_id TEXT NOT NULL, node_key TEXT NOT NULL, cursor INTEGER NOT NULL,
      PRIMARY KEY(node_id,node_key));
    CREATE TABLE IF NOT EXISTS hub_subscriptions (id TEXT PRIMARY KEY, owner TEXT NOT NULL, row_json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS hub_subscriptions_owner ON hub_subscriptions(owner);
    CREATE TABLE IF NOT EXISTS hub_control_requests (
      owner TEXT NOT NULL, request_id TEXT NOT NULL, intent_digest TEXT NOT NULL,
      result_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(owner,request_id));
    CREATE TABLE IF NOT EXISTS agent_mailboxes (
      id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, session_digest TEXT NOT NULL,
      computer_id TEXT NOT NULL, node_key TEXT NOT NULL, app TEXT NOT NULL, name TEXT NOT NULL,
      native_thread_id TEXT, native_window_id TEXT, updated_at INTEGER NOT NULL, active_until INTEGER,
      retired_at INTEGER, native_workspace TEXT, UNIQUE(principal_id,session_digest));
    CREATE TABLE IF NOT EXISTS agent_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      sender TEXT NOT NULL REFERENCES agent_mailboxes(id), recipient TEXT NOT NULL REFERENCES agent_mailboxes(id),
      reply_to TEXT REFERENCES agent_messages(id), body TEXT NOT NULL, stored_at INTEGER NOT NULL,
      delivered_at INTEGER, read_at INTEGER);
    CREATE INDEX IF NOT EXISTS agent_messages_inbox ON agent_messages(recipient,seq);
    CREATE INDEX IF NOT EXISTS agent_messages_outbox ON agent_messages(sender,seq);
CREATE TABLE IF NOT EXISTS hub_schedules (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, client TEXT NOT NULL,
    terminal INTEGER NOT NULL CHECK(terminal IN (0,1)), updated INTEGER NOT NULL, row_json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS hub_schedule_recent ON hub_schedules(owner,client,updated DESC,id);
CREATE INDEX IF NOT EXISTS hub_schedule_active ON hub_schedules(updated,id) WHERE terminal=0;
