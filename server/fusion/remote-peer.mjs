import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { timing } from '../task-timing.mjs';
import { boundPeerWorkspace, peerWorkspaceBindings, sendPeerWorkspace } from '../peer/workspace.mjs';
import { fusionProject } from './state.mjs';

export async function resolveWorkerTargets(requested, signal) {
  if (!requested || Object.keys(requested).length === 0) return {};
  const bindings = new Map(peerWorkspaceBindings().map(row => [row.workspace, row.target]));
  const entries = Object.entries(requested);
  if (entries.length > 8) throw Error('fusion_invalid_update');
  return Object.fromEntries(await Promise.all(entries.map(async ([name, workspace]) => {
    const target = bindings.get(workspace);
    if (!target || !/^[a-zA-Z0-9_-]{1,40}$/.test(name) || ['__proto__', 'constructor', 'prototype'].includes(name))
      throw Error('workspace_not_authorized');
    boundPeerWorkspace(workspace, target);
    const inspected = await sendPeerWorkspace({ workspace }, 'inspect', signal);
    if (inspected.computer !== target || typeof inspected.root !== 'string') throw Error('workspace_not_authorized');
    const project = fusionProject(inspected.root, 'ra-peer:' + target + ':' + workspace);
    const catalog = await remotePeerCatalog(project, signal);
    return [name, { project, app: catalog.app, model: catalog.model, effort: catalog.effort }];
  })));
}

const pattern = /^ra-peer:([a-f0-9]{16}):([0-9a-f-]{36})$/;
export function remotePeerProject(project) {
  const found = pattern.exec(project?.host || '');
  return found ? { target: found[1], workspace: found[2], root: project.root } : null;
}
export function peerFusionProjects() {
  return peerWorkspaceBindings().map(({ target, workspace }) => ({
    target, workspace, host: 'ra-peer:' + target + ':' + workspace,
    app: 'opencode', kind: 'remote-agent',
  }));
}
export function verifyRemotePeerProject(project) {
  const peer = remotePeerProject(project);
  if (!peer) throw new Error('远程 Fusion 项目需使用已授权的 RA Peer host');
  // No implicit fallback from a remote assignment to local execution.
  boundPeerWorkspace(peer.workspace, peer.target);
  if (typeof peer.root !== 'string' || !peer.root.startsWith('/'))
    throw new Error('远程工作区必须使用目标机器上的绝对路径');
  return peer;
}
export async function remotePeerCatalog(project, signal) {
  const { target, workspace, root } = verifyRemotePeerProject(project);
  const catalog = await sendPeerWorkspace({ workspace }, 'agent-catalog', signal);
  if (catalog.computer !== target || catalog.root !== root || catalog.app !== 'opencode' || !catalog.ready)
    throw new Error('远端原生 Agent 身份或项目目录与授权不一致');
  if (typeof catalog.defaultModel !== 'string' || !/^[a-zA-Z0-9_.\/-]{3,180}$/.test(catalog.defaultModel) || !catalog.defaultModel.includes('/'))
    throw new Error('目标原生配置尚无已确认的默认模型，不能派工');
  return { computer: target, root, app: 'opencode', ready: true, model: catalog.defaultModel, effort: '', source: 'target-native-default-model', pricing: null,
    sessionReuse: catalog.sessionReuse === true };
}
async function peerEvidence(request, scope, target, workspace) {
  const explicitFiles = scope.filter(name => !name.endsWith('/') && !/^(?:\.|.*\/[.])/.test(name));
  const files = (await Promise.all(explicitFiles.slice(0, 4).map(async name => {
    const file = await request('read-file', { path: name }).catch(() => null);
    if (file?.computer !== target || file.workspace !== workspace || file.path !== name || file.truncated
        || !Number.isSafeInteger(file.size) || file.size > 2048 || typeof file.text !== 'string'
        || Buffer.byteLength(file.text) > 2048) return null;
    return { path: name, exists: true, directory: false, excerpt: file.text,
      sha256: createHash('sha256').update(file.text).digest('hex') };
  }))).filter(Boolean);
  return { available: false, at: Date.now(), source: 'RA Peer 签名文件回读', files,
    reason: files.length ? '已回读授权范围内的远端文件片段，供独立核对' : '没有可回读的授权小文件' };
}

export async function executeRemotePeer({ project, jobId, model, prompt, access = 'read', scope = ['.'], recovering = false,
  previousJobId, expectedThreadId, expectedMessageId, signal, onSubmitting = () => {}, onSubmitted = () => {}, onOpen = () => {}, onWaiting = () => {}, timeoutMs = timing('fusion_peer_deadline') }) {
  const { target, workspace, root } = verifyRemotePeerProject(project);
  const request = (action, fields = {}) => sendPeerWorkspace({ workspace, ...fields }, action, signal);
  let threadId = expectedThreadId;
  let messageId = expectedMessageId?.startsWith('peer:') ? undefined : expectedMessageId;
  let reconciling = recovering;
  if (!recovering) {
    const catalog = await remotePeerCatalog(project, signal);
    if (model && model !== catalog.model)
      throw new Error('远端模型不是当前原生已确认的默认模型，请先重新读取目标能力');
    if (previousJobId && !catalog.sessionReuse) throw new Error('目标 RA Peer 尚未支持原生 Worker 会话续接');
    const opened = await request('agent-open', { jobId, ...(previousJobId ? { previousJobId } : {}) });
    if (opened.state === 'dispatch_capacity_full') {
      const { inUse, limit } = opened.dispatchCapacity;
      throw new Error(`目标电脑 OpenCode 自动派发容量已满（${inUse}/${limit}），有空位后再续接`);
    }
    if (opened.state === 'dispatch_queue_pending')
      throw new Error('目标电脑的 OpenCode 有更早的等待任务，请在容量可用后续接');
    if (opened.state !== 'open' || !opened.threadId)
      throw new Error('远端创建结果未知：不能重新创建重复会话');
    if (previousJobId && opened.threadId !== expectedThreadId)
      throw new Error('远端未返回原 Worker 会话，不能继续提交');
    threadId = opened.threadId;
    await onOpen(threadId);
    await onSubmitting();
    const submitted = await request('agent-submit', { jobId, text: prompt, model, access, scope });
    if (submitted.state !== 'submitted' || submitted.threadId !== opened.threadId
        || submitted.jobId !== jobId || !submitted.messageId)
      throw new Error('远端提交结果未知：不能重复提交');
    messageId = submitted.messageId;
    await onSubmitted(submitted.threadId, messageId);
  }
  const deadline = Date.now() + timeoutMs;
  let unconfirmedSince;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    let status;
    try { status = await request('agent-status', { jobId }); }
    catch (error) {
      signal?.throwIfAborted();
      unconfirmedSince ??= Date.now();
      if (![502, 503, 504].includes(error.status) || Date.now() - unconfirmedSince >= timing('fusion_peer_observation_grace')
          || Date.now() >= deadline) throw error;
      await delay(timing('fusion_peer_poll'), undefined, { signal });
      continue;
    }
    unconfirmedSince = undefined;
    const terminal = ['completed', 'failed', 'stopped'].includes(status.state);
    if (status.computer !== target || status.root !== root || status.jobId !== jobId
        || (status.threadId || terminal || status.submitted) && status.threadId !== threadId
        || (messageId && status.messageId && status.messageId !== messageId))
      throw new Error('远端状态回执身份不匹配');
    if (reconciling && status.submitted && (status.messageId || messageId)) {
      messageId ||= status.messageId;
      reconciling = false;
      await onSubmitted(threadId, messageId);
    }
    if (!messageId && ['completed', 'failed', 'awaiting_user'].includes(status.state))
      throw new Error('远端未确认原生消息身份：保留原任务待核对');
    if (status.state === 'awaiting_user') {
      if (!status.waiting || !['permission', 'question'].includes(status.waiting.kind)
          || !status.waiting.id) throw new Error('远端审批身份不完整，任务保留待核对');
      onWaiting(status.waiting);
    } else onWaiting(null);
    if (status.state === 'stopped') return { stopped: true, completed: false, text: status.text || '', endedAt: Date.now(), usage: { actualCost: 'unknown', basis: '远端已停止' } };
    if (status.state === 'failed')
      return { completed: false, error: status.error || '远端原生 Agent 执行失败', text: status.text || '',
        endedAt: Date.now(), usage: { actualCost: 'unknown', basis: '远端未提供实际计费' } };
    if (status.state === 'completed')
      return { completed: true, text: status.text, endedAt: Date.now(),
        usage: { actualCost: 'unknown', basis: '远端未提供实际计费' },
        changes: await peerEvidence(request, scope, target, workspace),
        remote: { target, workspace, threadId: status.threadId, tools: status.tools } };
    if (status.state === 'unknown') throw new Error('远端 Agent 状态未知：保留原任务 ID 待人工核对，禁止重新派工');
    await delay(timing('fusion_peer_poll'), undefined, { signal });
  }
  throw new Error('远端 Agent 结果尚未确认：保留任务 ID，不重复提交');
}
export async function stopRemotePeer(project, jobId) {
  const peer = verifyRemotePeerProject(project);
  return sendPeerWorkspace({ workspace: peer.workspace, jobId }, 'agent-stop');
}
export async function closeRemotePeer(project, jobId) {
  const peer = verifyRemotePeerProject(project);
  return sendPeerWorkspace({ workspace: peer.workspace, jobId }, 'agent-close');
}

export async function readRemotePeer(project, jobId) {
  const peer = verifyRemotePeerProject(project);
  return sendPeerWorkspace({ workspace: peer.workspace, jobId }, 'agent-status');
}
export async function answerRemotePeer(project, jobId, waiting, reply) {
  const peer = verifyRemotePeerProject(project);
  if (!waiting || !['permission', 'question'].includes(waiting.kind) || !waiting.id)
    throw new Error('远端原生审批身份不完整');
  const args = { workspace: peer.workspace, jobId, kind: waiting.kind, requestId: waiting.id,
    ...(waiting.kind === 'permission' ? { reply } : { answers: reply }) };
  return sendPeerWorkspace(args, 'agent-answer');
}
