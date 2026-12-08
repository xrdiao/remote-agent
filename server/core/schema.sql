CREATE TABLE IF NOT EXISTS core_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, device TEXT NOT NULL, app TEXT NOT NULL, state TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  payload TEXT NOT NULL CHECK (json_valid(payload))
) STRICT;
CREATE INDEX IF NOT EXISTS tasks_by_device ON tasks (device, archived, app, state);
CREATE TABLE IF NOT EXISTS operations (
  id TEXT PRIMARY KEY, device TEXT NOT NULL, source TEXT NOT NULL, state TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload))
) STRICT;
CREATE INDEX IF NOT EXISTS operations_by_device ON operations (device, source, state);
CREATE TABLE IF NOT EXISTS request_keys (id TEXT PRIMARY KEY, payload TEXT NOT NULL CHECK (json_valid(payload))) STRICT;
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, payload TEXT NOT NULL CHECK (json_valid(payload))) STRICT;
CREATE TABLE IF NOT EXISTS interactions (
  task_id TEXT NOT NULL REFERENCES tasks(id), id TEXT NOT NULL, payload TEXT NOT NULL CHECK (json_valid(payload)),
  PRIMARY KEY (task_id, id)
) STRICT;
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), payload TEXT NOT NULL CHECK (json_valid(payload))
) STRICT;
CREATE INDEX IF NOT EXISTS outbox_by_task ON outbox (task_id);
CREATE TABLE IF NOT EXISTS fusion_runs (id TEXT PRIMARY KEY, payload TEXT NOT NULL CHECK (json_valid(payload))) STRICT;
CREATE TABLE IF NOT EXISTS import_issues (
  kind TEXT NOT NULL, id TEXT NOT NULL, detail TEXT NOT NULL, PRIMARY KEY (kind, id)
) STRICT;
