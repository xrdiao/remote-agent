import { taskAgentIds } from '../agents/definitions.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileReadReason, publishLedgerRecord } from '../integrations/ra-mcp/ledger-file.mjs';
import { rustHostJournal } from './rust-host-journal.mjs';
import { currentCoreDatabase } from './database.mjs';
import { pathFor, storageRoot, writeTaskRecord } from './ledger.mjs';
import { ledgerTaskPhase, settled, taskStates } from './task-state.mjs';
import { describeUnknown } from './task-unknown.mjs';
import { samePath } from '../../lib/platform.mjs';
import { UNKNOWN_ARCHIVE, readTaskRows, unknownArchivePath } from './legacy-task-retention.mjs';

export const TASK_APPS = new Set(taskAgentIds);
const taskId = /^[0-9a-f-]{36}$/;

export function createTaskStore(directory, { attentionFor, resolveScope, resolveProject = resolveScope, locate = () => directory }) {
  const active = new Map([...TASK_APPS].map(app => [app, new Map()]));
  const byDevice = new Map(), attention = new Map(), invalid = new Map();
  let loadedAt, coldRows, indexedDirectory;
  const loadArchive = () => coldRows ??= (currentCoreDatabase()?.tasks(true)
    || readTaskRows(path.join(locate(), UNKNOWN_ARCHIVE)).map(({ row }) => row)
      .filter(row => !fs.existsSync(filename(row.task_id))))
    .filter(row => row.state === 'UNKNOWN' && valid(row, row.task_id))
    .map(({ task_id, device, app, project, thread_id, native_message_id, updated }) =>
      ({ task_id, device, app, project, thread_id, native_message_id, updated }));

  const filename = id => {
    if (!taskId.test(String(id || ''))) throw Error('invalid_task_id');
    return path.join(locate(), id + '.json');
  };
  const valid = (row, id) => row && row.task_id === id && typeof row.device === 'string'
    && TASK_APPS.has(row.app) && taskStates.has(row.state) && typeof row.project === 'string' && row.project
    && typeof row.prompt === 'string';

  function insert(row, projected) {
    const { task_id: id, device, app, project, project_scope, state, created } = row;
    if (!byDevice.has(device)) byDevice.set(device, new Map());
    byDevice.get(device).set(id, { id, app, project, project_scope, state, phase: ledgerTaskPhase(row), created: created || 0,
      ...(state === 'UNKNOWN' && { unknownOrigin: describeUnknown(row) }),
      ...(row.native_message_id && { threadId: row.thread_id, nativeMessageId: row.native_message_id }) });
    if (settled.has(state)) active.get(app).delete(id);
    else active.get(app).set(id, row);
    if (projected) attention.set(id, projected);
    else attention.delete(id);
    invalid.delete(id);
  }

  function initialize() {
    const current = currentCoreDatabase() || locate();
    if (loadedAt && indexedDirectory === current) return;
    indexedDirectory = current;
    coldRows = undefined;
    for (const rows of active.values()) rows.clear();
    byDevice.clear();
    attention.clear();
    invalid.clear();
    if (typeof current !== 'string') {
      for (const row of current.tasks()) {
        if (valid(row, row.task_id)) insert(row, attentionFor(row));
        else invalid.set(row.task_id, { record: row.task_id + '.json', reason: 'invalid_task_record', device: row.device, app: row.app });
      }
      for (const { id, detail } of current.issues('task')) invalid.set(id, { record: id + '.json', reason: detail });
      loadedAt = Date.now();
      return;
    }
    fs.mkdirSync(current, { recursive: true, mode: 0o700 });
    const files = fs.readdirSync(current);
    for (const name of files) {
      const id = name.slice(0, -5);
      if (!name.endsWith('.json') || !taskId.test(id)) continue;
      let row;
      try { row = JSON.parse(fs.readFileSync(filename(id), 'utf8')); }
      catch (error) {
        if (error.code !== 'ENOENT') invalid.set(id, { record: name, reason: fileReadReason(error) });
        continue;
      }
      if (valid(row, id)) insert(row, attentionFor(row));
      else invalid.set(id, { record: name, reason: 'invalid_task_record',
        ...(typeof row?.device === 'string' ? { device: row.device } : {}),
        ...(TASK_APPS.has(row?.app) ? { app: row.app } : {}) });
    }
    loadedAt = Date.now();
  }

  function readRecord(file, id) {
    let row;
    try { row = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') throw Error('task_not_found');
      if (error instanceof SyntaxError) throw Error('invalid_task_record');
      throw error;
    }
    if (!valid(row, id)) throw Error('invalid_task_record');
    return row;
  }

  const read = id => {
    const db = currentCoreDatabase();
    if (!db) return readRecord(filename(id), id);
    const saved = db.task(id);
    if (!saved || saved.archived) throw Error('task_not_found');
    if (!valid(saved.row, id)) throw Error('invalid_task_record');
    return saved.row;
  };

  function lookup(id) {
    try { return { row: read(id), archived: false }; }
    catch (error) { if (error.message !== 'task_not_found') throw error; }
    const db = currentCoreDatabase();
    const saved = db?.task(id);
    if (db && !saved?.archived) throw Error('task_not_found');
    const row = db ? saved.row : readRecord(unknownArchivePath(locate(), id), id);
    if (!valid(row, id) || row.state !== 'UNKNOWN') throw Error('invalid_task_record');
    return { row, archived: true };
  }

  function retentionStats(device) {
    initialize();
    const live = [...(byDevice.get(device)?.values() || [])];
    const archived = loadArchive().filter(row => row.device === device);
    return { hot_records: live.length, hot_unknown: live.filter(row => row.state === 'UNKNOWN').length,
      archived_unknown: archived.length };
  }

  function write(row, create) {
    if (rustHostJournal()) throw Error('kernel_unavailable');
    initialize();
    const db = currentCoreDatabase();
    const target = db ? null : filename(row.task_id);
    if (!valid(row, row.task_id)) throw Error('invalid_task_record');
    if (db ? db.task(row.task_id)?.archived : !fs.existsSync(target) && fs.existsSync(unknownArchivePath(locate(), row.task_id)))
      throw Error('task_archived_read_only');
    const snapshot = structuredClone(row);
    const projected = attentionFor(snapshot);
    if (db || target === pathFor('task', row.task_id, storageRoot())) {
      writeTaskRecord(row.task_id, snapshot, create);
      if (create && !db && storageRoot()) snapshot.owner = 'kernel';
    } else {
      publishLedgerRecord(target, snapshot, create);
    }
    if (db) db.afterCommit(() => insert(snapshot, projected));
    else insert(snapshot, projected);
  }

  function activeRows(app) {
    initialize();
    return app ? [...(active.get(app)?.values() || [])] : [...active.values()].flatMap(rows => [...rows.values()]);
  }

  function nativeMessageClaimed(row, messageId) {
    initialize();
    for (const rows of byDevice.values()) for (const other of rows.values())
      if (other.id !== row.task_id && other.app === row.app && other.project === row.project
          && other.threadId === row.thread_id && other.nativeMessageId === messageId) return true;
    return loadArchive().some(other => other.task_id !== row.task_id && other.app === row.app
      && other.project === row.project && other.thread_id === row.thread_id && other.native_message_id === messageId);
  }

  function pendingRows() {
    initialize();
    return [...attention.values()];
  }

  function diagnostics(app) {
    initialize();
    return { loadedAt, invalid: [...invalid.values()].filter(row => !app || !row.app || row.app === app) };
  }

  function list(device, { limit = 10, app, project_path, project_match = 'workspace', state, states, cursor, order } = {}) {
    const requestedProject = project_path && resolveProject(project_path);
    const scope = requestedProject && (project_match === 'directory' ? requestedProject : resolveScope(requestedProject));
    initialize();
    const inScope = row => {
      if (!scope) return true;
      if (project_match === 'directory') return samePath(row.project, scope);
      if (row.project_scope) return row.project_scope === scope;
      try { return resolveScope(row.project) === scope; }
      catch { return row.project === scope; }
    };
    const candidates = [...(byDevice.get(device)?.values() || [])]
      .filter(row => (!app || row.app === app) && (!state || row.state === state) && (!states || states.includes(row.state)) && inScope(row));
    const isSettled = row => settled.has(row.state);
    const attention = row => {
      if (row.state === 'WAITING') return 0;
      if (row.state === 'RUNNING' || row.state === 'ACKNOWLEDGED') return 1;
      if (row.state === 'UNKNOWN') return 3;
      return isSettled(row) ? 4 : 2;
    };
    const rank = order === 'attention' ? attention : row => Number(isSettled(row));
    candidates.sort((a, b) => rank(a) - rank(b)
      || (isSettled(a) ? b.created - a.created : a.created - b.created) || a.id.localeCompare(b.id));
    const relevantErrors = () => diagnostics(app).invalid.filter(row => !row.device || row.device === device);
    const keys = candidates.map(row => row.id);
    const digest = () => createHash('sha256').update(JSON.stringify([
      device, app, scope, project_match, state, limit, keys, relevantErrors().map(row => row.record).sort(),
      ...(order === 'attention' ? [order] : []), ...(states ? [states] : []),
    ])).digest('hex');
    let offset = 0;
    if (cursor) {
      const [start, expected] = cursor.split('.');
      if (expected !== digest()) throw Error('task_cursor_stale');
      offset = Number(start);
      if (!Number.isSafeInteger(offset) || offset < 1 || offset >= keys.length) throw Error('invalid_cursor');
    }
    const rows = [];
    let next = offset;
    while (next < keys.length && rows.length < limit) {
      const id = keys[next++];
      try {
        const row = read(id);
        if (row.device !== device) throw Error('invalid_task_record');
        rows.push(row);
      } catch (error) {
        invalid.set(id, { record: id + '.json', device, app: byDevice.get(device).get(id).app,
          reason: error.message === 'task_not_found' ? 'missing_task_record' : error.code || 'invalid_task_record' });
      }
    }
    const errors = relevantErrors();
    const counts = { executing: 0, waiting: 0, native_queued: 0, awaiting_dispatch: 0, awaiting_start: 0, dispatching: 0,
      unknown: 0, finished: 0 };
    for (const row of candidates) counts[row.phase]++;
    return { rows, next_cursor: next < keys.length ? `${next}.${digest()}` : null,
      matched: keys.length, active: counts.executing + counts.waiting, counts,
      ...(scope && { scope: { project: scope, match: project_match, ...(scope !== requestedProject && { requested_project: requestedProject }) } }),
      complete: !errors.length, invalid_record_count: errors.length,
      invalid_records: errors.filter(row => row.device === device).slice(0, 20).map(({record, reason}) => ({record, reason})),
      observed_at: Date.now(), index_loaded_at: loadedAt, state_source: 'task_ledger', fresh: false };
  }

  function unknownSources(device, { app } = {}) {
    initialize();
    const groups = new Map();
    let total = 0;
    for (const row of byDevice.get(device)?.values() || []) {
      if (!row.unknownOrigin || app && row.app !== app) continue;
      const { phase, window, basis, reason } = row.unknownOrigin;
      const key = JSON.stringify([row.app, phase, window, basis, reason]);
      if (!groups.has(key)) groups.set(key, { app: row.app, phase, window, basis, reason, count: 0 });
      groups.get(key).count++;
      total++;
    }
    const invalidCount = diagnostics(app).invalid.filter(row => !row.device || row.device === device).length;
    return { total, sources: [...groups.values()].sort((a, b) => b.count - a.count
      || a.app.localeCompare(b.app) || a.phase.localeCompare(b.phase) || a.reason.localeCompare(b.reason)),
      complete: !invalidCount, invalid_record_count: invalidCount, state_source: 'task_ledger', fresh: false };
  }

  return { read, lookup, write, activeRows, pendingRows, list, diagnostics, nativeMessageClaimed, unknownSources, retentionStats };
}
