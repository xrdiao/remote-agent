import { readConfig } from '../../lib/auth.mjs';

const codexModes = ['approve_for_me', 'ask'];
export const CLAUDE_PROJECT_EDITS = 'accept_edits_in_project';
export const NEW_TASK_APPROVAL_MODES = [...codexModes, CLAUDE_PROJECT_EDITS];

const modesByApp = new Map([['codex', codexModes], ['claude', ['ask', CLAUDE_PROJECT_EDITS]]]);
export const appApprovalModes = app => modesByApp.get(app) ?? [];

export function newTaskApprovalMode(requested) {
  const mode = requested ?? readConfig().newTaskApprovalMode ?? 'approve_for_me';
  if (!codexModes.includes(mode)) throw Error('invalid_new_task_approval_mode');
  return mode;
}

export function nativeDefaultApproval(threadId, requested, { requireRequested = false } = {}) {
  return { thread_id: threadId, requested: requested ?? null, actual: null,
    state: requested && requireRequested ? 'blocked' : 'native_default',
    reason: requested ? 'native_approval_mode_unsupported' : 'native_approval_readback_unconfirmed' };
}
