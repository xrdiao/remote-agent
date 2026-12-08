import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function readCoreEvents(database, generation, authority, params) {
  const { cursor, snapshot_token: token, app, project_path: project, task_id: task } = params;
  const limit = Math.max(1, Math.min(100, Number(params.limit) || 20));
  const [boot, sequence] = String(cursor || '').split(':');
  const reset = Boolean(cursor && (boot !== generation || !/^\d+$/.test(sequence) || !Number.isSafeInteger(Number(sequence))));
  const identity = digest([authority, app, project, task]);
  const high = database.statement('SELECT coalesce(max(rowid), 0) AS value FROM outbox').get().value;
  let start = Number(sequence) || 0, until = high;
  if (token) {
    const [tokenBoot, bound, upper, position] = String(token).split(':');
    if (tokenBoot !== generation || bound !== identity || !/^\d+$/.test(upper) || !/^\d+$/.test(position) ||
        Number(upper) > high || Number(position) > Number(upper) || !Number.isSafeInteger(Number(upper)))
      throw Error('invalid_snapshot_token');
    start = Number(position);
    until = Number(upper);
  } else if (reset) {
    start = 0;
  }
  const events = [], scope = authority.workspace_scope;
  for (const entry of database.statement('SELECT o.rowid AS seq, o.id, o.payload, t.payload AS task FROM outbox o ' +
    'JOIN tasks t ON t.id = o.task_id WHERE t.device = ? AND o.rowid > ? AND o.rowid <= ? ORDER BY o.rowid')
    .iterate(authority.device_id, start, until)) {
    const record = JSON.parse(entry.task);
    if (scope && scope !== (record.project_scope || record.project) || project && record.project !== project ||
        task && record.task_id !== task || app && record.app !== app) continue;
    const row = JSON.parse(entry.payload);
    events.push({ schema_version: 1, event_id: entry.id, cursor: generation + ':' + entry.seq,
      at: row.at, name: row.name, source: row.source || 'kernel', computer_id: authority.computer_id,
      task_id: record.task_id, payload: row });
    if (events.length > limit) break;
  }
  const more = events.length > limit;
  if (more) events.pop();
  if (token || reset) return { cursor_reset: true, cursor: generation + ':' + until, has_more: more, snapshot: events,
    ...(more && { next_snapshot_token: generation + ':' + identity + ':' + until + ':' + events.at(-1).cursor.split(':')[1] }) };
  return { cursor_reset: false, cursor: more ? events.at(-1).cursor : generation + ':' + high, has_more: more, events };
}
