ALTER TABLE outbox ADD COLUMN hub_only INTEGER NOT NULL DEFAULT 0 CHECK(hub_only IN (0,1));

CREATE TRIGGER task_hub_created AFTER INSERT ON tasks
WHEN json_type(NEW.payload,'$.project')='text'
BEGIN
    INSERT INTO outbox(id,task_id,payload,hub_only)
    SELECT 'evt_'||occurrence, NEW.id, json_object(
        'owner',NEW.device,'source','mcp','app',NEW.app,'taskId',NEW.id,
        'project',json_extract(NEW.payload,'$.project'),
        'hub_event_owner',json_extract(NEW.payload,'$.hub_event_owner'),
        'name','task.'||lower(NEW.state),'state',lower(NEW.state),'occurrence',occurrence,
        'at',coalesce(json_extract(NEW.payload,'$.updated'),unixepoch()*1000),'deliveries',json('{}')),1
    FROM (SELECT lower(hex(randomblob(32))) AS occurrence LIMIT 1);
END;

CREATE TRIGGER task_hub_transition AFTER UPDATE OF state,payload ON tasks
WHEN json_type(NEW.payload,'$.project')='text'
BEGIN
    INSERT INTO outbox(id,task_id,payload,hub_only)
    SELECT 'evt_'||occurrence,NEW.id,json_object(
        'owner',NEW.device,'source','mcp','app',NEW.app,'taskId',NEW.id,
        'project',json_extract(NEW.payload,'$.project'),
        'hub_event_owner',json_extract(NEW.payload,'$.hub_event_owner'),
        'name',name,'state',lower(NEW.state),'previous_state',lower(OLD.state),'occurrence',occurrence,
        'at',coalesce(json_extract(NEW.payload,'$.updated'),unixepoch()*1000),'deliveries',json('{}')),1
    FROM (
        SELECT CASE WHEN OLD.state='UNKNOWN' AND NEW.state IN ('ACKNOWLEDGED','RUNNING','WAITING') THEN 'task.recovered'
                    WHEN NEW.state='QUEUED' THEN 'task.requeued'
                    ELSE 'task.'||lower(NEW.state) END AS name,
               lower(hex(randomblob(32))) AS occurrence
        WHERE OLD.state IS NOT NEW.state
          AND NOT (coalesce(json_array_length(NEW.payload,'$.outbound_events'),0)
              > coalesce(json_array_length(OLD.payload,'$.outbound_events'),0)
              AND coalesce(json_extract(NEW.payload,'$.outbound_events[#-1].name'),'')='task.'||lower(NEW.state))
        UNION ALL
        SELECT CASE json_extract(NEW.payload,'$.approval_response.state')
                   WHEN 'UNCONFIRMED' THEN 'task.approval_submitting' ELSE 'task.approval_resolved' END,
               lower(hex(randomblob(32)))
        WHERE json_extract(NEW.payload,'$.approval_response.state') IN ('UNCONFIRMED','CONFIRMED')
          AND (json_extract(OLD.payload,'$.approval_response.state') IS NOT json_extract(NEW.payload,'$.approval_response.state')
            OR json_extract(OLD.payload,'$.approval_response.request_id') IS NOT json_extract(NEW.payload,'$.approval_response.request_id'))
    );
END;
