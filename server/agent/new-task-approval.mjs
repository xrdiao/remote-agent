import { readConfig } from '../../lib/auth.mjs';

export const NEW_TASK_APPROVAL_MODES = ['approve_for_me', 'ask'];

export function newTaskApprovalMode(requested) {
  const mode = requested ?? readConfig().newTaskApprovalMode ?? 'approve_for_me';
  if (!NEW_TASK_APPROVAL_MODES.includes(mode)) throw Error('invalid_new_task_approval_mode');
  return mode;
}

export function nativeDefaultApproval(threadId, requested) {
  return { thread_id: threadId, requested, actual: null, state: 'native_default',
    reason: 'native_approval_mode_unsupported' };
}
