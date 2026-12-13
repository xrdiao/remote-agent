import { handleNativeMail, nativeMailTools } from '../task/native-mail.mjs';
import { executionPrinciplesFor, raFeedbackGuidance } from '../../../../lib/agent-execution-principles.mjs';
import { timing } from '../../../task-timing.mjs';
import { updateCodexNativeSettings } from '../operations.mjs';
import fs from 'node:fs';
import { IS_WIN, localFilePath, samePath } from '../../../../lib/platform.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { CodexClient } from './client.mjs';
import { asyncQuestionAnswer, asyncQuestionIdentity, latestAsyncQuestion, mergeAgentQuestion, preserveAsyncQuestions,
  rpcQuestionActions, rpcQuestionAnswer, rpcQuestionFields } from './questions.mjs';
import { codexDirectoryRow, codexPages, listCodexDirectory, readCodexHistory } from './directory.mjs';
import { assertTaskApprovalOwner } from '../../../core/driver.mjs';
import { DATA_DIR } from '../../../../lib/auth.mjs';
import { observeSessionTitle, rememberSessionMessage, syncLibrarySessions } from '../../../../lib/session-library.mjs';
import { readScope, pollUntil } from '../../../read-scope.mjs';
import { withOperation } from '../../../core/pwa.mjs';
import { diagnosticEvent } from '../../../agent/task-diagnostics.mjs';
import { elicitationFields, elicitationForm } from '../../../../lib/shared-rules.mjs';
import { codexFileDiff } from '../../../../lib/codex-diff.mjs';
import { chatImageReaders } from '../../../chat-image-sources.mjs';
import { dispatchCapacity, dispatchQueueChanged, registerDispatchActivity } from '../../../core/driver.mjs';

export const CODEX_BACKEND = 'backend';
const turnRequests = Object.freeze({ start: 'turn/start', steer: 'turn/steer', queue: 'thread/queue/add' });
export const codexAccountKey = value => value ? JSON.stringify([value.account?.type || '', value.userId || '',
  value.workspaceRouting?.chatgptAccountId || '']) : '';
const phoneRestrictions = {
  sandbox: 'read-only', approvalPolicy: 'never',
  config: { features: { shell_tool: false, unified_exec: false, plugins: false },
    shell_environment_policy: { inherit: 'none' } },
};
const phoneToolFailure = error => ({
  success: false, contentItems: [{ type: 'inputText', text: error.message }],
});
const textInput = input => input.filter(part => part.type === 'text').map(part => part.text).join('\n');
const busyTurn = thread => thread?.turns.findLast(turn => turn.status === 'inProgress');
function mergeTurnItems(first, second) {
  const items = new Map(first.map(item => [item.id, item]));
  for (const item of second) items.set(item.id, mergeAgentQuestion(items.get(item.id), item));
  return [...items.values()];
}
const capacityFailure = turn => turn?.status === 'failed' && !turn.nativeRetrying
  && ['serverOverloaded', 'policyCapacityUnavailable'].includes(turn.error?.codexErrorInfo);
const requestKey = row => (row.method === 'item/tool/requestUserInput' ? 'async:' : 'approval:')
  + JSON.stringify([row.params.threadId, row.params.turnId, row.id]);
const threadSettings = ({ thread, sandbox, reasoningEffort, ...settings }) => ({ ...settings, sandboxPolicy: sandbox, effort: reasoningEffort });
const autoReviewer = value => value === 'auto_review' || value === 'guardian_subagent';
const reasoningText = item => (item.summary?.length ? item.summary : item.content || []).join('\n');
const { generatedImageSources, markdownImageSources, nativeImageSources, mergeImageSources } = chatImageReaders();
const imageTool = /(?:^|[^a-z])(?:image[_-]?gen(?:eration)?|generat(?:e|ed)[_-]?image|view[_-]?image)(?:$|[^a-z])/i;
function toolOutputText(result, images) {
  const inline = images.filter(source => source.startsWith('data:image/'));
  if (!inline.length) return JSON.stringify(result);
  const bytes = new Set(inline.flatMap(source => [source, source.slice(source.indexOf(',') + 1)]));
  return JSON.stringify(result, (_key, value) => bytes.has(value) ? '[图片]' : value);
}
const fileChangeStats = new WeakMap();
function changeSummary(turns) {
  const paths = new Set();
  let add = 0, del = 0, known = true;
  for (const turn of turns) {
    for (const item of turn.items) {
      if (item.type !== 'fileChange' || !item.changes?.length) continue;
      for (const change of item.changes) if (change.path) paths.add(change.path);
      let stats = fileChangeStats.get(item);
      if (!stats) {
        const diff = codexFileDiff(item.changes);
        stats = { add: diff.add, del: diff.del };
        if (item.status === 'completed') fileChangeStats.set(item, stats);
      }
      if (stats.add == null || stats.del == null) known = false;
      else { add += stats.add; del += stats.del; }
    }
  }
  return { count: paths.size, add: known ? add : null, del: known ? del : null };
}
export const isCompletedFileChange = item => item.type === 'fileChange' && item.status === 'completed' && item.changes.length > 0;
export const codexChildThreadIds = item => {
  if (item?.type === 'collabAgentToolCall') return item.receiverThreadIds || [];
  if (item?.type === 'subAgentActivity' && item.agentThreadId) return [item.agentThreadId];
  return [];
};

// A V2 activity reports an observed execution, not the lifetime of the child.
// In particular, interaction and the parent turn ending do not settle it.
export function codexTurnNativeAgents(thread, turn) {
  const children = new Map();
  for (const item of turn.items) {
    if (item.type === 'subAgentActivity') {
      const [id] = codexChildThreadIds(item);
      if (!id || id === thread.id || item.kind === 'interacted') continue;
      children.set(id, { thread_id: id, path: item.agentPath, item_id: item.id, activity: item.kind,
        status: ['completed', 'interrupted'].includes(item.kind) ? item.kind : 'unknown' });
    } else if (item.type === 'collabAgentToolCall' && item.senderThreadId === thread.id) {
      for (const id of codexChildThreadIds(item)) {
        const previous = children.get(id), reported = item.agentsStates?.[id]?.status;
        if (!id || id === thread.id || previous?.activity || (!previous && item.tool !== 'spawnAgent' && !reported)) continue;
        if (!previous || reported) children.set(id, { thread_id: id, item_id: item.id, status: reported || 'unknown' });
      }
    }
  }
  return [...children.values()];
}

const chatTypes = new Set(['userMessage', 'todo-list', 'imageGeneration', 'imageView', 'contextCompaction',
  'commandExecution', 'fileChange', 'collabAgentToolCall', 'subAgentActivity', 'mcpToolCall', 'dynamicToolCall']);

function readCatalog(file) {
  if (!file || !fs.existsSync(file)) return [];
  const json = fs.readFileSync(file, 'utf8');
  try {
    const rows = JSON.parse(json);
    if (!Array.isArray(rows) || rows.some(row => !row?.id || typeof row.cwd !== 'string'))
      throw new SyntaxError('会话目录格式无效');
    return rows;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const backup = file + '.invalid-' + randomUUID();
    fs.renameSync(file, backup);
    console.error(`[codex] 会话目录已损坏，原文件已保留在 ${backup}：${error.message}`);
    return [];
  }
}

export class CodexState extends EventEmitter {
  constructor({ client = new CodexClient(), file = path.join(DATA_DIR, 'codex-backend.json') } = {}) {
    super();
    this.client = client;
    this.file = file;
    this.metadata = new Map(readCatalog(file).map(row => [row.id, { ...row, cwd: localFilePath(row.cwd) }]));
    this.records = new Map();
    this.archivedThreads = new Set();
    this.managedThreads = new Set();
    this.observedTurns = new Map();
    this.directoryRevision = 0;
    this.statistics = new Map([...this.metadata].map(([id, row]) => [id, row.statistics || {}]));
    this.threads = new Map();
    this.childChats = new Map();
    this.requests = new Map();
    this.answeredRequests = new WeakSet();
    this.phoneTools = new Map();
    this.nativeMailChannels = new Map();
    this.fusionProfiles = new Map();
    this.phoneCalls = new Map();
    this.queues = new Map();
    this.submissions = new Map();
    this.drafts = new Map();
    this.draftTimes = new Map();
    this.nativeDrafts = new Map();
    this.manualCompactions = new Set();
    this.loading = new Map();
    this.commands = new Map();
    this.writers = new Set();
    this.childParents = new Map();
    this.releasing = new Map();
    this.using = new Map();
    this.reading = new Map();
    this.queueReads = new Map();
    this.queueRevisions = new Map();
    this.queueContinuations = new Map();
    this.goals = new Map();
    this.retrySettings = new Map();
    this.retryAttempts = new Map();
    this.retrying = new Map();
    this.accountRevision = 0;
    client.on('notification', packet => this.notification(packet));
    client.on('request', packet => this.request(packet));
    client.on('disconnected', error => {
      this.accountCache = null;
      this.writers.clear();
      this.managedThreads.clear();
      this.observedTurns.clear();
      this.records.clear();
      this.archivedThreads.clear();
      this.directoryAt = 0;
      this.submissions.clear();
      for (const id of this.phoneTools.keys()) this.losePhoneTools(id, error);
      this.childParents.clear();
      for (const release of this.releasing.values()) release.reject(error);
      this.releasing.clear();
      for (const thread of this.threads.values()) thread.disconnected = error.message;
      for (const binding of this.fusionProfiles.values()) binding.starting = false;
      dispatchQueueChanged('codex');
      this.requests.clear();
      this.goals.clear();
      this.queues.clear();
      this.queueContinuations.clear();
      this.childChats.clear();
      this.manualCompactions.clear();
      this.retryAttempts.clear();
      for (const id of this.statistics.keys()) if (!this.metadata.has(id)) this.statistics.delete(id);
      this.changed('', error);
    });
  }

  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = this.file + '.pending-' + randomUUID();
    try {
      fs.writeFileSync(temporary, JSON.stringify([...this.metadata.values()]), { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } finally { fs.rmSync(temporary, { force: true }); }
  }
  owns(id) { return this.records.has(id); }
  phoneControl(id) { return this.metadata.get(id)?.phoneControl; }
  assertPhoneToolAccess(id, deviceId) {
    if (!this.phoneTools.has(id)) return;
    const participants = this.phoneControl(id)?.devices;
    if (!Array.isArray(participants) || !participants.includes(deviceId))
      throw new Error('当前设备未获准使用此会话的手机控制工具');
  }
  canWrite(id) {
    return this.client.ready && !this.archivedThreads.has(id)
      && (this.hasWriter(id) || this.managedThreads.has(id));
  }
  canResume(id, project) {
    if (!this.client.ready || this.archivedThreads.has(id)) return false;
    const row = this.records.get(id);
    return !!project && !!row && samePath(row.cwd, project) && ['idle', 'notLoaded'].includes(row.status?.type);
  }
  hasObservedTurn(id, turnId) {
    return this.client.ready && this.observedTurns.get(id)?.has(turnId) === true;
  }
  observeOwnedTurn(id, turnId) {
    if (!turnId || !this.hasWriter(id)) return;
    if (!this.observedTurns.has(id)) this.observedTurns.set(id, new Set());
    this.observedTurns.get(id).add(turnId);
  }
  async readNativeMetadata(id, options) {
    await this.client.connect();
    const generation = this.client.generation;
    const { thread } = await this.client.request('thread/read', { threadId: id, includeTurns: false }, options);
    if (!this.client.ready || this.client.generation !== generation || thread?.id !== id)
      throw new Error('Codex 原生目录绑定已变化');
    return thread;
  }
  directoryRecord(row) {
    const annotation = this.metadata.get(row.id);
    return { ...row, phoneControl: annotation?.phoneControl, untitled: annotation?.untitled };
  }
  async refreshDirectory() {
    if (this.client.ready && Date.now() - (this.directoryAt || 0) < 5000) return;
    if (this.directoryRefresh) return this.directoryRefresh;
    this.directoryRefresh = (async () => {
      await this.client.connect();
      const generation = this.client.generation, revision = this.directoryRevision, signal = AbortSignal.timeout(8000);
      const [active, archived] = await Promise.all([
        listCodexDirectory(this.client, { signal }),
        listCodexDirectory(this.client, { archived: true, signal }),
      ]);
      if (!this.client.ready || this.client.generation !== generation || this.directoryRevision !== revision)
        throw new Error('Codex 原生目录连接已变化');
      const next = new Map(active.map(row => [row.id, this.directoryRecord(row)]));
      const excluded = new Set(archived.map(row => row.id));
      for (const id of excluded) next.delete(id);
      // Empty native threads may support exact reads before they appear in a list.
      for (const id of this.managedThreads) {
        const row = this.records.get(id);
        if (row && !next.has(id) && !excluded.has(id)) next.set(id, row);
      }
      this.records = next;
      this.archivedThreads = excluded;
      this.directoryAt = Date.now();
    })().finally(() => { this.directoryRefresh = null; });
    return this.directoryRefresh;
  }
  async discoverThread(id) {
    const revision = this.directoryRevision;
    const thread = await this.readNativeMetadata(id, { timeout: timing('codex_native_directory_rpc') });
    if (this.directoryRevision !== revision) throw new Error('Codex 原生目录范围已变化');
    return this.recordNativeThread(thread);
  }
  recordNativeThread(thread) {
    const archived = /[\\/]archived_sessions[\\/]/.test(thread.path || '') || this.archivedThreads.has(thread.id);
    const row = codexDirectoryRow(thread, archived);
    if (!row || archived) {
      this.records.delete(thread.id);
      if (archived) this.archivedThreads.add(thread.id);
      return null;
    }
    const record = this.directoryRecord(row);
    this.records.set(row.id, record);
    return record;
  }

  detachPhoneTools(id, error = new Error('手机控制已结束，请在设备控制中重新连接手机。')) {
    if (!this.phoneTools.delete(id)) return;
    this.abortPhoneCalls(id, error);
    if (this.client.ready) this.releaseIdle(id).catch(error => this.changed(id, error));
  }

  losePhoneTools(id, error) {
    const tools = this.phoneTools.get(id);
    if (!tools) return;
    this.detachPhoneTools(id, error);
    tools.onLost?.();
  }

  abortPhoneCalls(threadId, error, turnId) {
    for (const call of this.phoneCalls.values())
      if (call.threadId === threadId && (turnId === undefined || call.turnId === turnId)) call.abort(error);
  }
  settleTurnRequests(threadId, completed) {
    for (const call of this.phoneCalls.values())
      if (call.threadId === threadId && completed.has(call.turnId)) call.abort(new Error('手机操作轮次已结束'));
    const seen = this.phoneTools.get(threadId)?.turns;
    if (seen) for (const turnId of seen.keys()) if (completed.has(turnId)) seen.delete(turnId);
    for (const [id, request] of this.requests)
      if (request.params.threadId === threadId && completed.has(request.params.turnId)) this.requests.delete(id);
  }
  hasWriter(id) { return this.writers.has(id); }
  async account() {
    await this.client.connect();
    const generation = this.client.generation, revision = this.accountRevision;
    if (this.accountRead?.generation === generation && this.accountRead.revision === revision)
      return this.accountRead.result;
    const read = { generation, revision };
    const started = Date.now();
    read.result = this.client.request('account/read', { refreshToken: false }).then(value => {
      if (!this.client.ready || this.client.generation !== generation || this.accountRevision !== revision)
        throw new Error('Codex 后台账号连接已变化');
      this.accountTimeoutGeneration = undefined;
      this.accountCache = { generation, value };
      return value;
    }, error => {
      if (error.code === 'CODEX_RPC_TIMEOUT' && this.client.generation === generation
          && this.accountTimeoutGeneration !== generation) {
        this.accountTimeoutGeneration = generation;
        console.warn('[Codex app-server] account/read timeout', {
          generation, revision, elapsedMs: Date.now() - started, ready: this.client.ready,
          pending: this.client.pending.size,
        });
      }
      throw error;
    }).finally(() => { if (this.accountRead === read) this.accountRead = null; });
    this.accountRead = read;
    return read.result;
  }
  cachedAccount() {
    if (this.client.ready && this.accountCache?.generation === this.client.generation) return this.accountCache.value;
  }
  async runCommand(id, action) {
    const previous = this.commands.get(id) || Promise.resolve();
    const command = previous.then(action, action);
    this.commands.set(id, command);
    try { return await command; }
    finally { if (this.commands.get(id) === command) this.commands.delete(id); }
  }

  async withWriter(id, action, options) {
    const release = this.#retainWriter(id);
    try {
      const thread = await this.load(id, options);
      if (options?.resumeProject && !samePath(localFilePath(thread.cwd), options.resumeProject))
        throw Object.assign(new Error('Codex 原生会话项目已变化，请重新选择项目'), {
          code: 'codex_runtime_owner_unverified', outcomeUnknown: false,
        });
      return await action(thread);
    }
    finally { release(); }
  }

  #retainWriter(id) {
    this.using.set(id, (this.using.get(id) || 0) + 1);
    return () => {
      const remaining = this.using.get(id) - 1;
      if (remaining) this.using.set(id, remaining); else this.using.delete(id);
      if (this.client.ready) this.releaseIdle(id).catch(error => this.changed(id, error));
    };
  }
  canRelease(id) {
    const parent = this.childParents.get(id);
    const thread = this.threads.get(id);
    return this.writers.has(id) && !this.using.has(id) && !busyTurn(thread) && thread?.status?.type !== 'active'
      && !this.phoneTools.has(id)
      && this.goals.get(id)?.status !== 'active'
      && !this.queueReads.has(id) && !this.queues.get(id)?.length
      && !this.manualCompactions.has(id) && !this.retrying.has(id) && ![...this.requests.values()].some(row => row.params.threadId === id)
      && !(parent && this.hasWriter(parent) && busyTurn(this.threads.get(parent)));
  }
  async releaseIdle(id) {
    if (this.releasing.has(id)) return this.releasing.get(id).promise;
    if (!this.canRelease(id)) return;
    const children = [...this.childParents].filter(([, parent]) => parent === id).map(([child]) => child);
    if (children.length) {
      await Promise.all(children.map(child => this.releaseIdle(child)));
      if (children.some(child => this.hasWriter(child))) return;
      if (this.releasing.has(id)) return this.releasing.get(id).promise;
      if (!this.canRelease(id)) return;
    }
    return this.releaseWriter(id);
  }

  async releaseWriter(id) {
    if (this.releasing.has(id)) return this.releasing.get(id).promise;
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    const release = { promise, resolve, reject };
    this.releasing.set(id, release);
    const timer = setTimeout(() => reject(new Error('Codex 尚未确认释放会话写入权')), timing('codex_writer'));
    this.client.request('thread/unsubscribe', { threadId: id }).then(async ({ status }) => {
      if (this.releasing.get(id) !== release || status === 'unsubscribed') return;
      if (status === 'notSubscribed') {
        const data = await codexPages(this.client, 'thread/loaded/list', {});
        if (this.releasing.get(id) !== release) return;
        if (data.includes(id)) throw new Error('Codex 会话已取消订阅，但后台仍在加载该会话');
      } else if (status !== 'notLoaded') throw new Error('Codex 返回了未知的会话释放状态');
      this.threadClosed(id);
    }).catch(reject);
    try { await promise; }
    finally {
      clearTimeout(timer);
      if (this.releasing.get(id) === release) this.releasing.delete(id);
    }
  }
  async acquireWriter(method, params, prepare, phoneGeneration, onLateThread) {
    const generation = this.client.generation;
    const current = () => this.client.ready && this.client.generation === generation
      && (phoneGeneration === undefined || phoneGeneration === generation);
    const expected = id => id && (method !== 'thread/resume' || id === params.threadId);
    const result = await this.client.request(method, params, {
      onLateResult: ({ thread }) => {
        const id = thread?.id;
        if (current() && expected(id) && onLateThread) Promise.resolve().then(() => onLateThread(thread))
          .catch(error => this.changed(id, error));
        if (current() && expected(id) && !this.writers.has(id) && !this.loading.has(id)) {
          this.writers.add(id);
          this.releaseWriter(id).catch(error => this.changed(id, error));
        }
      },
    }).catch(error => {
      if (method !== 'thread/resume' || error.code !== -32600
          || error.message !== `thread ${params.threadId} already has an active writer`) throw error;
      const code = 'codex_backend_native_owner';
      diagnosticEvent('selection', { reason: code, thread_id: params.threadId });
      throw Object.assign(new Error('Codex 原生会话由另一连接持有，请从当前持有会话的窗口继续。', { cause: error }),
        { code, outcomeUnknown: false });
    });
    const thread = { ...preserveAsyncQuestions(this.threads.get(result.thread?.id), result.thread),
      settings: threadSettings(result), generation: this.client.generation };
    if (!expected(thread.id)) throw new Error('Codex 返回的会话 ID 与所选会话不一致');
    try {
      await prepare(thread);
      if (!current()) throw new Error('Codex 手机会话连接已断开');
      this.writers.add(thread.id);
      this.threads.set(thread.id, thread);
      return thread;
    } catch (error) {
      if (current()) {
        this.writers.add(thread.id);
        await this.releaseWriter(thread.id).catch(releaseError => this.changed(thread.id, releaseError));
      }
      throw error;
    }
  }
  threadClosed(id) {
    const fusion = this.fusionProfiles.get(id);
    if (fusion) {
      const thread = this.threads.get(id);
      Object.assign(fusion, { starting: false, active: false, revision: thread?.revision, observedAt: Date.now() });
      dispatchQueueChanged('codex');
    }
    this.queueContinuations.delete(id);
    this.submissions.delete(id);
    this.childChats.delete(id);
    this.writers.delete(id);
    this.losePhoneTools(id, new Error('Codex 手机会话已关闭'));
    const release = this.releasing.get(id);
    this.releasing.delete(id);
    release?.resolve();
    const parent = this.childParents.get(id);
    this.childParents.delete(id);
    if (parent) {
      this.threads.delete(id);
      this.statistics.delete(id);
      this.queues.delete(id);
      this.releaseIdle(parent).catch(error => this.changed(parent, error));
    }
  }
  async trackChild(parent, id) {
    if (this.childParents.has(id)) return;
    this.childParents.set(id, parent);
    this.threads.set(id, { id, cwd: this.threads.get(parent).cwd, turns: [], settings: {} });
    this.writers.add(id);
    return this.withWriter(id, async () => {
      const thread = await this.refresh(id);
      if (thread.parentThreadId !== parent) throw new Error('原生子会话的父会话与创建回执不一致');
    });
  }
  draft(id, text, at = Date.now()) {
    if (text !== undefined) {
      const changed = text !== this.drafts.get(id);
      this.drafts.set(id, text);
      this.draftTimes.set(id, at);
      if (changed) readScope.run(null, () => withOperation(null, () => this.emit('draftChanged', id)));
    }
    return this.drafts.get(id) || '';
  }
  changed(id, error) { readScope.run(null, () => withOperation(null, () => this.emit('changed', id, error))); }
  subscribe(id, fn) {
    const listener = (thread, error) => { if (!thread || !id || thread === id) fn(error); };
    this.on('changed', listener);
    return () => this.off('changed', listener);
  }
  setRetry(owner, id, settings) {
    if (settings.enabled) this.retrySettings.set(owner, { ...settings, id });
    else this.clearRetry(owner);
    this.retryCapacity(id);
  }
  clearRetry(owner) { this.retrySettings.delete(owner); }
  retryCapacity(id) {
    const turn = this.threads.get(id)?.turns.at(-1);
    if (!capacityFailure(turn) || this.retrying.has(id)) return;
    const settings = [...this.retrySettings].filter(([, row]) => row.id === id);
    const limit = Math.max(0, ...settings.map(([, row]) => row.count));
    if ((this.retryAttempts.get(id) || 0) >= limit) return;
    this.retry(id, turn.id, true).then(started => {
      if (started) for (const [owner, row] of settings) if (this.retrySettings.get(owner) === row)
        row.notify({ count: this.retryAttempts.get(id), limit });
    }).catch(error => {
      for (const [owner, row] of settings) if (this.retrySettings.get(owner) === row)
        row.notify({ count: this.retryAttempts.get(id), limit, error: error.message });
    });
  }
  #submitTurnRequest(method, params, options) {
    return this.client.request(method, params, options);
  }

  updateThreadSettings(threadId, settings, options) {
    return updateCodexNativeSettings({ client: this.client, id: threadId, settings, options });
  }

  #interruptNativeTurn(threadId, turnId) {
    return this.client.request('turn/interrupt', { threadId, turnId });
  }

  retry(id, turnId, automatic = false) {
    if (this.retrying.has(id)) return this.retrying.get(id);
    let started = false;
    const pending = (async () => {
      const thread = await this.load(id), turn = thread.turns.at(-1);
      if (turn?.id !== turnId || !capacityFailure(turn) || busyTurn(thread)) throw new Error('此轮已不再等待容量重试');
      if (automatic) {
        const limit = Math.max(0, ...[...this.retrySettings.values()].filter(row => row.id === id).map(row => row.count));
        if ((this.retryAttempts.get(id) || 0) >= limit) return false;
        this.retryAttempts.set(id, (this.retryAttempts.get(id) || 0) + 1);
      } else this.retryAttempts.set(id, 0);
      const result = await this.#submitTurnRequest(turnRequests.start, { threadId: id, input: [],
        turnTrigger: automatic ? 'capacity_retry_automatic' : 'capacity_retry_manual' });
      if (!thread.turns.some(row => row.id === result.turn.id)) thread.turns.push(result.turn);
      started = true;
      delete thread.error;
      this.changed(id);
      return true;
    })().finally(() => {
      this.retrying.delete(id);
      if (started) this.retryCapacity(id);
      this.releaseIdle(id).catch(error => this.changed(id, error));
    });
    this.retrying.set(id, pending);
    return pending;
  }
  statisticsFor(id) {
    if (!this.statistics.has(id)) this.statistics.set(id, {});
    return this.statistics.get(id);
  }
  observeUserMessage(thread, turn) {
    if (turn?.startedAt > 0 && turn.items?.some(item => item.type === 'userMessage') && !this.childParents.has(thread.id))
      rememberSessionMessage('codex', thread.id, turn.startedAt * 1000);
  }

  remember(thread) {
    if (this.childParents.has(thread.id)) return;
    thread.cwd = localFilePath(thread.cwd);
    // Native directory entries can be observed without resuming the thread.
    if (!this.owns(thread.id) && !this.canWrite(thread.id)) return;
    this.observeUserMessage(thread, thread.turns?.findLast(turn => turn.startedAt > 0 && turn.items?.some(item => item.type === 'userMessage')));
    const previous = this.metadata.get(thread.id);
    const phoneControl = thread.phoneControl || previous?.phoneControl;
    const annotation = { id: thread.id, cwd: thread.cwd, title: thread.name || thread.preview || previous?.title || '新会话',
      updatedAt: thread.updatedAt, createdAt: thread.createdAt, settings: thread.settings, statistics: this.statisticsFor(thread.id),
      ...(phoneControl ? { phoneControl } : {}), ...(previous?.untitled ? { untitled: true } : {}),
      ...(previous?.asyncQuestions && { asyncQuestions: previous.asyncQuestions }) };
    this.metadata.set(thread.id, annotation);
    const record = codexDirectoryRow(thread, false);
    if (record && (this.managedThreads.has(thread.id) || this.owns(thread.id)))
      this.records.set(thread.id, this.directoryRecord(record));
    this.save();
    if (previous?.title !== annotation.title)
      readScope.run(null, () => withOperation(null, () => this.emit('catalogChanged', thread.id)));
  }

  async create(cwd, { title = '新会话', model, effort, phone, beforeCreate, onCreated, onLateCreated, nativeMail } = {}) {
    cwd = localFilePath(cwd);
    const matchesProject = thread => samePath(path.resolve(localFilePath(thread.cwd)), path.resolve(cwd));
    await this.client.connect();
    phone?.signal.throwIfAborted();
    await beforeCreate?.();
    const instructions = phone ? undefined : [executionPrinciplesFor('codex'), raFeedbackGuidance].filter(Boolean).join('\n\n');
    const thread = await this.acquireWriter('thread/start', { cwd, ...(model ? { model } : {}),
      ...(phone ? { ...phone.start, ...phoneRestrictions, environments: [] } : { developerInstructions: instructions, ...(nativeMail && { dynamicTools: nativeMailTools }) }) }, async thread => {
      phone?.signal.throwIfAborted();
      if (!matchesProject(thread)) throw new Error('Codex 返回的会话项目与所选目录不一致');
      if (nativeMail) this.nativeMailChannels.set(thread.id, nativeMail);
      onCreated?.(thread);
      // Native naming commits an empty thread before it can be restored after process exit.
      await this.client.request('thread/name/set', { threadId: thread.id, name: title });
      thread.name = title;
      if (effort) {
        await this.updateThreadSettings(thread.id, { effort });
        thread.settings.effort = effort;
      }
    }, phone ? this.client.generation : undefined, onLateCreated && (thread => {
      if (matchesProject(thread)) return onLateCreated(thread);
    }));
    try {
      if (phone) {
        phone.signal.throwIfAborted();
        if (!this.client.ready || thread.generation !== this.client.generation) throw new Error('Codex 手机会话连接已断开');
        thread.phoneControl = phone.scope;
        this.phoneTools.set(thread.id, { call: phone.call, onLost: phone.onLost, generation: thread.generation, turns: new Map() });
      }
      this.managedThreads.add(thread.id);
      if (title === '新会话') this.metadata.set(thread.id, { untitled: true });
      this.remember(thread);
      this.changed(thread.id);
      return thread;
    } catch (error) {
      if (phone) this.detachPhoneTools(thread.id, error);
      throw error;
    } finally { await this.releaseIdle(thread.id); }
  }

  bindFusionProfile(id, profile, owner, pool = 'fusion') {
    if (this.phoneControl(id) || this.fusionProfiles.has(id))
      throw new Error('Codex 后台会话已有原生工具控制者');
    const binding = { profile, owner, pool, starting: false };
    this.fusionProfiles.set(id, binding);
    return () => {
      if (this.fusionProfiles.get(id) !== binding) return;
      this.fusionProfiles.delete(id);
      dispatchQueueChanged('codex');
    };
  }

  load(id, { deferGoalContinuation = false, resumeProject, recoverWriter } = {}) {
    if (this.loading.has(id)) return this.loading.get(id);
    if (this.writers.has(id) && !this.releasing.has(id)) return Promise.resolve(this.threads.get(id));
    if (!this.loading.has(id)) this.loading.set(id, (async () => {
      await this.client.connect();
      await this.releasing.get(id)?.promise;
      let thread = this.threads.get(id);
      if (!this.writers.has(id)) {
        const denied = () => Object.assign(new Error('Codex 原生会话写入所有者未确认'), {
          code: 'codex_runtime_owner_unverified', outcomeUnknown: false,
        });
        const internal = this.canWrite(id);
        if (!recoverWriter) {
          // v538 continuation: resume the exact thread and let the App Server
          // refuse a concurrent writer. Only the thread ID and project are checked here.
          const project = resumeProject || this.metadata.get(id)?.cwd || this.records.get(id)?.cwd;
          try {
            thread = await this.acquireWriter('thread/resume', { ...this.fusionProfiles.get(id)?.profile, threadId: id,
              ...(deferGoalContinuation || !internal ? { deferGoalContinuation: true } : {}),
              ...(this.phoneControl(id) ? phoneRestrictions : {}) }, thread => {
              if (thread.id !== id) throw new Error('Codex 返回的会话 ID 与所选会话不一致');
              if (project && !samePath(path.resolve(localFilePath(thread.cwd)), path.resolve(localFilePath(project))))
                throw new Error('Codex 原生会话项目已变化，请重新选择项目');
            });
          } catch (error) {
            // A refused resume never reached turn/start, so the message was not sent.
            throw Object.assign(error, { outcomeUnknown: false });
          }
          if (!internal) this.recordNativeThread(thread);
          this.remember(thread);
          await this.readQueue(id);
          return thread;
        }
        if (!internal && (!resumeProject || this.archivedThreads.has(id))) throw denied();
        const project = resumeProject || this.metadata.get(id)?.cwd;
        const generation = this.client.generation;
        const native = await this.readNativeThread(id).catch(error => { throw Object.assign(error, { outcomeUnknown: false }); });
        if (!this.client.ready || this.client.generation !== generation || this.archivedThreads.has(id) || internal && !this.canWrite(id)
            || native?.id !== id || !project || !samePath(localFilePath(native.cwd), project) || !codexDirectoryRow(native, false)
            || /[\\/]archived_sessions[\\/]/.test(native.path || '')) throw denied();
        // The original turn or queue entry must match on both sides of resume.
        if (!await recoverWriter(native) || !this.client.ready || this.client.generation !== generation
            || this.archivedThreads.has(id)) throw denied();
        try {
          thread = await this.acquireWriter('thread/resume', { ...this.fusionProfiles.get(id)?.profile, threadId: id,
            ...(deferGoalContinuation || !internal ? { deferGoalContinuation: true } : {}),
            ...(this.phoneControl(id) ? phoneRestrictions : {}) }, async thread => {
            if (!samePath(localFilePath(thread.cwd), project) || !await recoverWriter(thread)) throw denied();
          });
        } catch (error) {
          throw Object.assign(error, { outcomeUnknown: false });
        }
        if (!internal) this.recordNativeThread(thread);
        this.remember(thread);
      }
      await this.readQueue(id);
      return thread;
    })().finally(() => this.loading.delete(id)));
    return this.loading.get(id);
  }

  async refresh(id, { reconcile = false } = {}) {
    await this.client.connect();
    const before = this.threads.get(id);
    const revision = before?.revision || 0;
    const status = before?.status;
    const thread = await this.readNativeThread(id);
    thread.cwd = localFilePath(thread.cwd);
    const old = this.threads.get(id);
    if (before && !old) return thread;
    if (old && (old !== before || (old.revision || 0) !== revision)) {
      const current = new Map(old.turns.map(turn => [turn.id, turn]));
      const historical = new Set(thread.turns.map(turn => turn.id));
      thread.turns = [...thread.turns.map(turn => {
        const live = current.get(turn.id);
        if (!live) return turn;
        if (reconcile && live.status === 'inProgress' && turn.status !== 'inProgress') {
          Object.assign(live, turn, { items: mergeTurnItems(live.items, turn.items) });
        } else live.items = mergeTurnItems(turn.items, live.items);
        return live;
      }), ...old.turns.filter(turn => !historical.has(turn.id))];
      if (old.status !== status) thread.status = old.status;
    }
    const settings = { ...this.metadata.get(id)?.settings, ...old?.settings,
      ...(thread.model ? { model: thread.model } : {}), ...(thread.reasoningEffort ? { effort: thread.reasoningEffort } : {}) };
    const current = Object.assign(old || {}, thread, { settings, revision: (old?.revision || 0) + 1 });
    current.observedAt = Date.now();
    this.threads.set(id, current);
    if (this.owns(id) || !this.hasWriter(id)) this.recordNativeThread(thread);
    delete current.disconnected;
    if (reconcile && this.hasWriter(id)) {
      const completed = new Set(current.turns.filter(turn => turn.status !== 'inProgress').map(turn => turn.id));
      this.settleTurnRequests(id, completed);
    }
    this.remember(current);
    this.changed(id);
    if (reconcile) this.releaseIdle(id).catch(error => this.changed(id, error));
    return current;
  }

  read(id) {
    if (this.writers.has(id)) return Promise.resolve(this.threads.get(id));
    if (!this.reading.has(id)) this.reading.set(id, this.refresh(id).finally(() => this.reading.delete(id)));
    return this.reading.get(id);
  }

  async readNativeThread(id, signal) {
    const thread = await readCodexHistory(this.client, id, signal);
    return preserveAsyncQuestions(this.threads.get(id), thread);
  }

  async readModelState(id) {
    if (this.hasWriter(id)) return this.threads.get(id);
    const thread = await this.readNativeMetadata(id);
    return { ...thread, settings: {
      ...this.metadata.get(id)?.settings, ...this.threads.get(id)?.settings,
      ...(thread.modelProvider ? { modelProvider: thread.modelProvider } : {}),
      ...(thread.model ? { model: thread.model } : {}),
      ...(thread.reasoningEffort ? { effort: thread.reasoningEffort } : {}),
    } };
  }

  // Retain the native writer through the first submission. Fusion supplies a configured preference.
  async initializeNewTaskApproval(id, project, requested, { requireRequested = false } = {}) {
    const thread = this.threads.get(id), generation = this.client.generation;
    const receipt = (state, actual, reason) => ({ thread_id: id, requested: requested ?? null, actual, state, ...(reason ? { reason } : {}) });
    const live = () => this.client.ready && this.client.generation === generation && this.hasWriter(id)
      && !this.releasing.has(id) && !thread?.disconnected && this.threads.get(id) === thread;
    const fresh = () => live() && thread?.id === id && samePath(path.resolve(localFilePath(thread.cwd)), project)
      && thread.turns.length === 0 && thread.status?.type !== 'active' && !this.queues.get(id)?.length
      && ![...this.requests.values()].some(request => request.params?.threadId === id);
    if (!fresh()) return receipt('blocked', null, 'native_new_task_thread_unverified');

    const permissionBaseline = ({ approvalPolicy, sandboxPolicy, activePermissionProfile } = {}) =>
      ({ approvalPolicy, sandboxPolicy, activePermissionProfile: activePermissionProfile ?? null });
    const baseline = structuredClone(permissionBaseline(thread.settings));
    const { approvalPolicy, sandboxPolicy } = baseline;
    const actualMode = () => thread.settings?.approvalsReviewer === 'user' ? 'ask'
      : autoReviewer(thread.settings?.approvalsReviewer) ? 'approve_for_me' : null;
    const baselineReceipt = (actual, reason) => receipt(requested ? 'blocked' : 'native_default', actual, reason);
    if (sandboxPolicy?.type === 'dangerFullAccess') return baselineReceipt('full_access', 'native_new_task_full_access');
    if (approvalPolicy === 'never') return baselineReceipt('approvals_disabled', 'native_new_task_approvals_disabled');
    const delegated = approvalPolicy === 'on-request' || !!approvalPolicy?.granular;
    if (!['readOnly', 'workspaceWrite'].includes(sandboxPolicy?.type)
        || !delegated && !['untrusted', 'on-failure'].includes(approvalPolicy))
      return baselineReceipt(null, 'native_new_task_approval_baseline_unverified');
    if (!requested) {
      const actual = actualMode();
      return receipt('native_default', actual, actual ? undefined : 'native_approval_readback_unconfirmed');
    }
    if (requested === 'approve_for_me' && !delegated)
      return receipt(requireRequested ? 'blocked' : 'native_default', actualMode() === 'ask' ? 'ask' : null,
        'native_approval_policy_does_not_support_review');
    if (requested === actualMode()) return receipt('confirmed', requested);

    const approvalsReviewer = requested === 'ask' ? 'user' : IS_WIN ? 'guardian_subagent' : 'auto_review';
    let reason;
    try {
      // Omit policy, sandbox and permissions fields so Codex retains them.
      await this.updateThreadSettings(id, { approvalsReviewer }, { timeout: timing('codex_initialize_mode_rpc') });
    } catch (error) {
      reason = error.code === -32601 || error.code === -32602 ? 'native_approval_mode_unsupported'
        : Number.isInteger(error.code) ? 'native_approval_mode_rejected' : 'native_approval_readback_unconfirmed';
    }
    if (!reason && actualMode() !== requested)
      await pollUntil(() => !live() || actualMode() === requested, { timeout: timing('codex_initialize_mode_read') });
    if (!fresh()) return receipt('blocked', null, 'native_new_task_thread_unverified');
    if (!isDeepStrictEqual(permissionBaseline(thread.settings), baseline))
      return receipt('blocked', null, 'native_new_task_approval_baseline_changed');
    if (actualMode() === requested) {
      this.remember(thread);
      return receipt('confirmed', requested);
    }
    const actual = !reason || reason === 'native_approval_readback_unconfirmed' ? null : actualMode();
    return receipt(requireRequested || requested === 'ask' ? 'blocked' : actual ? 'native_default' : 'unconfirmed', actual,
      reason || 'native_approval_readback_unconfirmed');
  }

  async fork(id, turnId, defaultEffort) {
    if (this.phoneControl(id)) throw new Error('手机控制会话包含设备私有记录，无法分叉');
    return this.withWriter(id, async source => {
      const settings = source.settings;
      const effort = settings.effort || source.reasoningEffort || await defaultEffort?.(source);
      const thread = await this.acquireWriter('thread/fork', { threadId: id, lastTurnId: turnId, deferGoalContinuation: true,
        cwd: source.cwd, model: settings.model || source.model,
        modelProvider: settings.modelProvider || source.modelProvider, serviceTier: settings.serviceTier,
        approvalPolicy: settings.approvalPolicy, approvalsReviewer: settings.approvalsReviewer,
        sandbox: { readOnly: 'read-only', workspaceWrite: 'workspace-write', dangerFullAccess: 'danger-full-access' }[settings.sandboxPolicy?.type],
        ...(effort ? { config: { model_reasoning_effort: effort } } : {}) }, thread => {
        if (!samePath(path.resolve(localFilePath(thread.cwd)), path.resolve(localFilePath(source.cwd)))) throw new Error('Codex 分叉会话的项目与源会话不一致');
      });
      try {
        this.managedThreads.add(thread.id);
        const original = this.statisticsFor(id), early = this.statisticsFor(thread.id);
        this.statistics.set(thread.id, Object.fromEntries(thread.turns.filter(turn => original[turn.id] || early[turn.id]).map(turn =>
          [turn.id, structuredClone({ ...original[turn.id], ...early[turn.id], model: original[turn.id]?.model || early[turn.id]?.model })])));
        this.remember(thread);
        this.changed(thread.id);
        return thread;
      } finally { await this.releaseIdle(thread.id); }
    });
  }

  async compact(id) {
    return this.withWriter(id, async () => {
      this.manualCompactions.add(id);
      try { await this.client.request('thread/compact/start', { threadId: id }); }
      catch (error) { this.manualCompactions.delete(id); throw error; }
    });
  }

  readQueue(id) {
    if (!this.queueReads.has(id)) this.queueReads.set(id, (async () => {
      let rows, revision;
      do {
        revision = this.queueRevisions.get(id);
        rows = await this.readNativeQueue(id);
      } while (revision !== this.queueRevisions.get(id));
      const removed = this.queues.get(id)?.some(row => !rows.some(current => current.id === row.id));
      this.queues.set(id, rows);
      if (removed) await this.refresh(id);
      this.changed(id);
    })().finally(() => this.queueReads.delete(id)));
    return this.queueReads.get(id);
  }

  async readNativeQueue(id, signal) {
    const rows = [], cursors = new Set();
    let cursor;
    do {
      signal?.throwIfAborted();
      const result = await this.client.request('thread/queue/list', { threadId: id, cursor },
        signal ? { timeout: timing('codex_native_directory_rpc') } : undefined);
      if (!Array.isArray(result.data)) throw new Error('Codex 返回了无效的队列列表');
      rows.push(...result.data);
      cursor = result.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error('Codex 返回了重复的队列游标');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return rows;
  }

  refreshQueue(id) {
    this.readQueue(id).then(() => this.releaseIdle(id)).catch(error =>
      this.changed(id, new Error('Codex 队列列表刷新失败：' + error.message)));
  }

  notification({ method, params: p }) {
    if (method === 'account/updated' || method === 'account/login/completed') {
      this.accountRevision++;
      this.accountCache = null;
      return;
    }
    if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
      this.goals.set(p.threadId, p.goal || null);
      this.changed(p.threadId);
      this.releaseIdle(p.threadId).catch(error => this.changed(p.threadId, error));
      return;
    }
    if (method === 'thread/closed') {
      this.threadClosed(p.threadId);
      return;
    }
    if (['thread/archived', 'thread/unarchived', 'thread/deleted'].includes(method)) {
      if (method === 'thread/unarchived') {
        this.archivedThreads.delete(p.threadId);
        this.directoryAt = 0;
        this.directoryRevision++;
        this.emit('catalogChanged', p.threadId);
      } else {
        if (method === 'thread/deleted') syncLibrarySessions('codex', [[p.threadId, 'deleted']]);
        this.forget(p.threadId);
      }
      return;
    }
    if (method === 'thread/name/updated' && this.records.has(p.threadId)) {
      const row = this.records.get(p.threadId);
      this.directoryRevision++;
      this.records.set(p.threadId, { ...row, name: p.threadName, title: p.threadName || row.title });
      if (p.threadName) observeSessionTitle('codex', p.threadId, p.threadName);
      else this.directoryAt = 0;
      this.emit('catalogChanged', p.threadId);
    }
    if (method === 'thread/started' || method === 'thread/name/updated') {
      if (this.owns(p.thread?.id || p.threadId) && p.thread) this.remember(p.thread);
    }
    const id = p?.threadId || p?.thread?.id, thread = this.threads.get(id);
    // Usage can precede the thread/start, resume or fork response that registers the transcript.
    if (method === 'thread/tokenUsage/updated') {
      const rows = this.statisticsFor(id), previous = rows[p.turnId];
      rows[p.turnId] = { ...previous, usage: p.tokenUsage,
        ...(thread && !previous?.model ? { model: thread.settings.model || thread.model } : {}) };
      if (thread) {
        thread.revision = (thread.revision || 0) + 1;
        if (thread.turns.some(turn => turn.id === p.turnId && turn.status !== 'inProgress')) this.remember(thread);
        this.changed(id);
      }
      return;
    }
    if (method === 'serverRequest/resolved') {
      if (this.requests.get(p.requestId)?.params.threadId === id) this.requests.delete(p.requestId);
      const call = this.phoneCalls.get(p.requestId);
      if (call?.threadId === id) call.abort(new Error('Codex 已结算手机工具请求'), false);
    }
    if (!thread) return;
    thread.observedAt = Date.now();
    const becameIdle = method === 'thread/status/changed' && thread.status?.type === 'active' && p.status.type === 'idle';
    thread.revision = (thread.revision || 0) + 1;
    if (method === 'thread/settings/updated') thread.settings = { ...thread.settings, ...p.threadSettings };
    else if (method === 'thread/status/changed') thread.status = p.status;
    else if (method === 'thread/name/updated') { thread.name = p.threadName; this.remember(thread); }
    else if (method === 'thread/queue/changed') {
      this.queueRevisions.set(id, (this.queueRevisions.get(id) || 0) + 1);
      this.refreshQueue(id);
    } else if (method === 'turn/plan/updated') {
      const rows = this.statisticsFor(id);
      rows[p.turnId] = { ...rows[p.turnId], plan: p.plan };
      this.remember(thread);
    }
    else if (method === 'turn/started' || method === 'turn/completed') {
      this.observeOwnedTurn(id, p.turn.id);
      const old = thread.turns.find(turn => turn.id === p.turn.id);
      if (old) {
        Object.assign(old, p.turn, { items: mergeTurnItems(old.items, p.turn.items) });
      }
      else thread.turns.push(p.turn);
      if (method === 'turn/started') {
        this.observeUserMessage(thread, old || p.turn);
        delete thread.error;
        const statistics = this.statisticsFor(id);
        statistics[p.turn.id] = { ...statistics[p.turn.id], model: thread.settings.model || thread.model };
      }
      if (method === 'turn/completed') {
        this.settleTurnRequests(id, new Set([p.turn.id]));
        if (p.turn.status !== 'failed') delete thread.error;
        thread.updatedAt = Math.floor(Date.now() / 1000);
        this.remember(thread);
        readScope.run(null, () => withOperation(null, () => this.emit('catalogChanged', id)));
      }
    } else if (method === 'item/started' || method === 'item/completed') {
      const turn = thread.turns.find(turn => turn.id === p.turnId);
      if (turn) {
        const previous = turn.items.find(item => item.id === p.item.id);
        const item = p.item.type === 'contextCompaction' ? { ...p.item, source: previous?.source || (this.manualCompactions.has(id) ? 'manual' : 'auto') } : p.item;
        if (previous) Object.assign(previous, mergeAgentQuestion(previous, item));
        else turn.items.push(item);
        if (item.type === 'userMessage') this.observeUserMessage(thread, turn);
        if (method === 'item/completed' && item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent'
          && item.senderThreadId === id && this.hasWriter(id))
          for (const child of item.receiverThreadIds)
            this.trackChild(id, child).catch(error => this.changed(id, error));
        if (item.type === 'contextCompaction' && method === 'item/completed') this.manualCompactions.delete(id);
      }
    } else if (method.startsWith('item/') && method.endsWith('Delta') || method === 'item/agentMessage/delta' || method === 'item/plan/delta') {
      const item = thread.turns.find(turn => turn.id === p.turnId)?.items.find(item => item.id === p.itemId);
      if (item) {
        if (method.includes('reasoning/')) {
          const key = method.includes('summary') ? 'summary' : 'content', index = p.summaryIndex ?? p.contentIndex ?? 0;
          item[key] ||= [];
          item[key][index] = (item[key][index] || '') + p.delta;
        } else if (method.includes('outputDelta')) item.aggregatedOutput = (item.aggregatedOutput || '') + p.delta;
        else item.text = (item.text || '') + p.delta;
      }
    } else if (method === 'error') {
      thread.error = p.error.message;
      const turn = thread.turns.find(turn => turn.id === p.turnId);
      if (turn) { turn.error = p.error; turn.nativeRetrying = p.willRetry; }
    }
    this.changed(id);
    if (method === 'turn/completed') this.retryCapacity(id);
    if (becameIdle && busyTurn(thread))
      this.refresh(id, { reconcile: true }).catch(error => this.changed(id, error));
    else if (method === 'turn/completed' || method === 'serverRequest/resolved' || method === 'thread/status/changed')
      this.releaseIdle(id).catch(error => this.changed(id, error));
  }

  request(packet) {
    if (packet.method === 'currentTime/read') return this.client.reply(packet.id, { currentTimeAt: Math.floor(Date.now() / 1000) });
    if (!this.hasWriter(packet.params?.threadId)) return;
    const mail = this.nativeMailChannels.get(packet.params?.threadId);
    if (mail && packet.method === 'item/tool/call' && packet.params.tool?.startsWith('ra_') && !this.phoneControl(packet.params.threadId))
      return handleNativeMail(this, mail, packet);
    if (this.phoneControl(packet.params?.threadId)) {
      if (packet.method === 'item/tool/call') return this.callPhoneTool(packet);
      if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval'].includes(packet.method))
        return this.client.reject(packet.id, '手机控制会话使用固定的本机权限');
    }
    if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/tool/requestUserInput', 'item/permissions/requestApproval', 'mcpServer/elicitation/request'].includes(packet.method))
      return this.client.reject(packet.id, `Remote Agent 没有注册 ${packet.method}`);
    this.requests.set(packet.id, packet);
    this.changed(packet.params.threadId);
  }

  callPhoneTool(packet) {
    const { threadId, turnId, callId, tool, arguments: args } = packet.params;
    const tools = this.phoneTools.get(threadId), generation = this.client.generation;
    const reply = result => {
      if (!this.client.ready || this.client.generation !== generation) return;
      try { this.client.reply(packet.id, result); }
      catch (error) { this.changed(threadId, error); }
    };
    if (this.phoneCalls.has(packet.id)) return;
    if (!tools || tools.generation !== generation || !this.hasWriter(threadId) || this.releasing.has(threadId)) {
      reply(phoneToolFailure(new Error('手机控制已结束，请在设备控制中重新连接手机。')));
      return;
    }
    const turn = this.threads.get(threadId)?.turns.find(row => row.id === turnId);
    if (!callId || tools.cancelledTurn === turnId || turn?.status !== 'inProgress') {
      reply(phoneToolFailure(new Error('手机操作轮次已结束')));
      return;
    }
    if (!tools.turns.has(turnId)) tools.turns.set(turnId, { requests: new Set(), calls: new Set() });
    const seen = tools.turns.get(turnId);
    if (seen.requests.has(packet.id)) return;
    seen.requests.add(packet.id);
    if (seen.calls.has(callId)) {
      reply(phoneToolFailure(new Error('该手机工具调用已受理，请先核对手机状态。')));
      return;
    }
    seen.calls.add(callId);

    const cancellation = new AbortController();
    const release = this.#retainWriter(threadId);
    const finish = (result, deliver = true) => {
      if (this.phoneCalls.get(packet.id) !== pending) return;
      try { if (deliver) reply(result); }
      finally {
        this.phoneCalls.delete(packet.id);
        release();
      }
    };
    const pending = { threadId, turnId, abort(error, deliver = true) {
      cancellation.abort(error);
      finish(phoneToolFailure(error), deliver);
    } };
    this.phoneCalls.set(packet.id, pending);
    return Promise.resolve().then(() => {
      cancellation.signal.throwIfAborted();
      return tools.call(tool, args, cancellation.signal);
    }).then(result => finish(result), error => finish(phoneToolFailure(error)));
  }

  requestRows(id) {
    return [...this.requests.values()].filter(row => row.params.threadId === id).map(row => {
      const p = row.params;
      const responseState = this.answeredRequests.has(row) ? 'submitted' : undefined;
      const native = { turnId: p.turnId };
      if (row.method === 'item/tool/requestUserInput') return {
        id: requestKey(row), kind: 'question', native, text: p.questions.map(q => q.question).join('\n'),
        buttons: rpcQuestionActions(p.questions), fields: rpcQuestionFields(p.questions), submitOnly: true, responseState,
      };
      const permission = row.method === 'item/permissions/requestApproval';
      const elicitation = row.method === 'mcpServer/elicitation/request';
      const form = elicitation ? elicitationForm(p.requestedSchema) : null;
      return { id: requestKey(row), kind: elicitation ? 'question' : 'approval', native, responseState,
        text: [p.command, p.reason, p.message, p.cwd, permission ? JSON.stringify(p.permissions) : '',
        form?.unsupported ? '请在原生 Agent 中处理此问题格式' : ''].filter(Boolean).join('\n'),
        buttons: form?.buttons ?? (permission ? ['accept', 'decline'] : p.availableDecisions || ['accept', 'acceptForSession', 'decline', 'cancel'])
          .map(decision => {
            const action = typeof decision === 'string' ? decision : Object.keys(decision)[0];
            return { label: action, role: action === 'accept' ? 'approve' : action === 'decline' ? 'decline'
              : action === 'cancel' ? 'cancel' : 'decision', action };
          }),
        fields: form?.fields ?? [], submitOnly: elicitation };
    });
  }

  asyncQuestion(id, thread = this.threads.get(id)) {
    if (!thread || thread.disconnected || [...this.requests.values()].some(row =>
      row.method === 'item/tool/requestUserInput' && row.params.threadId === id)) return null;
    const question = latestAsyncQuestion(thread, this.submissions.get(id)?.answeredQuestion);
    if (!question) return null;
    const record = this.metadata.get(id)?.asyncQuestions?.[question.id];
    if (record?.state === 'skipped' || record?.state === 'answered' || this.asyncAnswerTurn(thread, record?.requestId)) return null;
    return record?.state === 'pending' ? { ...question, responseState: 'unknown' } : question;
  }

  asyncAnswerTurn(thread, requestId) {
    return requestId && thread.turns.find(turn => turn.items.some(item =>
      item.type === 'userMessage' && item.clientId === requestId));
  }

  recordAsyncAnswer(thread, questionId, record) {
    const id = thread.id, previous = this.metadata.get(id);
    const asyncQuestions = { ...previous?.asyncQuestions };
    if (record) asyncQuestions[questionId] = record;
    else delete asyncQuestions[questionId];
    this.metadata.set(id, { ...previous, id, cwd: thread.cwd, asyncQuestions });
    try { this.save(); }
    catch (error) {
      if (previous) this.metadata.set(id, previous);
      else this.metadata.delete(id);
      throw error;
    }
    this.changed(id);
  }

  answerInteraction(id, action, { expectedTurnId, approvalTaskId, resumeProject, authorize } = {}) {
    const question = asyncQuestionIdentity(action.id);
    return this.runCommand(id, async () => {
      const verify = () => { authorize?.(); assertTaskApprovalOwner({ app: 'codex', windowId: 'backend', threadId: id }, approvalTaskId); };
      verify();
      if (!question) return this.answer(id, action.id, action.n, action.fields, expectedTurnId, approvalTaskId);
      if (question.threadId !== id || expectedTurnId !== undefined && question.turnId !== expectedTurnId)
        throw new Error('这条问题不属于当前会话或轮次');
      const record = this.metadata.get(id)?.asyncQuestions?.[action.id];
      if (['skipped', 'answered'].includes(record?.state) && record.n === action.n) return;
      const readCurrent = async () => {
        const current = await this.refresh(id, { reconcile: true });
        verify();
        if (current.id !== id || resumeProject && !samePath(localFilePath(current.cwd), resumeProject))
          throw new Error('Codex 原生会话项目已变化，问题未处理');
        return current;
      };
      let thread = await readCurrent();
      if (record?.state === 'pending') {
        if (this.asyncAnswerTurn(thread, record.requestId)) {
          this.recordAsyncAnswer(thread, action.id, { ...record, state: 'answered' });
          return;
        }
        throw Object.assign(new Error('原生尚未确认本次回答，请核对原生会话'), { outcomeUnknown: true });
      }
      const current = this.asyncQuestion(id, thread);
      if (current?.id !== action.id) throw new Error('这条问题已处理或不属于当前会话');
      if (current.buttons.find(button => button.n === action.n)?.role === 'skip') {
        this.recordAsyncAnswer(thread, action.id, { state: 'skipped', n: action.n });
        return;
      }
      const input = [{ type: 'text', text: asyncQuestionAnswer(current, action) }];
      const turn = busyTurn(thread);
      if (turn && turn.id !== question.turnId) throw new Error('原生轮次已变化，问题未回答');
      const requestId = current.clientRequestId;
      const pending = { state: 'pending', requestId, n: action.n };
      let boundary = false;
      let unconfirmed;
      const accepted = () => this.recordAsyncAnswer(thread, action.id, { ...pending, state: 'answered' });
      const refused = error => error.code === -32600 || error.code === -32602;
      const dispatch = active => this.send(id, input, active ? 'now' : 'idle', requestId, {
        beforeSubmit: () => {
          verify();
          const writer = this.threads.get(id);
          if (this.asyncQuestion(id, writer)?.id !== action.id) throw new Error('问题已变化，回答未发送');
          this.recordAsyncAnswer(thread, action.id, pending);
          boundary = true;
        },
        unknown(error) { unconfirmed = error; },
        acceptLate: accepted,
        rejectLate: error => {
          if (!refused(error)) return;
          try { this.recordAsyncAnswer(thread, action.id, null); }
          catch (saveError) { this.changed(id, saveError); }
        },
      }, { resumeProject, expectedTurnId: active?.id });
      try {
        let result;
        try { result = await dispatch(turn); }
        catch (error) {
          const endedBeforeSubmit = !boundary && error.code === 'native_turn_changed';
          const nativeRefusal = error.code === -32600 && error.message === 'no active turn to steer';
          if (!turn || !endedBeforeSubmit && !nativeRefusal) throw error;
          if (boundary) this.recordAsyncAnswer(thread, action.id, null);
          boundary = false;
          thread = await readCurrent();
          if (busyTurn(thread) || !['completed', 'interrupted', 'failed'].includes(thread.turns.find(row => row.id === turn.id)?.status)
              || this.asyncQuestion(id, thread)?.id !== action.id || this.asyncAnswerTurn(thread, requestId)) throw error;
          result = await dispatch(null);
        }
        if (result.pending) throw Object.assign(unconfirmed || new Error('原生尚未确认本次回答'), { outcomeUnknown: true });
        accepted();
      } catch (error) {
        if (boundary && refused(error)) this.recordAsyncAnswer(thread, action.id, null);
        else if (boundary) error.outcomeUnknown = true;
        throw error;
      }
    });
  }

  async answer(id, requestId, n, fields = [], expectedTurnId, approvalTaskId) {
    if (!this.hasWriter(id) || this.releasing.has(id)) throw new Error('Codex 原生会话写入所有者未确认');
    assertTaskApprovalOwner({ app: 'codex', windowId: 'backend', threadId: id }, approvalTaskId);
    const request = [...this.requests.values()].find(row => requestKey(row) === requestId && row.params.threadId === id
      && (expectedTurnId === undefined || row.params.turnId === expectedTurnId));
    if (!request) throw new Error('这条请求已处理或不属于当前会话');
    const p = request.params;
    let result;
    if (request.method === 'item/tool/requestUserInput') result = rpcQuestionAnswer(p.questions, n, fields);
    else if (request.method === 'item/permissions/requestApproval') result = { permissions: n === 0 ? p.permissions : {}, scope: 'turn' };
    else if (request.method === 'mcpServer/elicitation/request') {
      const action = ['accept', 'decline', 'cancel'][n];
      if (!action) throw new Error('请求选项已变化');
      result = { action, content: action === 'accept' ? elicitationFields(p.requestedSchema, fields) : null };
    } else {
      const decision = (p.availableDecisions || ['accept', 'acceptForSession', 'decline', 'cancel'])[n];
      if (decision === undefined) throw new Error('请求选项已变化');
      result = { decision };
    }
    if (this.answeredRequests.has(request)) throw new Error('这条请求已提交，请核对原生状态');
    this.answeredRequests.add(request);
    this.changed(id);
    try { await this.client.replyToRequest(request, result); }
    catch (error) { throw Object.assign(error, { outcomeUnknown: true }); }
  }

  async interruptTurn(id, turn) {
    const phone = this.phoneTools.get(id);
    if (phone) {
      phone.cancelledTurn = turn.id;
      this.abortPhoneCalls(id, new Error('用户停止了手机操作，请先核对手机状态。'), turn.id);
    }
    try {
      await this.#interruptNativeTurn(id, turn.id);
    } catch (error) {
      if (error.message.toLowerCase() !== 'no active turn to interrupt') throw error;
      const current = await this.refresh(id, { reconcile: true });
      if (current.turns.some(row => row.id === turn.id && row.status === 'inProgress')) throw error;
    }
  }

  async stop(id, expectedTurnId) {
    const turn = busyTurn(this.threads.get(id));
    if (expectedTurnId !== undefined && (!turn || turn.id !== expectedTurnId || !this.hasWriter(id) || this.releasing.has(id)))
      throw new Error('原生已不在该任务轮次');
    this.queueContinuations.delete(id);
    if (!turn) return;
    if (!this.hasWriter(id) || this.releasing.has(id)) {
      await this.refresh(id);
      return;
    }
    return this.withWriter(id, thread => {
      if (busyTurn(thread)?.id === turn.id) return this.interruptTurn(id, turn);
    });
  }

  cancelTurn(id, expectedTurnId) {
    const existing = this.queueContinuations.get(id);
    if (existing && existing.turnId === expectedTurnId) return existing.promise;
    const thread = this.threads.get(id), turn = busyTurn(thread);
    if (!turn || turn.id !== expectedTurnId || !this.client.ready || !this.hasWriter(id) || this.releasing.has(id) || thread.disconnected)
      throw new Error('原生已不在该任务轮次');
    const generation = this.client.generation, cwd = thread.cwd, release = this.#retainWriter(id);
    const cancellation = { turnId: turn.id };
    this.queueContinuations.set(id, cancellation);
    const current = () => {
      const latest = thread.turns.at(-1);
      return this.queueContinuations.get(id) === cancellation && this.client.ready
        && this.client.generation === generation && this.hasWriter(id) && this.threads.get(id) === thread
        && samePath(thread.cwd, cwd) && latest?.id === turn.id && latest.status === 'interrupted'
        && latest.completedAt > 0 && !busyTurn(thread);
    };
    cancellation.promise = (async () => {
      await this.interruptAndWait(id, turn, async () => {
        await this.interruptTurn(id, turn);
        if (this.client.ready && this.client.generation === generation && busyTurn(thread)?.id === turn.id)
          await this.refresh(id, { reconcile: true });
      });
      if (!current()) return;
      try {
        // The native interrupt leaves the rest of the queue paused. Start its
        // current head by native ID only after the exact interruption settles.
        const [head] = await this.readNativeQueue(id);
        if (head && current())
          await this.client.request('thread/queue/start', { threadId: id, queuedSubmissionId: head.id });
      } catch (error) {
        this.changed(id, new Error('Codex 本轮已停止，继续队列失败：' + error.message, { cause: error }));
      }
    })().finally(() => {
      if (this.queueContinuations.get(id) === cancellation) this.queueContinuations.delete(id);
      release();
    });
    return cancellation.promise;
  }

  async interruptAndWait(id, turn, interrupt) {
    let stop, timer;
    const ended = new Promise((resolve, reject) => {
      stop = this.subscribe(id, error => {
        if (error) reject(error);
        else if (this.threads.get(id)?.turns.some(row => row.id === turn.id && row.status !== 'inProgress')) resolve();
      });
      timer = setTimeout(() => reject(new Error('Codex 尚未确认原轮次停止，请先核对队列')), timing('codex_interrupt'));
    });
    try { await Promise.all([interrupt(), ended]); }
    finally { clearTimeout(timer); stop(); }
  }

  async startQueued(id, queueId) {
    const thread = await this.load(id), turn = busyTurn(thread);
    const queued = this.queues.get(id)?.find(row => row.id === queueId);
    if (!queued) throw new Error('排队消息已不存在');
    // An explicit queue selection supersedes a pending automatic continuation.
    this.queueContinuations.delete(id);
    if (turn) {
      await this.interruptAndWait(id, turn, () => this.#interruptNativeTurn(id, turn.id));
      await this.readQueue(id);
      if (!this.queues.get(id)?.some(row => row.id === queueId)) {
        if (queued.clientUserMessageId && thread.turns.some(turn => turn.items.some(item => item.type === 'userMessage' && item.clientId === queued.clientUserMessageId))) return;
        throw new Error('排队消息已被其他操作处理');
      }
    }
    await this.client.request('thread/queue/start', { threadId: id, queuedSubmissionId: queueId });
  }

  async send(id, input, when, requestId, delivery, writerOptions) {
    const expectedTurnId = writerOptions?.expectedTurnId ?? busyTurn(this.threads.get(id))?.id;
    const rejectSteer = () => Object.assign(new Error('Codex 原生轮次已变化，追加未提交'),
      { code: 'native_turn_changed', outcomeUnknown: false });
    const request = async (method, params, accept) => {
      if (!delivery) return accept(await this.#submitTurnRequest(method, params));
      await delivery.beforeSubmit(method, params.expectedTurnId);
      const late = new AbortController();
      const queued = method === turnRequests.queue;
      let stopObserving, deadline, releaseWriter;
      const settle = finish => {
        if (late.signal.aborted) return;
        late.abort();
        clearTimeout(deadline);
        stopObserving?.();
        try { finish(); } finally { releaseWriter?.(); }
      };
      let result;
      try {
        result = await this.#submitTurnRequest(method, params, {
          lateSignal: late.signal,
          onLateResult: value => settle(() => {
            try { delivery.acceptLate(accept(value)); }
            catch (error) { delivery.rejectLate(error); }
          }),
          onLateError: error => settle(() => delivery.rejectLate(error)),
        });
      } catch (error) {
        const awaitingReceipt = error.code === 'CODEX_RPC_TIMEOUT';
        if (!awaitingReceipt && error.code !== 'CODEX_RPC_DISCONNECTED') throw error;
        delivery.unknown(error, awaitingReceipt);
        if (awaitingReceipt) {
          releaseWriter = this.#retainWriter(id);
          const messageId = `${id}:user-message:${requestId}`;
          const reconcile = () => {
            if (late.signal.aborted) return;
            const turn = this.threads.get(id)?.turns.find(turn => turn.items?.some(item =>
              item.type === 'userMessage' && item.clientId === requestId));
            const row = queued && this.queues.get(id)?.find(row => row.clientUserMessageId === requestId);
            if (turn || row) settle(() => delivery.acceptLate(turn
              ? { queued: false, thread: id, turnId: turn.id, messageId }
              : { queued: true, thread: id, queueId: row.id, messageId }));
          };
          stopObserving = this.subscribe(id, reconcile);
          deadline = setTimeout(() => settle(() => delivery.rejectLate(new Error('尚未读到本次发送的 Codex 原生记录'))), timing('codex_late_submission'));
          deadline.unref();
          reconcile();
          if (!late.signal.aborted && this.client.ready && this.hasWriter(id)) {
            this.refresh(id, { reconcile: true }).catch(error => this.changed(id, error));
            if (queued) this.refreshQueue(id);
          }
        }
        return { pending: true, queued };
      }
      return accept(result);
    };
    return this.withWriter(id, async thread => {
      const turn = busyTurn(thread);
      const question = this.asyncQuestion(id, thread);
      // Without a prior turn ID, use the active turn returned by resume.
      if (when === 'now' && (!turn?.id || (expectedTurnId != null && turn.id !== expectedTurnId))) throw rejectSteer();
      if (turn && when === 'idle') throw Object.assign(new Error('Codex 后台会话仍有未结束的轮次'),
        { code: 'session_busy_or_waiting', outcomeUnknown: false });
      this.retryAttempts.delete(id);
      const title = Array.from(textInput(input).trim().split('\n')[0]).slice(0, 100).join('').trim();
      if (this.records.get(id)?.untitled && title) await this.renameInsideCommand(id, title);
      if (turn && when !== 'now') {
        return request(turnRequests.queue, { threadId: id, input, clientUserMessageId: requestId }, ({ queuedSubmission: row }) => {
          if (row.clientUserMessageId !== requestId || textInput(row.input) !== textInput(input) || row.input.length !== input.length) throw new Error('Codex 队列回执与发送内容不一致');
          this.refreshQueue(id);
          return { queued: true, queueId: row.id, messageId: `${id}:user-message:${row.clientUserMessageId}`, thread: id };
        });
      }
      const fusion = !turn && this.fusionProfiles.get(id);
      if (fusion) {
        if (fusion.pool === 'fusion') {
          const capacity = dispatchCapacity('codex', { details: true, pool: 'fusion' });
          if (!capacity.available && !capacity.holders.some(rows => rows.some(row => row.source === 'fusion' && row.threadId === id)))
            throw new Error('Codex Fusion Worker 并发已满，请等待席位释放后再发送');
        }
        fusion.starting = true;
        fusion.startedAt = Date.now();
        delete fusion.active;
      }
      return request(turn ? turnRequests.steer : turnRequests.start, {
        threadId: id, input, clientUserMessageId: requestId, ...(turn ? { expectedTurnId: turn.id } : {}),
      }, result => {
        if (result.turn) {
          const old = thread.turns.find(row => row.id === result.turn.id);
          if (!old) thread.turns.push(result.turn);
          else old.items = mergeTurnItems(result.turn.items, old.items);
          delete thread.error;
        }
        // Fusion tracks the first turn through native events while its transcript is materializing.
        if (when !== 'idle' && !thread.turns.some(row => row.items.some(item => item.type === 'userMessage' && item.clientId === requestId)))
          this.refresh(id).catch(error => this.changed(id, error));
        const accepted = { queued: false, thread: id, turnId: result.turn?.id || result.turnId,
          messageId: `${id}:user-message:${requestId}` };
        this.observeOwnedTurn(id, accepted.turnId);
        // Native turn ACKs may precede persisted user items. Every phone/MCP
        // backend send shares this owner; retain the latest admitted input
        // for exact cancellation until the native transcript materializes.
        this.submissions.set(id, { ...accepted, input: structuredClone(input), answeredQuestion: question?.id });
        this.changed(id);
        return accepted;
      }).finally(() => {
        if (!fusion) return;
        fusion.starting = false;
        dispatchQueueChanged('codex');
      });
    }, writerOptions);
  }

  async readChat(id) {
    if (this.writers.has(id)) return this.chat(id);
    await this.client.connect();
    const thread = await this.readNativeThread(id);
    return this.chat(id, 60, thread);
  }

  async readChildren(parent, item) {
    if (!parent.turns.some(turn => turn.items.includes(item))
        || item.type === 'collabAgentToolCall' && item.senderThreadId !== parent.id)
      throw new Error('子 Agent 工具不属于当前会话');
    const cache = this.childChats.get(parent.id) || new Map();
    this.childChats.set(parent.id, cache);
    await Promise.all([...new Set(codexChildThreadIds(item))].map(async id => {
      cache.delete(id);
      const thread = await this.readNativeThread(id);
      if (thread.id !== id || thread.parentThreadId !== parent.id
        || parent.projectId && thread.projectId !== parent.projectId) return;
      // Archiving/closing the parent while the read is pending must not restore its cache.
      if (this.childChats.get(parent.id) === cache) cache.set(id, { ...this.chat(id, 60, thread), imageRoot: localFilePath(thread.cwd) });
    }));
  }

  chat(id, limit = 60, thread = this.threads.get(id), tools = null) {
    const turn = thread.disconnected ? null : busyTurn(thread), latest = thread.turns.at(-1), items = [];
    const all = thread.turns.flatMap(row => {
      const last = row.status === 'completed' && row.items.findLast(item => item.type === 'agentMessage'
        && (item.text?.trim() || nativeImageSources(item).length));
      const plan = this.statistics.get(id)?.[row.id]?.plan || [];
      return [...row.items, ...(plan.length ? [{ type: 'todo-list', id: row.id + ':tasks', plan }] : [])].map(item => ({ item, turn: row, finalReply: item === last }));
    }).filter(({ item }) => item.type === 'reasoning' ? !!reasoningText(item).trim()
      : item.type === 'agentMessage' ? !!item.text?.trim() || !!nativeImageSources(item).length || item.delivery === 'async' && !!item.questions?.length
      : item.type === 'plan' ? !!item.text?.trim() : chatTypes.has(item.type));
    const start = Math.max(0, all.length - limit);
    const firstTurn = all[start]?.turn;
    const opening = [];
    for (let i = start - 1; i >= 0 && all[i].turn === firstTurn; i--)
      if (all[i].item.type === 'userMessage') opening.unshift(all[i]);
    for (const { item, turn: owner, finalReply } of [...opening, ...all.slice(start)]) {
      const base = { i: item.id, order: owner.startedAt * 1000 || thread.createdAt * 1000 };
      if (item.type === 'userMessage') {
        const images = item.content.filter(part => part.type === 'image').map(part => part.url).filter(Boolean);
        items.push({ ...base, ...(item.clientId ? { i: `${id}:user-message:${item.clientId}`, nativeIds: [item.id, item.clientId] } : {}),
          k: 'human', t: textInput(item.content), sentAt: base.order, ...(images.length ? { images } : {}) });
      } else if (item.type === 'agentMessage' || item.type === 'plan') {
        const messageImages = item.type === 'agentMessage' ? mergeImageSources(nativeImageSources(item), markdownImageSources(item.text)) : [];
        const reply = { ...base, k: 'assistant', bodyFormat: 'markdown', t: item.text || '',
          ...(item.type === 'agentMessage' && item.delivery === 'async' && { delivery: item.delivery, questions: item.questions }),
          ...(messageImages.length ? { images: messageImages, imageSources: [] } : {}) };
        if (finalReply) {
          reply.b = ['Copy message', 'Fork chat from here'];
          reply.btnItem = owner.id;
          reply.actions = ['copy', 'fork'];
          if (owner.items.some(isCompletedFileChange)) {
            reply.b.push('View changes');
            reply.actions.push('view-changes');
          }
        }
        items.push(reply);
      } else if (item.type === 'todo-list') {
        items.push({ ...base, k: 'tasks', total: item.plan.length,
          done: item.plan.filter(step => step.status === 'completed').length,
          items: item.plan.map(step => ({ t: step.step, status: step.status === 'completed' ? 'done' : step.status })) });
      } else if (item.type === 'reasoning') {
        const text = reasoningText(item);
        if (text) items.push({ ...base, k: 'thinking', t: '思考\n' + text, live: !thread.disconnected && owner.status === 'inProgress' });
      } else if (item.type === 'imageGeneration') {
        const images = generatedImageSources(item);
        items.push({ ...base, k: images.length ? 'assistant' : 'notice', t: images.length ? '' : item.failure ? '图片生成失败：' + item.failure.type
          : item.status === 'completed' ? '图片生成完成' : item.status === 'failed' ? '图片生成失败' : '正在生成图片',
          ...(images.length ? { images, imageSources: images } : {}), live: item.status === 'inProgress' });
      } else if (item.type === 'imageView') {
        const images = nativeImageSources(item, true);
        if (images.length) items.push({ ...base, k: 'assistant', t: '', images, imageSources: images });
      }
      else if (item.type === 'contextCompaction') items.push({ ...base, k: 'notice', kind: 'compaction',
        t: `${owner.status === 'inProgress' ? '正在' : owner.status === 'completed' ? '已完成' : '已中断'}${item.source === 'auto' || item.source === 'automatic' ? '自动' : ''}压缩上下文`, live: owner.status === 'inProgress' });
      else if (item.type === 'commandExecution') items.push({ ...base, k: 'tool', src: 'codex', kind: 'command', t: item.command.slice(0, 240),
        ...(!tools || tools.has(item.id) || item.status === 'inProgress' ? { cmd: item.command, output: item.aggregatedOutput || '' } : {}),
        status: item.status, exitCode: item.exitCode });
      else if (item.type === 'fileChange') {
        const details = !tools || tools.has(item.id);
        const diff = details ? codexFileDiff(item.changes) : null;
        items.push({ ...base, k: 'tool', src: 'codex', kind: 'edit', t: item.changes.map(row => row.path).join(', ').slice(0, 240), f: item.changes[0]?.path,
          ...(details ? diff : {}), status: item.status });
      } else if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') {
        const details = !tools || tools.has(item.id);
        const childIds = codexChildThreadIds(item), status = item.status || item.kind;
        items.push({ ...base, k: 'tool', src: 'codex', kind: 'other', t: `${item.tool || '子 Agent'} · ${status}`, status,
          ...(childIds.length ? { childId: childIds[0] } : {}),
          ...(details ? { output: item.agentsStates ? JSON.stringify(item.agentsStates) : '', children: childIds.filter(child => this.childChats.get(id)?.has(child)).map(child => ({
            id: child, title: item.agentsStates?.[child]?.nickname || child, items: this.childChats.get(id).get(child).items,
          })) } : {}) });
      } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
        const result = item.result || item.contentItems || item.error || '';
        const images = item.status === 'failed' || item.success === false ? [] : nativeImageSources(result, imageTool.test(item.tool));
        const provider = item.server || item.namespace;
        items.push({ ...base, k: 'tool', src: 'codex', kind: 'command', t: [provider, item.tool].filter(Boolean).join(' · ').slice(0, 240),
          ...(provider && item.tool ? { toolServer: provider, tool: item.tool } : {}),
          ...(!tools || tools.has(item.id) || item.status === 'inProgress' ? { output: toolOutputText(result, images) } : {}), status: item.status,
          ...(images.length ? { images, imageSources: [] } : {}) });
      }
    }
    if (tools) for (const item of items) if (item.k === 'tool') { item.lazy = true; item.details = tools.has(item.i) || item.status === 'inProgress'; }
    if (thread.disconnected) items.push({ i: id + ':disconnected', k: 'notice', t: 'Codex 后台中断，结果待核对：' + thread.disconnected });
    if (!thread.disconnected && (latest?.error || thread.error)) items.push({ i: id + ':error', k: 'notice', t: latest?.error?.message || thread.error,
      ...(capacityFailure(latest) ? { kind: 'capacity', b: ['重试'], btnItem: latest.id, actions: ['capacity-retry'] } : {}) });
    const settings = thread.settings || {}, statistics = this.statistics.get(id) || {}, current = latest && statistics[latest.id];
    const usageTurn = thread.turns.findLast(turn => statistics[turn.id]?.usage), usage = usageTurn && statistics[usageTurn.id].usage;
    const previous = thread.turns.at(-2), baseline = previous ? statistics[previous.id]?.usage?.total : {};
    const tokens = current?.usage && baseline ? Object.fromEntries(Object.entries(current.usage.total)
      .map(([key, value]) => [key, value - (baseline[key] || 0)])) : null;
    const durationMs = latest?.durationMs ?? (latest?.startedAt ? ((latest.completedAt || Date.now() / 1000) - latest.startedAt) * 1000 : null);
    const requests = this.requestRows(id);
    const asyncQuestion = this.asyncQuestion(id, thread);
    if (asyncQuestion) requests.push(asyncQuestion);
    const question = requests.find(row => row.kind === 'question');
    const task = items.findLast(item => item.k === 'tasks');
    const changes = changeSummary(thread.turns);
    return { thread: id, title: thread.name || this.records.get(id)?.title || thread.preview, items, busy: !!turn,
      tasks: task ? { done: task.done, total: task.total, current: task.items.find(item => item.status === 'in_progress')?.t || '' } : null,
      run: latest ? { id: latest.id, status: turn ? 'running' : latest.status === 'interrupted' && !(latest.completedAt > 0)
        ? 'unknown' : ({ inProgress: 'unknown', interrupted: 'stopped', failed: 'error' }[latest.status] || latest.status),
        startedAt: latest.startedAt * 1000, completedAt: latest.completedAt * 1000 } : null,
      model: settings.model || thread.model || '', effort: settings.effort ?? settings.reasoningEffort ?? thread.reasoningEffort,
      permission: settings.approvalsReviewer === 'auto_review' || IS_WIN && settings.approvalsReviewer === 'guardian_subagent' ? 'Approve for me' : settings.sandboxPolicy?.type === 'dangerFullAccess' ? 'Full access' : 'Ask for approval',
      context: usage ? { used: usage.last.totalTokens, max: usage.modelContextWindow, pct: usage.modelContextWindow ? usage.last.totalTokens / usage.modelContextWindow * 100 : null } : null,
      queued: (this.queues.get(id) || []).map(row => ({ id: row.id, t: textInput(row.input), src: 'codex', messageId: `${id}:user-message:${row.clientUserMessageId}` })),
      questions: { codex: true, requests }, global: [], subagents: [], changed: changes.count, changes,
      waiting: question ? 'q:' : requests.length ? 'approval' : '', waitingText: (question || requests[0])?.text || '',
      codex: { plan: settings.collaborationMode?.mode === 'plan', follow: 'queue', actions: true,
        ...(this.goals.has(id) ? { goal: this.goals.get(id)?.status || '' } : {}) },
      generation: latest?.startedAt ? { start: latest.startedAt * 1000, end: turn || thread.disconnected ? null : latest.completedAt * 1000 || null } : null,
      performance: latest ? { source: 'codex', runId: latest.id, busy: !!turn, model: current?.model || '',
        unit: 'tokens', counter: current?.usage?.total?.outputTokens ?? null,
        durationMs, rate: tokens && durationMs > 0 ? tokens.outputTokens / (durationMs / 1000) : null,
        tokens: tokens ? { input: tokens.inputTokens, output: tokens.outputTokens, reasoning: tokens.reasoningOutputTokens, cacheRead: tokens.cachedInputTokens, cacheWrite: tokens.cacheWriteInputTokens } : null } : null,
      windowed: true, earlier: all.length > limit,
    };
  }

  forget(id) {
    const fusion = this.fusionProfiles.get(id);
    if (fusion) {
      fusion.starting = false;
      dispatchQueueChanged('codex');
    }
    this.queueContinuations.delete(id);
    this.losePhoneTools(id, new Error('Codex 手机会话已归档'));
    this.manualCompactions.delete(id);
    this.childChats.delete(id);
    for (const children of this.childChats.values()) children.delete(id);
    this.archivedThreads.add(id);
    this.directoryRevision++;
    this.directoryAt = 0;
    this.managedThreads.delete(id);
    this.observedTurns.delete(id);
    this.records.delete(id); this.threads.delete(id); this.queues.delete(id); this.goals.delete(id); this.drafts.delete(id); this.draftTimes.delete(id); this.nativeDrafts.delete(id); this.statistics.delete(id);
    this.writers.delete(id);
    this.retryAttempts.delete(id);
    for (const [key, request] of this.requests) if (request.params.threadId === id) this.requests.delete(key);
    for (const [owner, settings] of this.retrySettings) if (settings.id === id) this.retrySettings.delete(owner);
    this.emit('catalogChanged', id);
  }
  async manage(id, action, name, options) {
    if (!['rename', 'archive'].includes(action)) throw new Error('不支持的 Codex 会话操作');
    return this.runCommand(id, async () => {
      if (action === 'archive') return this.withWriter(id, async () => {
        await this.client.request('thread/archive', { threadId: id });
        this.forget(id);
        this.changed(id);
      }, options);
      return this.renameInsideCommand(id, name, options);
    });
  }
  async renameInsideCommand(id, name, options) {
    name = name.trim();
    if (!this.hasWriter(id)) return this.withWriter(id, () => this.renameInsideCommand(id, name), options);
    if (options?.resumeProject && !samePath(this.threads.get(id)?.cwd, options.resumeProject))
      throw new Error('Codex 原生会话项目已变化，请重新选择项目');
    await this.client.connect();
    await this.client.request('thread/name/set', { threadId: id, name });
    const { thread } = await this.client.request('thread/read', { threadId: id, includeTurns: false });
    if (thread?.id !== id || thread.name !== name) throw new Error('Codex 尚未确认会话名称');
    const record = this.metadata.get(id), loaded = this.threads.get(id);
    if (record) delete record.untitled;
    if (loaded) loaded.name = thread.name;
    this.remember(loaded || { ...thread, settings: record?.settings });
    this.changed(id);
    return thread.name;
  }
  states(threadId) {
    const ids = threadId ? (this.threads.has(threadId) ? [threadId] : []) : [...this.threads.keys()];
    return ids.filter(id => !this.childParents.has(id)).map(id => {
      const thread = this.threads.get(id), chat = this.chat(id);
      return { thread: id, title: chat.title, busy: chat.busy, waiting: chat.waiting, waitingText: chat.waitingText,
        observedAt: thread.observedAt || 0, statusKnown: !thread.disconnected && (chat.run ? chat.run.status !== 'unknown' : ['active', 'idle'].includes(thread.status?.type)),
        statusUnloaded: !thread.disconnected && !chat.run && !chat.waiting && thread.status?.type === 'notLoaded',
        waitingKind: chat.waiting === 'q:' ? 'question' : '',
        last: chat.items.findLast(item => item.k === 'assistant')?.t || '', generation: chat.generation,
        runId: chat.run?.id || '', run: chat.run, tasks: chat.tasks };
    });
  }
  close() { this.client.close(); }
}

const codexSocket = process.platform === 'linux' ? path.join(DATA_DIR, 'codex-native', 'app.sock') : undefined;
export const codexBackend = new CodexState({ client: new CodexClient({ socket: codexSocket }) });

// Before the Fusion observer records an attempt, the backend owns admission.
registerDispatchActivity('fusion-backend', app => app && app !== 'codex' ? [] : [...codexBackend.fusionProfiles]
  .flatMap(([threadId, binding]) => {
    const { starting, startedAt, owner, pool, observedAt, revision, active } = binding;
    const thread = codexBackend.threads.get(threadId);
    const turn = busyTurn(thread);
    if (!starting && (!turn || thread.disconnected || revision === thread.revision && active === false)) return [];
    return [{ id: threadId, app: 'codex', owner, pool, threadId, project: thread?.cwd,
      status: starting ? 'submitting' : 'running', boundAt: startedAt,
      nativeTurnId: turn?.id, connectionGeneration: codexBackend.client.generation,
      nativeObservedAt: Math.max(observedAt || 0, thread?.observedAt || 0) || undefined }];
  }), async hint => {
  if (!hint?.occupancy) return;
  const generation = codexBackend.client.generation;
  await Promise.allSettled([...codexBackend.fusionProfiles].map(async ([id, binding]) => {
    const thread = codexBackend.threads.get(id), turn = busyTurn(thread);
    if (!turn || thread.disconnected || !codexBackend.client.ready) return;
    const revision = thread.revision;
    const fresh = await codexBackend.readNativeThread(id, AbortSignal.timeout(8000));
    if (!codexBackend.client.ready || generation !== codexBackend.client.generation
        || codexBackend.fusionProfiles.get(id) !== binding || thread.revision !== revision
        || fresh.id !== id || !samePath(fresh.cwd, thread.cwd)) return;
    const active = fresh.turns.some(value => value.id === turn.id && value.status === 'inProgress');
    if (!active && !['idle', 'notLoaded', 'active'].includes(fresh.status?.type)) return;
    Object.assign(binding, { revision, active, observedAt: Date.now() });
    if (!active) dispatchQueueChanged('codex');
  }));
});
