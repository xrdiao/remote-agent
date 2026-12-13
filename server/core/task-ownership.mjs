// The optional MCP integration installs its durable task reader once.
let taskOwner = () => false;
let refreshTaskOwner = taskOwner;
let approvalOwner = () => undefined;

export function registerNativeTaskOwnership(check, refresh = check) {
  const previous = taskOwner, previousRefresh = refreshTaskOwner;
  taskOwner = check;
  refreshTaskOwner = refresh;
  return () => {
    if (taskOwner !== check) return;
    taskOwner = previous;
    refreshTaskOwner = previousRefresh;
  };
}

export function registerTaskApprovalOwnership(findOwner) {
  const previous = approvalOwner;
  approvalOwner = findOwner;
  return () => { if (approvalOwner === findOwner) approvalOwner = previous; };
}

export function assertTaskApprovalOwner(binding, taskId) {
  const owner = approvalOwner(binding);
  if (owner && owner !== taskId) throw new Error('native_approval_owned_by_submitter');
}

export function assertNativeSessionUnclaimedByTask(binding) {
  if (!binding.host && taskOwner(binding, { exact: true })) throw new Error('native_session_claimed');
}

export async function assertFreshNativeSessionUnclaimedByTask(binding) {
  if (!binding.host && taskOwner(binding, { exact: true }) && await refreshTaskOwner(binding))
    throw new Error('native_session_claimed');
}
import { reconcileDispatchClaims } from './dispatch-capacity.mjs';


export function reconcileNativeSessionTaskClaim(binding) {
  if (!binding.host && taskOwner(binding, { exact: true }))
    return reconcileDispatchClaims({ app: binding.app, threadId: binding.threadId, windowId: binding.windowId });
}
