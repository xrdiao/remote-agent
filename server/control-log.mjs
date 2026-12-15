import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { computerId, DATA_DIR } from '../lib/auth.mjs';
import { publicErrorCode } from './integrations/ra-mcp/errors.mjs';

const directory = path.join(DATA_DIR, 'control-log');
const file = path.join(directory, 'recent.sqlite');
const retention = 30 * 86_400_000;
const capacity = 512;
const load = createRequire(import.meta.url);
const labels = { mcp: 'RallyDeck MCP', local: 'Local MCP bridge', pwa: 'Paired WebSocket', hub: 'RD Hub Adapter' };
const actions = new Set([
  'set_session_setting', 'queue_action', 'manage_session', 'create_task', 'submit_task',
  'start_task', 'cancel_task', 'approve_task', 'retry_task', 'send_message',
  'create_file', 'save_file', 'patch_file', 'open_terminal', 'send_terminal', 'close_terminal',
  'computer_act', 'phone_act', 'phone_release_lease', 'phone_disarm',
  'send', 'stop', 'queue', 'pickMenu', 'question', 'codexRequest', 'opencodeQuestion',
  'click', 'subagent', 'sessionManage', 'sessionBatch', 'codexRename', 'codexArchive',
  'overviewManage', 'saveFile', 'saveComputerFile', 'computerFileAction',
  'newTerminal', 'closeTerminal', 'termSend',
]);
const operationId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const blocked = new Set([
  'permission_denied', 'terminal_not_owned', 'workspace_not_authorized', 'workspace_escape',
  'relative_path_required', 'symlink_or_invalid_path', 'regular_single_link_file_required',
  'session_not_authorized', 'session_authorization_changed', 'workspace_authorization_changed',
  'native_send_not_enabled_for_app', 'device_pairing_revoked',
]);
const receiptReasons = new Set([
  'native_receipt_pending', 'native_receipt_unconfirmed', 'native_receipt_not_observed',
  'native_submission_unconfirmed', 'native_send_rejected', 'operation_result_not_persisted',
]);

function checkPrivate(target, directory = false) {
  const stat = fs.lstatSync(target);
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
      || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
    throw Error('control_log_not_private');
}

function open(readOnly) {
  const { DatabaseSync } = load('node:sqlite');
  if (!readOnly) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  checkPrivate(directory, true);
  if (!readOnly) {
    try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  checkPrivate(file);
  return new DatabaseSync(file, { readOnly });
}

let nextWarning = 0;
function write(run) {
  let db;
  try {
    db = open(false);
    db.exec(`PRAGMA busy_timeout = 100; PRAGMA trusted_schema = OFF;
    PRAGMA secure_delete = ON; PRAGMA max_page_count = 256;
    CREATE TABLE IF NOT EXISTS controls (
      timestamp INTEGER NOT NULL, computer_id TEXT NOT NULL, phone_id TEXT,
      controller_id TEXT NOT NULL, controller_label TEXT NOT NULL, source TEXT NOT NULL,
      operation_id TEXT NOT NULL, action_kind TEXT NOT NULL, outcome TEXT NOT NULL, reason_code TEXT,
      PRIMARY KEY (source, controller_id, operation_id)
    ) STRICT;
    BEGIN IMMEDIATE;`);
    const result = run(db);
    db.prepare('DELETE FROM controls WHERE timestamp < ?').run(Date.now() - retention);
    db.prepare(`DELETE FROM controls WHERE rowid IN (
      SELECT rowid FROM controls ORDER BY timestamp DESC, rowid DESC LIMIT -1 OFFSET ?
    )`).run(capacity);
    db.exec('COMMIT');
    return result;
  } catch {
    // Each new receipt may try once. The short SQLite timeout bounds contention.
    const now = Date.now();
    if (now >= nextWarning) {
      nextWarning = now + 60_000;
      console.error('[control-log] storage unavailable');
    }
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
}

export function controlLogEntry({ source, client, device, id, action, at, phoneId }) {
  if (!Object.hasOwn(labels, source) || !actions.has(action) || typeof id !== 'string') return;
  if (!operationId.test(id) && !(source === 'pwa' && action === 'termSend' && /^[a-f0-9]{32}$/.test(id))) return;
  const controller = createHash('sha256').update(JSON.stringify([source, client, device])).digest('hex');
  const key = [source, controller, id];
  try {
    const computer = computerId();
    const phone = action.startsWith('phone_') && /^[a-f0-9]{8}$/.test(phoneId) ? phoneId : null;
    const saved = write(db => db.prepare(`INSERT OR IGNORE INTO controls
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'UNKNOWN', 'receipt_pending')`)
      .run(at, computer, phone, controller, `${labels[source]} · ${controller.slice(0, 12)}`, source, id, action));
    if (saved?.changes === 1) return key;
  } catch {
    return undefined;
  }
}

export function controlLogOutcome(key, action, state, reason) {
  if (!key) return;
  const code = receiptReasons.has(reason) ? reason : publicErrorCode({ code: reason });
  let outcome = 'UNKNOWN';
  if (state === 'FAILED' || state === 'REJECTED') outcome = blocked.has(code) ? 'BLOCKED' : 'FAILED';
  else if (state === 'BLOCKED') outcome = 'BLOCKED';
  else if (state === 'SUCCEEDED' || state === 'ACKNOWLEDGED'
      || (state === 'QUEUED' && (action === 'create_task' || action === 'retry_task'))
      || (state === 'RUNNING' && ['start_task', 'submit_task', 'approve_task'].includes(action))
      || (state === 'CANCELLED' && action === 'cancel_task')) outcome = 'SUCCEEDED';
  const safeReason = outcome === 'SUCCEEDED' ? null
    : code !== 'operation_failed' ? code : outcome === 'UNKNOWN' ? 'unconfirmed_outcome' : 'operation_failed';
  write(db => db.prepare(`UPDATE controls SET outcome = ?, reason_code = ?
    WHERE source = ? AND controller_id = ? AND operation_id = ? AND action_kind = ? AND outcome = 'UNKNOWN'`)
    .run(outcome, safeReason, ...key, action));
}

export function confirmMcpControl(id, at, source = 'mcp', action = 'send_message') {
  // Match the original reservation, regardless of which authorized client performs the lookup.
  write(db => db.prepare(`UPDATE controls SET outcome = 'SUCCEEDED', reason_code = NULL
    WHERE source = ? AND operation_id = ? AND timestamp = ?
      AND action_kind = ? AND outcome = 'UNKNOWN'`).run(source, id, at, action));
}

export function recentControls() {
  let db;
  try {
    db = open(true);
    return db.prepare(`SELECT * FROM controls WHERE timestamp >= ?
      ORDER BY timestamp DESC, rowid DESC LIMIT ?`).all(Date.now() - retention, capacity).map(row => {
      const { phone_id, reason_code, ...fields } = row;
      return { ...fields, timestamp: new Date(row.timestamp).toISOString(),
        ...(phone_id ? { phone_id } : {}), ...(reason_code ? { reason_code } : {}) };
    });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  } finally {
    db?.close();
  }
}
