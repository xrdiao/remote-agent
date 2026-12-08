  CREATE TABLE workspace_metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
  INSERT INTO workspace_metadata VALUES ('admission_floor', 0);
  CREATE TABLE workspace_activations (
    id TEXT PRIMARY KEY, device TEXT NOT NULL, origin TEXT NOT NULL, node TEXT NOT NULL, workspace TEXT NOT NULL,
    binding_key TEXT NOT NULL, actions TEXT NOT NULL, verified_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    max_uses INTEGER NOT NULL CHECK(max_uses BETWEEN 1 AND 100), uses INTEGER NOT NULL CHECK(uses BETWEEN 0 AND max_uses),
    revoked_at INTEGER, UNIQUE(device, origin, node, workspace)
  ) STRICT;
  CREATE TABLE workspace_operations (
    device TEXT NOT NULL, origin TEXT NOT NULL, id TEXT NOT NULL, computer TEXT NOT NULL, app TEXT NOT NULL,
    thread TEXT NOT NULL, project TEXT, node TEXT NOT NULL, workspace TEXT NOT NULL, activation TEXT NOT NULL,
    action TEXT NOT NULL, request_hash TEXT NOT NULL, artifact_path TEXT,
    use_number INTEGER NOT NULL, use_limit INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('RESERVED', 'STARTED', 'SUCCEEDED', 'FAILED', 'UNKNOWN')),
    reserved_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
    error_code TEXT, peer_status INTEGER, result TEXT,
    PRIMARY KEY(device, origin, id)
  ) STRICT;
  CREATE INDEX workspace_operations_by_origin ON workspace_operations(device, origin, reserved_at DESC, id DESC);
