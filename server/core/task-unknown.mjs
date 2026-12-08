import { agentDefinitions, taskTransport } from '../agents/definitions.mjs';
import { timing } from '../task-timing.mjs';
import { publicErrorCode } from '../integrations/ra-mcp/errors.mjs';

const byNote = {
  native_cancel_confirmation_timeout: ['cancel', 'cancel_confirmation', 'deadline'],
  native_cancel_requested_unconfirmed: ['cancel', 'cancel_confirmation', 'unconfirmed'],
  native_approval_submit_unconfirmed: ['approval', null, 'unconfirmed'],
  native_occupancy_unverified: ['observation', 'dispatch_observation', 'stale_observation'],
  native_idle_without_terminal_result: ['observation', null, 'idle_without_result'],
  native_query_detached: ['observation', null, 'native_gone'],
  native_session_no_longer_exists: ['observation', null, 'native_gone'],
  native_dispatch_unconfirmed_after_restart: ['recovery', null, 'interrupted_dispatch'],
  task_project_changed: ['observation', null, 'binding_changed'],
};
const approvalWindow = {
  'claude:agent-sdk': 'claude_decision',
  'codex:app-server': 'codex_decision',
  'opencode:api': 'opencode_control',
};
const submitWindow = {
  query: 'claude_ack',
  prompt_async: 'opencode_ack',
  'session/prompt': 'agy_acceptance',
  command: 'opencode_ack',
  'turn/start': 'codex_rpc',
  'turn/steer': 'codex_rpc',
  'thread/queue/add': 'codex_rpc',
  send: 'desktop_prompt_ack',
};
const boundedReceipts = new Set(['native_receipt_pending', 'native_submit_not_confirmed',
  'native_receipt_unconfirmed', 'native_devin_submission_unconfirmed', 'native_submit_unconfirmed', 'agy_native_receipt_timeout']);
const explicitReasons = new Set([...Object.keys(byNote), ...boundedReceipts, 'native_creation_unconfirmed',
  'native_status_unavailable', 'native_session_not_confirmed', 'native_creation_readiness_timeout',
  'native_created_session_readiness_timeout', 'native_send_outcome_unknown', 'native_dispatch_unconfirmed_after_restart']);

function sourceFields(row) {
  if (row.occupancy_release?.source === 'relay_startup') return ['recovery', null, 'restart_observation'];
  if (row.occupancy_release?.operation_id && row.note === 'native_occupancy_unverified')
    return ['observation', null, 'manual_reconcile'];
  if (row.note === 'native_approval_submit_unconfirmed') {
    const route = taskTransport(agentDefinitions[row.app]?.task, row.window_id, row.thread_id);
    return ['approval', approvalWindow[route?.transportId] ?? null, 'unconfirmed'];
  }
  if (Object.hasOwn(byNote, row.note)) return byNote[row.note];
  if (row.native_creation && row.error === 'native_created_session_readiness_timeout')
    return ['preflight', 'desktop_create_ready', 'deadline'];
  if (row.note === 'native_creation_unconfirmed' || row.dispatch_boundary?.phase === 'creating')
    return ['creation', null, 'unconfirmed'];
  if (row.dispatch_boundary?.phase === 'submitting' && !row.submitted) {
    const method = row.dispatch_boundary.method;
    const window = boundedReceipts.has(row.error) && Object.hasOwn(submitWindow, method) ? submitWindow[method] : null;
    return ['submit', window, 'unconfirmed'];
  }
  return ['observation', null, 'unconfirmed'];
}

export function describeUnknown(row, record = false) {
  if (!record && row.unknown_origin) return row.unknown_origin;
  if (!record) return { phase: 'legacy', window: null, basis: 'origin_not_recorded',
    reason: 'legacy_unknown', observed_at: row.updated ?? null };
  const [phase, window, basis] = sourceFields(row);
  const raw = row.error || row.note;
  const reason = explicitReasons.has(raw) ? raw : publicErrorCode({ code: raw });
  return { phase, window, basis, reason, observed_at: Date.now(),
    ...(window && { configured_ms: timing(window) }) };
}

export function summarizeUnknownSources(rows, device, { app, invalidCount = 0 } = {}) {
  const groups = new Map();
  let total = 0;
  for (const row of rows) {
    if (row.device !== device || row.state !== 'UNKNOWN' || app && row.app !== app) continue;
    const { phase, window, basis, reason } = describeUnknown(row);
    const key = JSON.stringify([row.app, phase, window, basis, reason]);
    if (!groups.has(key)) groups.set(key, { app: row.app, phase, window, basis, reason, count: 0 });
    groups.get(key).count++;
    total++;
  }
  return { total, sources: [...groups.values()].sort((a, b) => b.count - a.count
    || a.app.localeCompare(b.app) || a.phase.localeCompare(b.phase) || a.reason.localeCompare(b.reason)),
    complete: !invalidCount, invalid_record_count: invalidCount, state_source: 'task_ledger', fresh: false };
}
