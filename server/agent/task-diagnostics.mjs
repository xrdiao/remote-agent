import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DATA_DIR } from '../../lib/auth.mjs';
import { publicErrorCode } from './operation-errors.mjs';
import { agentDefinitions, taskTransports } from '../agents/definitions.mjs';
import { boundedAcpDiagnostic } from './native-process-diagnostics.mjs';

const context = new AsyncLocalStorage();
const require = createRequire(import.meta.url);
const dayMs = 86_400_000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const nativeId = /^[\w-][\w.:-]*(?:\/[\w.:-]+)*$/;
const credential = /^(?:(?:gh[pousr]|github_pat|sk|AKIA)[_-]|bearer[:_])/i;
const appIds = new Set(Object.keys(agentDefinitions));
const transports = new Set(Object.values(agentDefinitions).flatMap(entry => taskTransports(entry.task).map(route => route.transportId)));
const sources = new Set(['mcp', 'pwa', 'hub', 'local']);
const phases = new Set(['dispatch', 'selection', 'baseline', 'submit', 'receipt', 'state', 'approval', 'cancel', 'reconcile', 'native_acp']);
const labels = new Set([
  'operation_started', 'queued_for_dispatch', 'dispatch_started', 'dispatch_preflight', 'dispatch_capacity_full',
  'explicit_continuation', 'explicit_thread', 'explicit_new', 'session_reused', 'session_created', 'session_select_failed',
  'native_window_writer', 'app_server_writer', 'app_server_directory',
  'session_binding_mismatch', 'baseline_read', 'baseline_read_failed', 'composer_binding_changed',
  'composer_draft_ready', 'composer_handler_called', 'composer_handler_not_called', 'composer_not_accepted',
  'composer_control_unavailable', 'composer_draft_not_ready', 'composer_disabled', 'composer_submitting',
  'composer_target_changed', 'composer_handler_missing', 'composer_handler_rejected', 'composer_handler_threw',
  'receipt_baseline_unavailable', 'native_write_started', 'native_write_rejected', 'native_write_acknowledged',
  'composer_preflight_failed', 'composer_not_ready', 'draft_not_committed', 'input_empty', 'send_control_not_bound',
  'send_control_disabled', 'handler_rejected', 'session_changed', 'session_unavailable',
  'attachments_changed', 'turn_changed', 'native_request_pending', 'queue_control_unavailable', 'steer_unsupported',
  'no_new_native_message', 'native_candidate_text_mismatch', 'native_candidate_attachment_mismatch',
  'readback_candidate_scan', 'readback_failed', 'readback_unconfirmed', 'readback_matched', 'readback_ambiguous',
  'native_receipt_pending', 'native_receipt_unconfirmed', 'native_submit_unconfirmed', 'native_create_unconfirmed',
  'native_read_binding_changed', 'native_cancel_requested_unconfirmed', 'native_cancel_confirmation_pending',
  'native_cancel_tool_returned', 'native_cancel_interrupt_acknowledged', 'native_cancel_acknowledged',
  'native_turn_interruption_confirmed', 'native_cancel_not_dispatched', 'cannot_prove_active_native_turn_for_cancel',
  'native_idle_without_terminal_result', 'native_dispatch_unconfirmed_after_restart', 'native_occupancy_unverified',
  'native_query_detached', 'native_window_closed', 'native_session_binding_missing', 'native_creation_unconfirmed',
  'native_approval_acknowledged', 'native_queue_acknowledged', 'native_create_never_dispatched',
  'native_turn_failed', 'native_pending_request_mismatch', 'native_request_receipt_unconfirmed',
  'native_message_receipt_mismatch', 'native_turn_receipt_mismatch', 'native_generation_receipt_mismatch',
  'native_submission_receipt_unavailable', 'native_submission_receipt_mismatch',
  'native_send_not_triggered', 'state_updated', 'native_turn_waiting', 'native_turn_active', 'native_turn_finished',
  'target_busy', 'target_missing', 'no_reusable_session', 'automatic_reuse', 'automatic_new',
  'native_status_unavailable', 'claude_exact_receipt_unavailable', 'claude_history_has_prompt_without_terminal_proof',
  'claude_pending_callback_not_live', 'native_submit_preflight',
  'native_approval_submit_unconfirmed', 'native_approval_confirmed', 'approval_preflight', 'approval_answered',
  'approval_rejected', 'cancel_preflight', 'cancel_rejected', 'cancel_waiting_for_tool', 'native_cancel_aborted_request_confirmed',
  'native_cancel_confirmation_timeout', 'native_submission_reconciled', 'relay_startup', 'manual_reconcile',
  'reconcile_observed', 'reconcile_unavailable', 'pwa_send_enqueued', 'pwa_send_cancelled_before_submit',
  'pwa_send_preflight_failed', 'pwa_send_disconnected', 'pwa_send_binding_changed', 'native_cancel_action_returned',
  'native_reservation_id', 'native_receipt_deadline_elapsed', 'native_message_role_mismatch',
  'claude_stream_closed_without_exact_result',
  'claude_relay_shutdown_without_exact_result', 'claude_original_submission_exists', 'operation_receipt_lookup', 'queue_receipt',
]);
const categories = {
  from: new Set(['QUEUED', 'STARTING', 'CREATED', 'SUBMITTING', 'ACKNOWLEDGED', 'RUNNING', 'WAITING', 'COMPLETED', 'FAILED', 'CANCELLED', 'UNKNOWN']),
  to: new Set(['QUEUED', 'STARTING', 'CREATED', 'SUBMITTING', 'ACKNOWLEDGED', 'RUNNING', 'WAITING', 'COMPLETED', 'FAILED', 'CANCELLED', 'UNKNOWN']),
  action: new Set(['manage_session', 'set_session_setting', 'queue_action', 'create_task', 'submit_task', 'start_task', 'approve_task', 'cancel_task', 'reconcile_task', 'retry_task', 'send_message', 'send', 'stop', 'question', 'codexRequest', 'opencodeQuestion']),
  transport: transports,
  confirmation: new Set(['confirmed', 'acknowledged', 'pending', 'failed', 'queued', 'cancelled']),
  mode: new Set(['idle', 'start', 'now', 'steer', 'queue']),
  branch: new Set(['legacy', 'shared_acp', 'cloud']),
  disabled_by: new Set(['react_submit_disabled', 'aria_disabled', 'dom_disabled']),
  handler: new Set(['onSubmit', 'handleSend', 'onEnqueue', 'redux_enqueue', 'cloud_send_click', 'key', 'executeCommand', 'sendMessage']),
  kind: new Set(['permission', 'question']),
  decision: new Set(['once', 'reject']),
  method: new Set(['query', 'prompt_async', 'session/prompt', 'turn/start', 'turn/steer', 'thread/queue/add', 'desktop-submit', 'send', 'command', 'summarize']),
};
const fields = {
  id: ['window_id', 'thread_id', 'native_request_id', 'native_message_id', 'native_result_id', 'native_queue_id', 'queue_id',
    'native_turn_id', 'native_generation_id', 'request_id', 'expected_message_id', 'observed_message_id',
    'expected_turn_id', 'observed_turn_id', 'expected_generation_id', 'observed_generation_id'],
  ids: ['baseline_message_ids', 'baseline_queue_ids', 'observed_message_ids', 'observed_queue_ids',
    'matched_message_ids', 'matched_queue_ids'],
  number: ['baseline_count', 'observed_count', 'new_count', 'text_mismatch_count', 'image_mismatch_count',
    'stale_count', 'matched_count', 'draft_ready_at', 'handler_called_at', 'accepted_at',
    'cancel_deadline_at', 'elapsed_ms'],
  bool: ['available', 'busy', 'waiting', 'exact', 'native_idle', 'native_gone', 'previously_seen', 'terminal',
    'sdk_acknowledged', 'tool_returned', 'handler_pending'],
  reason: ['reason', 'native_reason', 'failure_reason'],
};

function safeId(value) {
  if (Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && value.length <= 180 && nativeId.test(value) && !credential.test(value)
      && !/^(?:[a-z]|file):\//i.test(value) && !value.includes('..'))
    return value;
}
const safeOperation = value => typeof value === 'string' && uuid.test(value) ? value : undefined;

export function diagnosticReason(error) {
  const raw = typeof error === 'string' ? error : error?.code || error?.message;
  return labels.has(raw) ? raw : publicErrorCode(typeof error === 'string' ? { code: error } : error);
}

function eventData(details) {
  const data = {};
  if (details.acp && typeof details.acp === 'object') data.acp = boundedAcpDiagnostic(details.acp);
  for (const [key, allowed] of Object.entries(categories))
    if (allowed.has(details[key])) data[key] = details[key];
  for (const key of fields.id) {
    const value = safeId(details[key]);
    if (value !== undefined) data[key] = value;
  }
  for (const key of fields.ids) {
    if (!Array.isArray(details[key])) continue;
    data[key] = details[key].slice(-16).map(safeId).filter(value => value !== undefined);
  }
  for (const key of fields.number)
    if (Number.isSafeInteger(details[key]) && details[key] >= 0) data[key] = details[key];
  for (const key of fields.bool)
    if (typeof details[key] === 'boolean') data[key] = details[key];
  for (const key of fields.reason)
    if (details[key]) data[key] = diagnosticReason(details[key]);
  return data;
}

function traceKey({ taskId, operationId, originOperationId, source }) {
  return taskId ? 'task:' + taskId : source + ':' + (safeOperation(originOperationId) || operationId);
}

function validatePrivate(target, isDirectory) {
  const stat = fs.lstatSync(target);
  if (!(isDirectory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
      || process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)) throw Error('task_diagnostics_not_private');
}

export function createTaskDiagnosticStore(directory, { capacity = 96, retentionDays = 14, now = Date.now } = {}) {
  const file = path.join(directory, 'traces.sqlite');
  let db, lastSweepDay, nextWarning = 0;
  const utcDay = time => Math.floor(time / dayMs);
  const cutoff = day => day - retentionDays + 1;

  function openDatabase(readOnly) {
    validatePrivate(directory, true);
    validatePrivate(file, false);
    const { DatabaseSync } = require('node:sqlite');
    return new DatabaseSync(file, { readOnly });
  }

  function writer() {
    if (db) return db;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    validatePrivate(directory, true);
    try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const open = openDatabase(false);
    try {
      open.exec(`PRAGMA busy_timeout = 100; PRAGMA trusted_schema = OFF; PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS trace_events (
          seq INTEGER PRIMARY KEY, device TEXT NOT NULL, trace TEXT NOT NULL,
          at INTEGER NOT NULL, day INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
          data TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS trace_events_ring ON trace_events (device, trace, seq DESC);
        CREATE INDEX IF NOT EXISTS trace_events_day ON trace_events (day);
        CREATE INDEX IF NOT EXISTS trace_events_hot ON trace_events (archived, day);
        CREATE TABLE IF NOT EXISTS trace_operations (
          device TEXT NOT NULL, operation TEXT NOT NULL, trace TEXT NOT NULL, day INTEGER NOT NULL,
          PRIMARY KEY (device, operation, trace)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS trace_operations_day ON trace_operations (day);`);
    } catch (error) {
      open.close();
      throw error;
    }
    return db = open;
  }

  function transaction(connection, run) {
    connection.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      connection.exec('COMMIT');
      return result;
    } catch (error) {
      connection.exec('ROLLBACK');
      throw error;
    }
  }

  function sweep(connection, day) {
    connection.prepare('DELETE FROM trace_events WHERE day < ?').run(cutoff(day));
    connection.prepare('DELETE FROM trace_operations WHERE day < ?').run(cutoff(day));
    connection.prepare('UPDATE trace_events SET archived = 1 WHERE archived = 0 AND day < ?').run(day);
  }

  function reportFailure() {
    const time = now();
    if (time >= nextWarning) {
      nextWarning = time + 60_000;
      console.warn('[task-diagnostics] trace storage unavailable');
    }
  }

  function write(trace, phase, details) {
    if (!trace || !phases.has(phase) || !sources.has(trace.source) || !trace.device) return;
    const taskId = safeOperation(trace.taskId), operationId = safeOperation(trace.operationId);
    if (!taskId && !operationId) return;
    const key = traceKey({ taskId, operationId, originOperationId: trace.originOperationId, source: trace.source });
    const at = now(), day = utcDay(at);
    const data = JSON.stringify({
      source: trace.source, phase,
      ...(taskId && { task_id: taskId }), ...(operationId && { operation_id: operationId }),
      ...(appIds.has(trace.app) && { app: trace.app }),
      ...eventData({ window_id: trace.windowId, thread_id: trace.threadId, ...details }),
    });
    try {
      const connection = writer();
      transaction(connection, () => {
        if (lastSweepDay !== day) sweep(connection, day);
        const last = connection.prepare('SELECT day, data FROM trace_events WHERE device = ? AND trace = ? ORDER BY seq DESC LIMIT 1')
          .get(trace.device, key);
        if (last?.day !== day || last.data !== data) {
          connection.prepare('INSERT INTO trace_events (device, trace, at, day, data) VALUES (?, ?, ?, ?, ?)')
            .run(trace.device, key, at, day, data);
          connection.prepare(`DELETE FROM trace_events WHERE seq IN (
            SELECT seq FROM trace_events WHERE device = ? AND trace = ? ORDER BY seq DESC LIMIT -1 OFFSET ?
          )`).run(trace.device, key, capacity);
        }
        if (operationId) connection.prepare(`INSERT INTO trace_operations VALUES (?, ?, ?, ?)
          ON CONFLICT (device, operation, trace) DO UPDATE SET day = excluded.day WHERE day <> excluded.day`)
          .run(trace.device, operationId, key, day);
      });
      lastSweepDay = day;
    } catch { reportFailure(); }
  }

  function maintain() {
    try {
      const day = utcDay(now());
      if (lastSweepDay === day || !db && !fs.existsSync(file)) return;
      const connection = writer();
      transaction(connection, () => sweep(connection, day));
      lastSweepDay = day;
    } catch { reportFailure(); }
  }

  function read(device, { task_id: task, operation_id: operation } = {}) {
    if (Boolean(task) === Boolean(operation) || task && !safeOperation(task) || operation && !safeOperation(operation))
      throw Error('invalid_diagnostic_selector');
    if (!db && !fs.existsSync(file)) return { traces: [] };
    const connection = db || openDatabase(true), from = cutoff(utcDay(now()));
    try {
      const keys = task ? [{ trace: 'task:' + task }]
        : connection.prepare('SELECT trace FROM trace_operations WHERE device = ? AND operation = ? AND day >= ? ORDER BY trace')
          .all(device, operation, from);
      const events = connection.prepare(`SELECT at, day, archived, data FROM trace_events
        WHERE device = ? AND trace = ? AND day >= ? ORDER BY seq`);
      return { traces: keys.map(({ trace }) => {
        const rows = events.all(device, trace, from).map(row => ({
          ...JSON.parse(row.data),
          timestamp: new Date(row.at).toISOString(),
          ...(row.archived && { archive_day: new Date(row.day * dayMs).toISOString().slice(0, 10) }),
        }));
        return { events: rows };
      }).filter(row => row.events.length) };
    } finally {
      if (!db) connection.close();
    }
  }

  return { write, read, maintain, close() { db?.close(); db = undefined; } };
}

const store = createTaskDiagnosticStore(path.join(DATA_DIR, 'task-diagnostics'));
export const readTaskDiagnostics = store.read;
export const closeTaskDiagnostics = store.close;
export function taskDiagnostic(row, operationId) {
  const active = context.getStore();
  const matching = active?.taskId === row.task_id && active.device === row.device ? active : undefined;
  const cancel = row.cancel_requested || ['native_cancel_requested_unconfirmed', 'native_cancel_confirmation_timeout',
    'native_turn_interruption_confirmed'].includes(row.note);
  return {
    source: matching?.source || 'mcp', device: row.device, taskId: row.task_id, app: row.app,
    windowId: row.window_id, threadId: row.thread_id,
    operationId: operationId || matching?.operationId || (cancel && row.cancel_operation_id) || row.start_operation_id || row.operation_id,
  };
}
export const currentTaskDiagnostic = () => context.getStore();
export const withTaskDiagnostic = (trace, run) => context.run(trace, run);
export const diagnosticEvent = (phase, details = {}, trace = context.getStore()) => store.write(trace, phase, details);
export function startTaskDiagnosticRetention() {
  store.maintain();
  const timer = setInterval(() => store.maintain(), 60 * 60 * 1000);
  timer.unref();
  return () => { clearInterval(timer); closeTaskDiagnostics(); };
}
