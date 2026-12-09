import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { devinDatabase, readDevinDatabase } from '../local-data.mjs';
import { devinExecutable, nativeId, devinNativeId } from './client.mjs';

const exec = promisify(execFile);
const latestContext = `
  SELECT s.model, m.created_at, json_extract(m.metadata, '$.num_tokens_preceding') AS tokens
  FROM sessions s JOIN message_nodes m ON m.session_id = s.id
  WHERE s.id = ? AND json_type(CASE WHEN json_valid(m.metadata) THEN m.metadata END,
    '$.num_tokens_preceding') IN ('integer', 'real')
  ORDER BY m.created_at DESC, m.row_id DESC LIMIT 1`;

export function parseDevinModelLimits(stdout) {
  const limits = new Map();
  for (const line of stdout.split('\n')) {
    const row = /^\s{2,}([\w.-]+)\s+\S.*\[\s*([0-9]+(?:\.[0-9]+)?)\s*([KM])?\s+context\b/i.exec(line);
    if (!row) continue;
    const limit = Number(row[2]) * ({ K: 1000, M: 1_000_000 }[row[3]?.toUpperCase()] ?? 1);
    if (Number.isSafeInteger(limit) && limit > 0) limits.set(row[1], limit);
  }
  return limits;
}

export function createDevinContextReader({ executable = devinExecutable, execute = exec,
  database = () => devinDatabase('sessions'), now = Date.now } = {}) {
  let catalog;
  function limits() {
    if (catalog?.until > now()) return catalog.pending;
    const pending = (async () => {
      const { file } = await executable();
      const { stdout } = await execute(file, ['models', '--process-model', 'in-process'], {
        cwd: homedir(), timeout: 8_000, maxBuffer: 512 * 1024, windowsHide: true,
      });
      return parseDevinModelLimits(stdout);
    })().catch(() => new Map());
    catalog = { until: now() + 300_000, pending };
    return pending;
  }
  return async threadId => {
    const sessionId = devinNativeId(threadId) ?? (nativeId(threadId) ? threadId : null);
    if (!sessionId) return null;
    try {
      const row = readDevinDatabase(database(), latestContext, sessionId);
      if (!row?.model || !Number.isSafeInteger(row.tokens) || row.tokens < 0) return null;
      const limit = (await limits()).get(row.model);
      if (!limit) return null;
      // Current Devin databases store epoch seconds. The PWA context uses milliseconds.
      const timestamp = row.created_at;
      const updated = Number.isSafeInteger(timestamp) && timestamp > 0
        ? (timestamp < 1e12 ? timestamp * 1000 : timestamp) : null;
      return { source: 'devin-cli/sessions.db', basis: 'used', model: row.model, used: row.tokens, limit,
        pct: Math.round(row.tokens / limit * 1000) / 10, updated };
    } catch { return null; }
  };
}

export const readDevinContext = createDevinContextReader();
