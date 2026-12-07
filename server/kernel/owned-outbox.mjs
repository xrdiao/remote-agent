import { taskEventId, taskOutbox } from '../integrations/ra-mcp/task-outbox.mjs';
import { listLedger, ownerOf, storageRoot } from './ledger-owners.mjs';

const retainedLimit = 4096;

export function createOwnedOutbox(generation) {
  let initialized = false, sequence = 0, loadedRoot;
  let events = new Map();
  const cursorAt = seq => generation + ':' + seq;

  function note(row) {
    for (const event of taskOutbox(row)) {
      if (event?.owner !== row.device || event.taskId !== row.task_id || event.source !== 'mcp') continue;
      const id = taskEventId(event);
      const saved = events.get(id);
      events.set(id, { position: saved?.position ?? ++sequence, id, event });
      if (events.size > retainedLimit) events.delete(events.keys().next().value);
    }
  }

  function read({ cursor, limit = 100, authority }) {
    if (authority.principal_id !== 'local-relay' || authority.authorization_ref !== 'kernel-outbox')
      throw Error('scope_denied');
    const root = storageRoot();
    if (!initialized || loadedRoot !== root) {
      // The storage generation can change without restarting the process.
      // Keep a monotonic cursor and reuse existing event positions.
      const previous = events;
      events = new Map();
      for (const { row } of listLedger('task', root)) if (ownerOf(row) === 'kernel') {
        for (const event of taskOutbox(row)) {
          const key = taskEventId(event);
          if (previous.has(key)) events.set(key, previous.get(key));
        }
        note(row);
      }
      events = new Map([...events].sort((a, b) => a[1].position - b[1].position));
      loadedRoot = root;
      initialized = true;
    }
    const [boot, offset] = cursor?.split(':') ?? [];
    const position = Number(offset);
    const floor = events.values().next().value?.position - 1 || 0;
    const reset = boot !== generation || !Number.isSafeInteger(position) || position < floor || position > sequence;
    const batch = [...events.values()].filter(entry => reset || entry.position > position);
    const page = batch.slice(0, limit);
    const has_more = batch.length > limit;
    const next = cursorAt(has_more ? page.at(-1).position : sequence);
    const outbox = page.map(({ id, event }) => ({ event_id: id, delivery: event }));
    if (reset) return { cursor_reset: true, cursor: next, has_more, snapshot: { tasks: [], operations: [], outbox } };
    return { cursor_reset: false, cursor: next, has_more,
      events: page.map(({ id, event, position: seq }) => ({
        schema_version: 1, cursor: cursorAt(seq), event_id: id, name: event.name, at: event.at, source: 'mcp',
        computer_id: authority.computer_id, owner_device_id: event.owner, task_id: event.taskId,
        payload: { delivery: event },
      })) };
  }

  return { read, note: row => { if (initialized) note(row); } };
}
