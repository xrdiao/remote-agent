import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { taskOutbox, taskEventId } from './task-outbox.mjs';

const require = createRequire(import.meta.url);
const applicationId = 0x52414332;
const schema = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const missing = () => Object.assign(Error('ledger_record_missing'), { code: 'ENOENT' });
const exists = () => Object.assign(Error('ledger_already_exists'), { code: 'EEXIST' });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
let current;

export const currentCoreDatabase = () => current;

export function openCoreDatabase(directory, initialize) {
  if (current) throw Error('core_database_already_open');
  const database = new CoreDatabase(directory, initialize);
  current = database;
  return database;
}

export function coreDatabaseImported(directory, markers) {
  const file = path.join(directory, 'core.sqlite');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile()) throw Error('invalid_core_database_file');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 1000; PRAGMA trusted_schema = OFF;');
    const { application_id: id } = db.prepare('PRAGMA application_id').get();
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    if (id === 0 && version === 0) return false;
    if (id !== applicationId || version !== 1) throw Error('invalid_core_database_identity');
    const has = db.prepare('SELECT 1 FROM core_metadata WHERE key = ?');
    return markers.every(marker => has.get(marker));
  } finally { db.close(); }
}

export class CoreDatabase {
  #db;
  #statements = new Map();
  #afterCommit;

  constructor(directory, initialize) {
    const { DatabaseSync } = require('node:sqlite');
    const file = path.join(directory, 'core.sqlite');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!fs.lstatSync(file).isFile()) throw Error('invalid_core_database_file');
    this.#db = new DatabaseSync(file);
    try {
      this.#db.exec('PRAGMA busy_timeout = 1000; PRAGMA locking_mode = EXCLUSIVE; PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON;');
      this.transaction(() => {
        const id = this.statement('PRAGMA application_id').get().application_id;
        const version = this.statement('PRAGMA user_version').get().user_version;
        if (id === 0 && version === 0) {
          if (this.statement("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get().count)
            throw Error('invalid_core_database_identity');
          this.#db.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = 1; ${schema}`);
        } else if (id !== applicationId || version !== 1) throw Error('invalid_core_database_identity');
        initialize?.(this);
      });
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close() {
    this.#db.close();
    if (current === this) current = undefined;
  }

  exec(sql) { this.#db.exec(sql); }

  statement(sql) {
    if (!this.#statements.has(sql)) this.#statements.set(sql, this.#db.prepare(sql));
    return this.#statements.get(sql);
  }

  transaction(action) {
    if (this.#afterCommit) return action();
    this.#db.exec('BEGIN EXCLUSIVE');
    const committed = this.#afterCommit = [];
    let value;
    try {
      value = action();
      if (value && typeof value.then === 'function') throw Error('async_core_transaction');
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    } finally {
      this.#afterCommit = undefined;
    }
    for (const publish of committed) publish();
    return value;
  }

  afterCommit(publish) {
    if (this.#afterCommit) this.#afterCommit.push(publish);
    else publish();
  }

  metadata(key) {
    return this.statement('SELECT value FROM core_metadata WHERE key = ?').get(key)?.value;
  }

  setMetadata(key, value) {
    this.statement('INSERT INTO core_metadata VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  issue(kind, id, detail) {
    this.statement('INSERT INTO import_issues VALUES (?, ?, ?) ON CONFLICT(kind,id) DO NOTHING').run(kind, id, detail);
  }

  issues(kind) {
    return this.statement('SELECT id, detail FROM import_issues WHERE kind = ? ORDER BY id').all(kind);
  }

  #known(kind, id) {
    if (this.statement('SELECT 1 FROM import_issues WHERE kind = ? AND id = ?').get(kind, id))
      throw Error(kind === 'task' ? 'invalid_task_record' : 'operation_receipt_unconfirmed');
  }

  task(id) {
    const saved = this.statement('SELECT archived, payload FROM tasks WHERE id = ?').get(id);
    if (saved) return { row: JSON.parse(saved.payload), archived: saved.archived === 1 };
    this.#known('task', id);
    return null;
  }

  tasks(archived = false) {
    return this.statement('SELECT payload FROM tasks WHERE archived = ? ORDER BY id').all(Number(archived))
      .map(entry => JSON.parse(entry.payload));
  }

  putTask(id, row, { create, archived = false }) {
    this.#known('task', id);
    this.transaction(() => {
      const values = [id, row.device, row.app, row.state, Number(archived), JSON.stringify(row)];
      if (create) {
        if (!this.statement('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING').run(...values).changes)
          throw exists();
      } else if (!this.statement('UPDATE tasks SET device = ?, app = ?, state = ?, archived = ?, payload = ? WHERE id = ? AND archived = 0')
        .run(...values.slice(1), id).changes) throw missing();
      if (row.thread_id) {
        const identity = [row.app, row.transport || '', row.project, row.window_id || '', row.thread_id];
        this.statement('INSERT INTO sessions VALUES (?, ?) ON CONFLICT(id) DO NOTHING')
          .run(digest(identity), JSON.stringify({ app: identity[0], transport: identity[1], project: identity[2],
            window_id: identity[3], thread_id: identity[4] }));
      }
      this.statement('DELETE FROM interactions WHERE task_id = ?').run(id);
      const pending = Array.isArray(row.pending) ? row.pending : [row.pending];
      for (const entry of [...pending, ...(Array.isArray(row.interactions) ? row.interactions : [])].filter(Boolean)) {
        const key = entry.native_request_id || entry.request_id || entry.requestId || entry.id;
        if (typeof key === 'string' && key)
          this.statement('INSERT INTO interactions VALUES (?, ?, ?) ON CONFLICT(task_id,id) DO UPDATE SET payload = excluded.payload')
            .run(id, key, JSON.stringify(entry));
      }
      for (const event of taskOutbox(row))
        this.statement('INSERT INTO outbox VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload WHERE task_id = excluded.task_id')
          .run(taskEventId(event), id, JSON.stringify(event));
    });
  }

  operation(id) {
    const saved = this.statement('SELECT payload FROM operations WHERE id = ?').get(id);
    if (saved) return JSON.parse(saved.payload);
    this.#known('operation', id);
    return null;
  }

  putOperation(id, row, create) {
    this.#known('operation', id);
    const values = [row.device, row.source || 'mcp', row.state, JSON.stringify(row)];
    const replaced = create
      ? this.statement('INSERT INTO operations VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING').run(id, ...values)
      : this.statement('UPDATE operations SET device = ?, source = ?, state = ?, payload = ? WHERE id = ?').run(...values, id);
    if (!replaced.changes) throw create ? exists() : missing();
  }

  requestKey(id) {
    const saved = this.statement('SELECT payload FROM request_keys WHERE id = ?').get(id);
    if (saved) return JSON.parse(saved.payload);
    this.#known('binding', id);
    throw missing();
  }

  putRequestKey(id, row) {
    this.#known('binding', id);
    if (!this.statement('INSERT INTO request_keys VALUES (?, ?) ON CONFLICT(id) DO NOTHING').run(id, JSON.stringify(row)).changes)
      throw exists();
  }
}

export function publishAfterCoreCommit(action) {
  if (current) current.afterCommit(action);
  else action();
}
