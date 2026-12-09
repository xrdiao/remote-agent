import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';

function within(base, target) {
  const relative = path.relative(base, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export function scopedNativePermissions(grant, access, scope, nativeBase) {
  if (!['read', 'write'].includes(access) || !Array.isArray(scope) || scope.length === 0)
    throw new PeerError(400, '远端任务访问权限无效');
  if (typeof nativeBase !== 'string' || !path.isAbsolute(nativeBase))
    throw new PeerError(409, '未核实原生工作区权限基准目录，不能执行远程任务');
  const root = fs.realpathSync(grant.root);
  const base = fs.realpathSync(nativeBase);
  if (!within(base, root)) throw new PeerError(409, '未核实原生工作区权限基准目录，不能执行远程任务');
  const rules = [
    ...['bash', 'external_directory', 'task', 'worktree_create', 'worktree_delete', 'execute', 'webfetch', 'websearch']
      .map(permission => ({ permission, pattern: '*', action: 'deny' })),
    ...['read', 'edit'].map(permission => ({ permission, pattern: '*', action: 'deny' })),
  ];
  const unrestricted = scope.length === 1 && scope[0] === '.';
  if (!unrestricted) rules.push(...['glob','grep','list'].map(permission => ({permission,pattern:'*',action:'deny'})));
  for (const item of scope) {
    if (typeof item !== 'string' || !item.trim() || item.length > 320 || item.startsWith('/')
        || item.includes('\\') || item.split('/').includes('..') || /[?*[\]]/.test(item))
      throw new PeerError(400, '远端任务范围包含无效路径或通配符');
    const full = path.resolve(root, item), relative = path.relative(root, full);
    if (!within(root, full))
      throw new PeerError(400, '远端任务范围超出授权工作区');
    let walk = root;
    for (const part of relative.split(path.sep).filter(Boolean)) {
      walk = path.join(walk,part);
      try { if (fs.lstatSync(walk).isSymbolicLink()) throw new PeerError(403, '远端范围不能包含符号链接'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const isDir = item === '.' || item.endsWith('/') || (()=>{
      try { return fs.statSync(full).isDirectory(); } catch { return false; }
    })();
    const relativeFromNative = path.relative(base, full).split(path.sep).join('/');
    const patterns = [full];
    if (relativeFromNative) patterns.push(relativeFromNative);
    if (isDir) {
      patterns.push(full + '/*');
      if (relativeFromNative) patterns.push(relativeFromNative + '/*');
    }
    for (const permission of ['read', ...(access === 'write' ? ['edit'] : [])])
      for (const pattern of [...new Set(patterns)])
        rules.push({permission,pattern,action:permission === 'edit' ? 'ask' : 'allow'});
  }
  return rules;
}

import { dispatchObservationInterval, dispatchQueueChanged, reconcileDispatchCapacity, registerDispatchActivity } from '../../core/driver.mjs';
import { coordinateDispatchSeat } from '../../core/driver.mjs';
import { computerId } from '../../../lib/auth.mjs';
import { createMessageID, openCodeBinding, openCodeDriver, readOpenCodeNativeTurn } from './index.mjs';
import { PeerError } from '../../peer/access.mjs';
import { peerWorkspaceGrants } from '../../peer/workspace.mjs';

import { readPeerNativeJournal as journal, persistPeerNativeJournal as persist, hasRustPeerJournal } from '../../core/peer.mjs';
const holdsDispatch = row => ['opening', 'open', 'stopped'].includes(row?.phase) && !row.terminal;
const occupiesDispatch = row => holdsDispatch(row) && !row.occupancyRelease;
const peerApp = 'opencode';
registerDispatchActivity('native-peer', app => app === peerApp ? Object.values(journal()).filter(holdsDispatch)
  .map(row => ({ id: row.id, taskId: row.id, pool: 'fusion', app: peerApp, threadId: row.threadId, owner: row.grant,
    project: row.root, status: row.occupancyRelease ? 'unknown' : row.phase, reason: row.occupancyRelease?.reason || row.submission,
    boundAt: row.submittedAt || row.createdAt, nativeObservedAt: row.nativeObservedAt,
    nativeMessageId: row.messageId, occupies: occupiesDispatch(row) })) : [],
  reconcilePeerJobs);
const locks = new Map();
function sequential(key, fn) {
  const previous = locks.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(fn);
  locks.set(key, next);
  next.finally(() => { if (locks.get(key) === next) locks.delete(key); }).catch(() => {});
  return next;
}
function jobKey(grant, id) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{24,80}$/.test(id)) throw new PeerError(400, '远程任务 ID 无效');
  return grant.id + ':' + id;
}
const nativeOptions = () => ({ signal: AbortSignal.timeout(10000), lenientJson: true });
const bindingOf = row => openCodeBinding(row.threadId, row.root);
async function nativeResult(operation) {
  try { return await operation; }
  catch (error) {
    if (error.status) throw new PeerError(502, '目标 OpenCode 原生操作未获确认：HTTP ' + error.status);
    throw new PeerError(503, '目标 OpenCode 原生服务不可用');
  }
}
function rowFor(grant, id) {
  const key = jobKey(grant, id), row = journal()[key];
  if (!row || row.grant !== grant.id || row.root !== grant.root)
    throw new PeerError(404, '远程 Agent 任务不存在或工作区已变化');
  return { key, row };
}
async function save(key, row) {
  const rows = journal();
  const released = occupiesDispatch(rows[key]) && !occupiesDispatch(row);
  rows[key] = { ...row, updatedAt: Date.now() };
  await persist(rows);
  if (released) dispatchQueueChanged(peerApp);
  return row;
}
async function nativeJobState(row) {
  const turn = await nativeResult(readOpenCodeNativeTurn(openCodeDriver, bindingOf(row), row.messageId, nativeOptions()));
  if (!turn) throw new PeerError(502, '远程 Agent 状态格式无效');
  const { latest, replies, reply, activity, requests } = turn;
  const current = !row.messageId || turn.current;
  const busy = activity === 'active';
  const statusKnown = activity !== undefined;
  const pending = requests.some(items => items.length);
  const ownsRequest = entry => !row.previousJobId || current && replies.some(item => item.info?.id === entry.tool?.messageID);
  const waiting = [
    ...requests[0].filter(ownsRequest).map(item => ({ kind: 'permission', id: item.id,
      permission: item.permission, patterns: item.patterns,
      detail: JSON.stringify({ permission: item.permission, patterns: item.patterns }).slice(0, 1800) })),
    ...requests[1].filter(ownsRequest).map(item => ({ kind: 'question', id: item.id,
      questions: item.questions, detail: JSON.stringify(item.questions || []).slice(0, 1800) })),
  ][0];
  const idle = activity === 'idle' && !pending;
  const failed = current && idle && turn.exactFailure;
  const completed = current && idle && turn.exactCompletion;
  const text = (reply?.parts || []).filter(part => part.type === 'text').map(part => part.text).join('\n').slice(0, 32000);
  const tools = replies.flatMap(message => (message.parts || []).filter(part => part.type === 'tool')
    .map(part => ({ tool: part.tool, state: part.state?.status || 'unknown' }))).slice(-50);
  const state = waiting ? 'awaiting_user' : failed ? 'failed' : completed ? 'completed'
    : statusKnown ? 'running' : 'unknown';
  const status = { state, text, error: failed ? reply.info.error.data?.message || reply.info.error.name || 'native_turn_failed' : '',
    tools, threadId: row.threadId, jobId: row.id, submitted: row.submission === 'submitted',
    ...(waiting && { waiting }), ...(state === 'unknown' && { reason: 'native_status_unverified' }) };
  const nativePrompt = turn.user?.parts?.filter(part => part.type === 'text').map(part => part.text);
  const submissionConfirmed = current && nativePrompt?.length === 1
    && typeof nativePrompt[0] === 'string'
    && crypto.createHash('sha256').update(nativePrompt[0]).digest('hex') === row.promptHash;
  return { current, busy, latest, pending, status, statusKnown, submissionConfirmed };
}

const canCheckPeerTerminal = row => row?.phase === 'open' && row.submission === 'submitted' && !!row.messageId && !row.terminal;
const peerTerminal = (row, native) => canCheckPeerTerminal(row) && native.current && native.statusKnown && !native.busy && !native.pending
  && ['completed', 'failed'].includes(native.status.state) ? native.status : null;

function reconcilePeerJobs(hint) {
  if (hint?.app && hint.app !== peerApp) return;
  const scheduled = hint?.occupancy === true;
  const check = scheduled ? occupiesDispatch : row => occupiesDispatch(row) && canCheckPeerTerminal(row);
  const authorized = row => peerWorkspaceGrants().some(grant => grant.id === row.grant && grant.root === row.root);
  return Promise.allSettled(Object.entries(journal()).filter(([, row]) => check(row)
    && (!hint?.threadId || row.threadId === hint.threadId) && (!hint?.project || row.root === hint.project)).map(([key, row]) => {
    const owner = row.grant + ':' + (row.sessionOwnerJobId || row.id);
    if (scheduled && locks.has(owner)) return;
    return sequential(owner, async () => {
      const current = journal()[key];
      if (!check(current)) return;
      const now = Date.now(), oldest = current.nativeObservedAt || current.updatedAt || current.createdAt;
      const expired = now - oldest >= 2 * dispatchObservationInterval();
      const release = reason => save(key, { ...current, occupancyRelease: { reason, at: now } });
      if (!authorized(current)) {
        if (scheduled) await release('peer_grant_revoked');
        return;
      }
      if (!current.threadId || current.submission === 'none') {
        if (scheduled && expired) await release('peer_submission_holder_expired');
        return;
      }
      let session, native;
      try {
        session = await openCodeDriver.session.readSession(bindingOf(current), nativeOptions());
        if (session?.id === current.threadId && session.directory === current.root)
          native = await nativeJobState(current);
      } catch (error) {
        if (scheduled && (error.status === 404 || expired))
          await release(error.status === 404 ? 'native_session_missing' : 'native_occupancy_unverified');
        return;
      }
      if (!authorized(current)) {
        if (scheduled) await release('peer_grant_revoked');
        return;
      }
      if (!native) {
        if (scheduled) await release('native_session_binding_lost');
        return;
      }
      const terminal = peerTerminal(current, native);
      if (terminal) await save(key, { ...current, terminal, nativeObservedAt: now });
      else if (native.current && (native.busy || native.pending) && native.statusKnown)
        await save(key, { ...current, nativeObservedAt: now });
      else if (scheduled && (native.statusKnown && !native.busy && !native.pending || expired))
        await release(native.statusKnown && !native.busy && !native.pending ? 'native_idle_without_terminal_result' : 'native_occupancy_unverified');
    });
  }));
}

async function openWithSeat(grant, jobId, binding, publishHolder) {
  let pending;
  const admission = coordinateDispatchSeat({ app: peerApp, source: 'native-peer', id: jobKey(grant, jobId),
    device: grant.id, binding, pool: 'fusion' }, () => { pending = publishHolder(); });
  if (admission.admitted) { await pending; return; }
  const { app, limit, inUse, available } = admission.capacity;
  return { jobId, state: admission.reason === 'dispatch_capacity_full' ? admission.reason : 'dispatch_queue_pending',
    dispatchCapacity: { app, limit, inUse, available } };
}

export async function peerNativeAction(grant, action, args = {}) {
  if (action === 'agent-catalog') {
    const config = await nativeResult(openCodeDriver.runtime.readConfig(grant.root, nativeOptions()));
    return { computer: computerId(), app: 'opencode', ready: true, defaultModel: config?.model || '', root: grant.root, sessionReuse: true };
  }
  const id = args.jobId, key = jobKey(grant, id);
  const previousId = action === 'agent-open' ? args.previousJobId : undefined;
  const previousKey = previousId === undefined ? '' : jobKey(grant, previousId);
  if (action === 'agent-open' && !journal()[key]) await reconcileDispatchCapacity({ app: peerApp, pool: 'fusion' });
  const rows = journal(), lockOwner = rows[key] || rows[previousKey];
  return sequential(lockOwner ? jobKey(grant, lockOwner.sessionOwnerJobId || lockOwner.id) : key, async () => {
    if (action === 'agent-open') {
      const existed = journal()[key];
      if (existed) {
        if ((existed.previousJobId || '') !== (previousId || '')) throw new PeerError(409, '远程任务已绑定其他前序执行');
        return { jobId: id, state: existed.phase, threadId: existed.threadId || '' };
      }
      const intent = { grant: grant.id, root: grant.root, id, app: peerApp, phase: 'opening', submission: 'none',
        createdAt: Date.now(), threadId: '' };
      if (previousKey) {
        const { row: previous } = rowFor(grant, previousId);
        if (previous.replacedBy || !previous.threadId || !['open', 'stopped'].includes(previous.phase) || previous.submission !== 'submitted')
          throw new PeerError(409, '前序远程执行不可续接');
        const session = await nativeResult(openCodeDriver.session.readSession(bindingOf(previous), nativeOptions()));
        const native = await nativeJobState(previous);
        const terminal = previous.phase === 'stopped' ? { state: 'stopped', threadId: previous.threadId } : native.status;
        if (session?.id !== previous.threadId || session.directory !== grant.root || session.time?.archived
            || !native.current || !native.latest || !native.statusKnown || native.busy || native.pending || !['completed','failed','stopped'].includes(terminal.state))
          throw new PeerError(409, '前序原生会话未确认空闲并结束，不能续接');
        const latest = journal();
        if (latest[key] || latest[previousKey]?.replacedBy) throw new PeerError(409, '远程任务的会话归属已变化');
        if (!latest[previousKey].terminal) {
          latest[previousKey] = { ...latest[previousKey], terminal };
          await persist(latest);
          dispatchQueueChanged(peerApp);
        }
        const blocked = await openWithSeat(grant, id, { threadId: previous.threadId }, () => {
          latest[previousKey] = { ...latest[previousKey], replacedBy: id };
          latest[key] = { ...intent, phase: 'open', threadId: previous.threadId, previousJobId: previousId,
            sessionOwnerJobId: previous.sessionOwnerJobId || previous.id, previousMessageId: native.latest };
          return persist({ ...journal(), [previousKey]: latest[previousKey], [key]: latest[key] });
        });
        if (blocked) return blocked;
        return { jobId: id, state: 'open', threadId: previous.threadId };
      }
      const blocked = await openWithSeat(grant, id, undefined, () => save(key, intent));
      if (blocked) return blocked;
      // A failed or unconfirmed write leaves the original creation intent for readback.
      const { nativeResult: session } = await nativeResult(openCodeDriver.session.createSession(bindingOf(intent), {
        ...nativeOptions(), unprojected: true, body: { title: 'RA Fusion Remote · ' + id.slice(0, 8) },
      }));
      if (!session?.id || session.directory !== grant.root) throw new PeerError(502, '远程原生会话目录未确认');
      await save(key, { ...intent, phase: 'open', threadId: session.id });
      return { jobId: id, state: 'open', threadId: session.id };
    }
    const { row } = rowFor(grant, id);
    if (action === 'agent-submit') {
      if (row.phase === 'closed') return { jobId: id, state: 'closed' };
      if (row.occupancyRelease && row.submission === 'none') return { jobId: id, state: 'unknown' };
      if (row.replacedBy) throw new PeerError(409, '远程执行已由后续任务接管');
      if (row.submission !== 'none') {
        if (typeof args.text === 'string' && row.promptHash
            && row.promptHash !== crypto.createHash('sha256').update(args.text).digest('hex'))
          throw new PeerError(409, '远端任务 ID 已绑定不同输入，拒绝覆盖原任务');
        return { jobId: id, state: row.submission, threadId: row.threadId, messageId: row.messageId };
      }
      if (row.phase !== 'open') return { jobId: id, state: 'unknown' };
      const prompt = args.text, model = args.model || '';
      if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 16000)
        throw new PeerError(400, '远程 Agent 输入须为 1-16000 字节 UTF-8');
      if (typeof model !== 'string' || model.length > 180 || model && !/^[a-zA-Z0-9_./-]+$/.test(model))
        throw new PeerError(400, '远程模型名称无效');
      const nativeConfig = await nativeResult(openCodeDriver.runtime.readConfig(grant.root, nativeOptions()));
      if (model && nativeConfig.model !== model) throw new PeerError(403, '远端模型尚未通过目标原生配置确认');
      const access = args.access || 'read', scope = args.scope || ['.'];
      const nativeProject = await nativeResult(openCodeDriver.runtime.readProject(grant.root, nativeOptions()));
      const candidates = [nativeProject?.worktree, ...(nativeProject?.sandboxes || [])]
        .filter(v => typeof v === 'string' && path.isAbsolute(v))
        .map(v => { try { return fs.realpathSync(v); } catch { return null; } })
        .filter(v => v && within(v, grant.root))
        .sort((a,b)=>b.length-a.length);
      const nativeBase = candidates[0];
      if (!nativeBase) throw new PeerError(409,'原生项目根目录尚未确认，拒绝派工');
      const rules = scopedNativePermissions(grant, access, scope, nativeBase);
      if (row.previousJobId) {
        const { row: previous } = rowFor(grant, row.previousJobId);
        const native = await nativeJobState(previous);
        if (previous.replacedBy !== id || !native.statusKnown || native.busy || native.pending || native.latest !== row.previousMessageId)
          throw new PeerError(409, '远程原生会话在续接前已发生变化');
      }
      await nativeResult(openCodeDriver.settings.setPermissionRules(bindingOf(row), rules, nativeOptions()));
      const messageId = createMessageID();
      let selectedModel;
      if (model) {
        const parts = model.split('/');
        if (parts.length < 2) throw new PeerError(400, '远程模型需要 provider/model');
        selectedModel = { providerID: parts[0], modelID: parts.slice(1).join('/') };
      }
      const submission = { ...row, access, scope, nativeBase, messageId, promptHash: crypto.createHash('sha256').update(prompt).digest('hex') };
      await save(key, { ...submission, submission: 'submitting' });
      await nativeResult(openCodeDriver.submission.send(bindingOf(row), {
        mode: 'start', messageId, model: selectedModel, parts: [{ type: 'text', text: prompt }],
      }, nativeOptions()));
      await save(key, { ...submission, submission: 'submitted', submittedAt: Date.now() });
      return { jobId: id, state: 'submitted', threadId: row.threadId, messageId };
    }
    if (action === 'agent-answer') {
      const kind = args.kind, requestId = args.requestId;
      if (!['permission', 'question'].includes(kind) || typeof requestId !== 'string'
          || !/^[a-zA-Z0-9_-]{5,120}$/.test(requestId))
        throw new PeerError(400, '远端审批身份无效');
      const choice = kind === 'permission' ? args.reply : args.answers;
      if (kind === 'permission' && !['once', 'reject'].includes(choice))
        throw new PeerError(400, '只能单次允许或拒绝；不允许持久权限授权');
      if (kind === 'question' && (!Array.isArray(choice) || !choice.length
          || choice.some(row => !Array.isArray(row) || row.some(v => typeof v !== 'string' || v.length > 256))))
        throw new PeerError(400, '远端问题答案无效');
      const approved = row.approvals || {}, approvalId = kind + ':' + requestId;
      if (approved[approvalId]) return { jobId: id, state: approved[approvalId].state, requestId };
      if (row.replacedBy || row.phase !== 'open' || row.submission !== 'submitted') throw new PeerError(409, '审批不属于当前远程执行');
      if (row.previousJobId) {
        const { status } = await nativeJobState(row);
        if (status.waiting?.id !== requestId || status.waiting.kind !== kind) throw new PeerError(409, '审批不属于当前原生轮次');
      }
      const pending = await nativeResult(openCodeDriver.control.readRequests(grant.root, kind, nativeOptions()));
      const requested = pending.find(entry => entry.id === requestId
        && (entry.sessionID === row.threadId || entry.sessionId === row.threadId));
      if (!requested) throw new PeerError(409, '远程审批请求不属于当前会话或已过期');
      if (kind === 'permission' && choice === 'once') {
        if (!['read', 'edit'].includes(requested.permission)
            || requested.permission === 'edit' && row.access !== 'write')
          throw new PeerError(403, '远程任务不允许批准此类工具');
        if (!row.nativeBase || !Array.isArray(row.scope) || !Array.isArray(requested.patterns)
            || !requested.patterns.length)
          throw new PeerError(403, '远程权限范围缺少可验证的身份');
        const root = fs.realpathSync(grant.root);
        for (const pattern of requested.patterns) {
          if (typeof pattern !== 'string' || !pattern
              || pattern.includes('*') || pattern.includes('?')
              || pattern.includes('[') || pattern.includes(']')
              || pattern.includes('\\'))
            throw new PeerError(403, '原生审批请求含未经授权的模式');
          const target = path.resolve(row.nativeBase, pattern);
          if (!within(root, target)) throw new PeerError(403, '原生审批路径超出已配对工作区');
          const authorized = row.scope.some(value => {
            const selected = path.resolve(root, value);
            let directory = value === '.' || value.endsWith('/');
            try { directory ||= fs.statSync(selected).isDirectory(); } catch {}
            return directory ? within(selected, target) : selected === target;
          });
          if (!authorized) throw new PeerError(403, '原生审批路径超出本次任务范围');
          let component = root;
          for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
            component = path.join(component, part);
            try {
              if (fs.lstatSync(component).isSymbolicLink())
                throw new PeerError(403, '原生审批路径包含符号链接');
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
          }
        }
      }
      await save(key, { ...row, approvals: { ...approved, [approvalId]: { state: 'submitting', at: Date.now() } } });
      const respond = kind === 'permission' ? openCodeDriver.control.approve : openCodeDriver.control.answerQuestion;
      const { nativeResult: confirmed } = await nativeResult(respond(bindingOf(row), {
        id: requestId, ...(kind === 'permission' ? { decision: choice } : { answers: choice }),
      }, nativeOptions()));
      if (confirmed !== true) throw new PeerError(502, '远端原生审批未确认');
      await save(key, { ...row, approvals: { ...approved, [approvalId]: { state: 'answered', at: Date.now() } } });
      return { jobId: id, state: 'answered', requestId };
    }
    if (action === 'agent-status') {
      const identity = { computer: computerId(), root: grant.root,
        ...(row.submission === 'submitted' && { messageId: row.messageId, submitted: true }) };
      if (row.phase === 'stopped') {
        const status = { state: 'stopped', threadId: row.threadId };
        if (!row.terminal) {
          const native = await nativeJobState(row).catch(() => null);
          if (native?.statusKnown && !native.busy && !native.pending) await save(key, { ...row, terminal: status });
        }
        return { ...identity, ...status, jobId: id };
      }
      const unknown = { ...identity, jobId: id, state: 'unknown', phase: row.phase, submission: row.submission };
      if (row.phase !== 'open' || !row.messageId || !['submitting', 'submitted'].includes(row.submission))
        return unknown;
      if (row.terminal) return { ...identity, ...row.terminal, jobId: id };
      const native = await nativeJobState(row).catch(error => {
        if (!row.occupancyRelease) throw error;
        return null;
      });
      let observed = row;
      if (row.submission === 'submitting') {
        if (!native?.submissionConfirmed) return unknown;
        observed = { ...row, submission: 'submitted', submittedAt: Date.now() };
        await save(key, observed);
        Object.assign(identity, { messageId: row.messageId, submitted: true });
      }
      const terminal = native && peerTerminal(observed, native);
      if (terminal) await save(key, { ...observed, terminal: { ...terminal, submitted: true }, nativeObservedAt: Date.now() });
      if (!terminal && row.occupancyRelease)
        return { ...identity, jobId: id, state: 'unknown', reason: row.occupancyRelease.reason, threadId: row.threadId };
      return { ...identity, ...native.status, submitted: true, jobId: id };
    }
    if (action === 'agent-stop') {
      if (row.phase === 'stopped') return { jobId: id, state: 'stopped' };
      if (row.replacedBy) return { jobId: id, state: row.terminal?.state || 'unknown' };
      if (row.phase !== 'open' || !row.threadId) return { jobId: id, state: 'unknown' };
      if (hasRustPeerJournal()) {
        if (row.stopRequestedAt) {
          const native = await nativeJobState(row);
          if (!native.current || !native.statusKnown || native.busy || native.pending)
            return { jobId: id, threadId: row.threadId, state: 'unknown' };
          const terminal = peerTerminal(row, native);
          if (!terminal) return { jobId: id, threadId: row.threadId, state: 'unknown' };
          await save(key, { ...row, terminal, nativeObservedAt: Date.now() });
          return { jobId: id, ...native.status };
        }
        await save(key, { ...row, stopRequestedAt: Date.now() });
      }
      await nativeResult(openCodeDriver.control.cancel(bindingOf(row), {}, { ...nativeOptions(), response: false }));
      await save(key, { ...journal()[key], phase: 'stopped' });
      return { jobId: id, state: 'stopped' };
    }
    if (action === 'agent-close') {
      if (row.phase === 'closed') return { jobId: id, state: 'closed' };
      if (row.threadId && !row.replacedBy) {
        if (hasRustPeerJournal() && row.closeRequestedAt) {
          try {
            await openCodeDriver.session.readSession(bindingOf(row), nativeOptions());
            return { jobId: id, threadId: row.threadId, state: 'unknown' };
          } catch (error) {
            if (error.status !== 404) return { jobId: id, threadId: row.threadId, state: 'unknown' };
          }
        } else {
          if (hasRustPeerJournal()) {
            await save(key, { ...row, closeRequestedAt: Date.now() });
          }
          await nativeResult(openCodeDriver.session.manageSession(bindingOf(row),
            { action: 'delete' }, { ...nativeOptions(), unprojected: true }));
        }
      }
      await save(key, { ...journal()[key], phase: 'closed' });
      return { jobId: id, state: 'closed' };
    }
    throw new PeerError(400, '未知远程 Agent 操作');
  });
}
