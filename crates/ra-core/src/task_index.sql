CREATE TABLE IF NOT EXISTS task_listing (
  id TEXT PRIMARY KEY,
  device TEXT NOT NULL,
  app TEXT NOT NULL,
  state TEXT NOT NULL,
  project TEXT,
  scope TEXT,
  created INTEGER NOT NULL,
  phase TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS task_listing_by_device ON task_listing(device, app, state);
CREATE INDEX IF NOT EXISTS task_listing_by_scope ON task_listing(device, scope, app, state);
CREATE INDEX IF NOT EXISTS task_listing_by_project ON task_listing(device, project, app, state);
CREATE INDEX IF NOT EXISTS task_active_by_thread
  ON tasks(app, json_extract(payload,'$.thread_id'), device, state)
  WHERE archived=0 AND state IN ('SUBMITTING','ACKNOWLEDGED','RUNNING','WAITING');
CREATE INDEX IF NOT EXISTS task_by_native_message
  ON tasks(device, app, json_extract(payload,'$.native_message_id'));

CREATE VIEW IF NOT EXISTS task_listing_source AS
SELECT id, device, app, state,
  CASE WHEN json_type(payload,'$.project')='text' THEN nullif(json_extract(payload,'$.project'),'') END AS project,
  coalesce(
    CASE WHEN json_type(payload,'$.project_scope')='text' THEN nullif(json_extract(payload,'$.project_scope'),'') END,
    CASE WHEN json_type(payload,'$.project')='text' THEN nullif(json_extract(payload,'$.project'),'') END
  ) AS scope,
  CASE WHEN json_type(payload,'$.created')='integer' AND json_extract(payload,'$.created')>=0
       THEN json_extract(payload,'$.created') ELSE 0 END AS created,
  CASE
    WHEN state IN ('COMPLETED','FAILED','CANCELLED') THEN 'finished'
    WHEN state='UNKNOWN' THEN 'unknown'
    WHEN state='WAITING' THEN 'waiting'
    WHEN state='ACKNOWLEDGED' AND json_type(payload,'$.native_queued')='true' THEN 'native_queued'
    WHEN state IN ('RUNNING','ACKNOWLEDGED') THEN 'executing'
    WHEN state='QUEUED' AND (json_type(payload,'$.rust_dispatch')='object'
                 OR json_type(payload,'$.dispatch_intent') <> 'null') THEN 'awaiting_dispatch'
    WHEN state='QUEUED' THEN 'awaiting_start'
    ELSE 'dispatching'
  END AS phase
FROM tasks WHERE archived=0;

CREATE TRIGGER IF NOT EXISTS task_listing_insert AFTER INSERT ON tasks BEGIN
  INSERT INTO task_listing SELECT * FROM task_listing_source WHERE id=new.id;
END;
CREATE TRIGGER IF NOT EXISTS task_listing_update AFTER UPDATE ON tasks BEGIN
  DELETE FROM task_listing WHERE id=old.id;
  INSERT INTO task_listing SELECT * FROM task_listing_source WHERE id=new.id;
END;
CREATE TRIGGER IF NOT EXISTS task_listing_delete AFTER DELETE ON tasks BEGIN
  DELETE FROM task_listing WHERE id=old.id;
END;

INSERT INTO task_listing SELECT * FROM task_listing_source
WHERE NOT EXISTS(SELECT 1 FROM core_metadata WHERE key='task_listing_v1');
INSERT OR IGNORE INTO core_metadata VALUES ('task_listing_v1','1');
