import { isDesktopTaskApp } from '../../agent/task-events.mjs';

function reject(code) {
  throw Object.assign(Error(code), { code, outcomeUnknown: false });
}

export function validateNewTaskOptions({ app, fast }) {
  if (fast && app !== 'codex' && app !== 'cursor') reject('native_operation_unsupported');
}

export async function preflightCodexCreate(task, { readConfig, readModels, readSpeed }) {
  if (!task.model && !task.effort && !task.fast) return;
  const config = await readConfig(task.project);
  const models = await readModels(config?.model_provider);
  const id = model => model.model || model.id;
  const requested = task.routing_settings?.model || task.model;
  const matches = requested ? models.filter(model => !model.hidden && (id(model) === requested || model.displayName === requested)) : [];
  if (requested && matches.length !== 1) reject('native_setting_not_available');
  const selected = matches[0] || models.find(model => id(model) === config?.model)
    || (!config?.model && models.find(model => model.isDefault));
  if (!selected) return;
  const effort = task.routing_settings?.effort || task.effort;
  if (effort && Array.isArray(selected.supportedReasoningEfforts)
      && !selected.supportedReasoningEfforts.some(item => item.reasoningEffort === effort)) reject('native_setting_not_available');
  if (task.fast) {
    const options = await readSpeed(selected);
    const matching = options.filter(item => item.label === task.fast || (item.id ?? 'default') === task.fast
      || task.fast === 'on' && item.icon === 'fast' || task.fast === 'off' && item.id === null);
    if (matching.length !== 1) reject('native_setting_not_available');
  }
}

export async function preflightOpenCodeCreate(task, state) {
  if (!task.model && !task.effort) return;
  await state.connect();
  if (!state.connected) reject('native_creation_adapter_unavailable');
  const model = task.routing_settings?.model || task.model;
  const selected = state.models.get(model || state.selection(task.project).key);
  if (model && !selected) reject('native_setting_not_available');
  const effort = task.routing_settings?.effort || task.effort;
  if (selected && effort && !['default', '默认（服务端）'].includes(effort)
      && !Object.hasOwn(selected.variants || {}, effort)) reject('native_setting_not_available');
}

export function desktopTerminalType(row) {
  if (!isDesktopTaskApp(row.app) || !row.window_id || !row.thread_id || row.native_queued !== false
      || row.native_request_id !== row.task_id || !row.native_message_id || row.native_last_user_message_id !== row.native_message_id
      || !(typeof row.native_turn_id === 'string' && row.native_turn_id || Number.isSafeInteger(row.native_turn_id))) return;
  if (row.state === 'COMPLETED' && Number.isFinite(row.completed) && row.completed > 0) return 'completed';
  if (row.state === 'FAILED') return 'failed';
  if (row.state === 'CANCELLED' && row.note === 'native_turn_interruption_confirmed') return 'cancelled';
}

export function reconcileCodexCommandApproval(row, evidence) {
  const expected = row.approval_native_command, response = row.approval_response;
  if (row.app !== 'codex' || response?.state !== 'UNCONFIRMED' || !evidence || !expected
      || evidence.itemId !== expected.itemId || evidence.turnId !== expected.turnId
      || evidence.outcome !== (response.decision === 'once' ? 'executed' : 'declined')) return false;
  row.approval_response = { request_id: response.request_id, decision: response.decision,
    state: 'CONFIRMED', evidence };
  return true;
}
export function hasConfirmedCodexReject(row, status) {
  return row.app==='codex' && row.approval_response?.decision==='reject' && status?.confirmedCancellation===true
    && status.lastUserMessageId===row.native_message_id
    && status.nativeTurnId===(row.native_submission?.turnId ?? row.approval_native_command?.turnId ?? row.approval_native_turn_id);
}
export function hasConfirmedCodexBackendInterruption(row, status) {
  const proof = status?.nativeSubmission;
  return row.app === 'codex' && row.window_id === 'backend' && status?.confirmedCancellation === true
    && proof?.transport === 'codex:app-server' && proof.requestId === row.native_request_id
    && proof.threadId === row.thread_id && proof.receipt === row.native_message_id
    && status.lastUserMessageId === proof.receipt && status.nativeTurnId === proof.turnId;
}
