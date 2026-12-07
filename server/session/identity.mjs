import { agentDefinitions, taskSessionKey, taskTransport } from '../agents/definitions.mjs';

function addressKey(binding, session) {
  const { app, host, sessionProject, project } = binding;
  return JSON.stringify([host || sessionProject?.host || project?.host || '', app, session]);
}

/** Identity of the native writer, shared by connection, task and Fusion bindings. */
export function nativeWriterKey(binding) {
  const exact = nativeConversationKey(binding);
  if (exact) return exact;
  const windowId = binding.windowId ?? binding.window_id;
  return agentDefinitions[binding.app]?.task && windowId ? addressKey(binding, JSON.stringify(['window', windowId])) : null;
}

/** Match an observed native turn before acting on an existing durable intent. */
export function matchesNativeTurn(expected, observed) {
  return !!expected?.threadId && expected.turnId != null && expected.turnId !== ''
    && observed?.threadId === expected.threadId && observed.turnId === expected.turnId
    && (!expected.generationId || observed.generationId == null || observed.generationId === expected.generationId);
}

/** A persistent session never collapses to a window-only identity. */
export function nativeConversationKey(binding) {
  const session = binding.app && taskSessionKey(binding.app, binding);
  return session ? addressKey(binding, session) : null;
}

export function sameNativeConversation(left, right) {
  const key = nativeConversationKey(left);
  return !!key && key === nativeConversationKey(right);
}

export function matchesNativeTaskSignal(row, { binding, ...signal }) {
  if (binding.projectPath !== row.project || binding.deviceId && binding.deviceId !== row.device
      || !sameNativeConversation({ app: row.app, ...binding }, row)
      || taskTransport(agentDefinitions[row.app].task, row.window_id, row.thread_id)?.transportId !== binding.transportId) return false;
  const pairs = [
    [signal.nativeRequestId, row.native_request_id],
    [signal.nativeMessageId, row.native_message_id || row.dispatch_boundary?.message_id],
    [signal.nativeTurnId, row.cancel_native_turn_id ?? row.native_turn_id ?? row.native_submission?.turnId],
    [signal.generationId, row.cancel_native_generation_id ?? row.native_generation_id],
    [signal.nativeQueueId, row.native_queue_id],
  ].filter(([supplied]) => supplied != null && supplied !== '');
  return pairs.length > 0 && pairs.every(([supplied, saved]) => supplied === saved);
}
