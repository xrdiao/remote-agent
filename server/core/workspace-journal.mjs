import { digestId, hash, RaCoreError, workspaceActions } from './workspace-contract.mjs';

const keys = row => [row.device, row.origin, row.id];
const storageError = () => new RaCoreError(503, 'journal_unavailable');

export function activationView(row, now) {
  const actions = JSON.parse(row.actions);
  if (!Array.isArray(actions) || !actions.length || actions.some(action => !workspaceActions.includes(action)) || !digestId(row.binding_key))
    throw storageError();
  const state = row.revoked_at !== null ? 'revoked' : row.expires_at <= now ? 'expired' : row.uses >= row.max_uses ? 'exhausted' : 'active';
  return { id: row.id, originId: row.origin, nodeId: row.node, workspaceId: row.workspace, actions, state,
    grantVerifiedAt: row.verified_at, expiresAt: row.expires_at, maxUses: row.max_uses, uses: row.uses, revokedAt: row.revoked_at };
}

function resultView(json) {
  if (!json) return null;
  const result = JSON.parse(json);
  const summary = {};
  for (const key of ['size', 'entryCount', 'exitCode']) if (Number.isSafeInteger(result[key])) summary[key] = result[key];
  for (const key of ['sent', 'closed', 'exited', 'truncated']) if (typeof result[key] === 'boolean') summary[key] = result[key];
  return summary;
}

export function operationView(row) {
  const origin = { id: row.origin, deviceId: row.device, computerId: row.computer, app: row.app, threadId: row.thread,
    ...(row.project ? { projectId: row.project } : {}) };
  const artifacts = row.artifact_path === null ? [] : [{
    id: hash([...keys(row), row.node, row.workspace]), kind: row.action === 'list-files' ? 'directory' : 'file',
    nodeId: row.node, workspaceId: row.workspace,
  }];
  return { id: row.id, origin, nodeId: row.node, workspaceId: row.workspace, action: row.action, activationId: row.activation,
    state: row.state, reservedAt: row.reserved_at, startedAt: row.started_at, finishedAt: row.finished_at,
    useNumber: row.use_number, useLimit: row.use_limit, artifacts, result: resultView(row.result),
    error: row.error_code, peerStatus: row.peer_status };
}
