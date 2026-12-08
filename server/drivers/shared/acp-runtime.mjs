import { EventEmitter } from 'node:events';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { acpError } from './acp-stdio-client.mjs';

export const acpProjectMismatch = () => acpError('binding_mismatch', 'native_project_context_mismatch');

export async function acpProjectDirectory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw acpProjectMismatch();
  const canonical = await realpath(value).catch(() => null);
  if (!canonical || !(await stat(canonical).catch(() => null))?.isDirectory()) throw acpProjectMismatch();
  return canonical;
}

export class AcpRuntime extends EventEmitter {
  constructor({ connect, home, ackMs, retryMs }) {
    super();
    this.connectNative = connect;
    this.home = home;
    this.ackMs = ackMs;
    this.retryMs = retryMs;
    this.active = new Map();
    this.turns = new Map();
  }

  deferConnection(error) {
    this.connectionError = error;
    this.retryAt = Date.now() + this.retryMs();
  }

  connect() {
    if (this.client && !this.client.closed) return Promise.resolve(this.client);
    if (this.retryAt > Date.now()) return Promise.reject(this.connectionError);
    this.connecting ||= this.connectNative({ cwd: this.home }).then(client => {
      this.client = client;
      client.on('notification', frame => this.update(client, frame));
      client.on('request', frame => this.onRequest(client, frame));
      client.once('disconnect', () => {
        if (this.client !== client) return;
        this.client = null;
        this.onDisconnect(client);
      });
      return client;
    }).catch(error => {
      this.deferConnection(error);
      throw error;
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  onRequest(client, frame) { return this.permission(client, frame); }

  close() { this.client?.close(); }
}

export async function readAcpDirectory({ project, readPage, normalize, invalid, hasCursor = value => value != null }) {
  const records = new Map(), cursors = new Set();
  let cursor;
  do {
    const page = await readPage({ ...(project && { cwd: project }), ...(cursor && { cursor }) });
    if (!Array.isArray(page?.sessions)) throw invalid();
    for (const row of page.sessions) {
      const record = await normalize(row);
      if (!record) continue;
      const [id, entry] = record;
      const prior = records.get(id);
      if (prior && prior.cwd !== entry.cwd) throw acpProjectMismatch();
      records.set(id, entry);
    }
    cursor = page.nextCursor;
    if (hasCursor(cursor) && (typeof cursor !== 'string' || cursors.has(cursor) || cursors.size >= 100))
      throw invalid();
    cursors.add(cursor);
  } while (cursor);
  return records;
}

export const acpSessionMetadata = row => ({
  title: String(row.title || '').slice(0, 200), updatedAt: Date.parse(row.updatedAt || '') || 0,
});
