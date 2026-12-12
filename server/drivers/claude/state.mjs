import { closeClaudeQuery as closeQuery, nativeClaudeQuery } from './sdk-query.mjs';
import { claudeQuotaIdentity } from './quota.mjs';
import { timing } from '../../task-timing.mjs';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { insidePath } from '../../../lib/platform.mjs';
import { setImmediate as nextTick } from 'node:timers/promises';
import { diagnosticEvent } from '../../agent/task-diagnostics.mjs';
import { TaskAdapterError } from '../../agent/task-adapter.mjs';
import { claudeProfileReason, cliOption, loadClaudeSdk, readClaudeAgents, readClaudeAuthStatus, readClaudeCliVersion, openClaudeMetadataQuery } from './sdk.mjs';
import { claudeSdkCompatibility } from './compatibility.mjs';
import { authenticationMessage, CLAUDE_AUTH_FAILURE, contentText, matchesPrompt, matchesUser, questionAnswers, requestSnapshot, terminalState, UUID } from './protocol.mjs';
import { claudeReceipts } from './receipts.mjs';
import { transcriptRow } from './transcript.mjs';
import { NATIVE_MODE } from './settings.mjs';

const FOREIGN_WRITE_MS = timing('claude_foreign_write');
const MAX_FINISHED = 128;
const METADATA_MS = 10 * 60 * 1000;
const METADATA_TIMEOUT_MS = timing('claude_metadata');
const denial = message => ({ behavior: 'deny', message });
async function requireControllerTools(query, controller) {
  let timer;
  try {
    await Promise.race([(async () => {
      await query.initializationResult();
      const servers = typeof query.mcpServerStatus === 'function' ? await query.mcpServerStatus() : [];
      const server = servers.find(row => row.name === 'ra-fusion');
      if (server?.status === 'connected' && (!server.source || server.source === 'sdk')
          && controller.names.every(name => server.tools?.some(tool => tool.name === name
            || tool.name === 'mcp__ra-fusion__' + name))) return;
      const reason = typeof server?.error === 'string' && server.error.match(/\b(?:ECONNREFUSED|ETIMEDOUT|EACCES|ENOENT)\b/)?.[0];
      throw new Error('Claude Fusion ra-fusion 工具未就绪（' + (reason || server?.status || '原生工具目录缺失') + '）');
    })(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Claude Fusion ra-fusion 工具初始化超时')), METADATA_TIMEOUT_MS);
    })]);
  } finally { clearTimeout(timer); }
}
export const sameClaudeConversation = (a, b) => a.app === b.app && a.transportId === b.transportId
  && a.projectPath === b.projectPath && a.threadId === b.threadId;
const sameBinding = (a, b) => a.deviceId === b.deviceId && sameClaudeConversation(a, b);
const turnKey = (id, messageId) => JSON.stringify([id, messageId]);
const validId = id => typeof id === 'string' && UUID.test(id);
// Native Claude CLI marks an in-flight tool interrupt with this correction.
// A generic tool error or refusal before execution carries no such proof.
const interruptedTool = block => block.type === 'tool_result' && block.is_error === true
  && typeof block.content === 'string' && block.content.startsWith("The user doesn't want to proceed with this tool use. ")
  && block.content.includes('Correction to the text above: this call was stopped while running, not refused before it ran.');
const recentWrite = (info, now) => info && now - info.lastModified < FOREIGN_WRITE_MS;

async function legacySessionOwner(sessionId) {
  const config = process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude');
  if (!path.isAbsolute(config)) return 'unknown';
  const directory = path.join(config, 'sessions');
  const files = await fs.readdir(directory).catch(() => null);
  if (!files) return 'unknown';
  let state = 'clear';
  for (const filename of files) {
    if (!/^[1-9]\d*\.json$/.test(filename)) continue;
    const pid = Number(filename.slice(0, -5));
    if (!Number.isSafeInteger(pid)) {
      state = 'unknown';
      continue;
    }
    try { process.kill(pid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') continue;
      if (error.code !== 'EPERM') {
        state = 'unknown';
        continue;
      }
    }
    const row = await fs.readFile(path.join(directory, filename), 'utf8').then(JSON.parse).catch(() => null);
    if (!row || row.pid !== pid || !validId(row.sessionId)) {
      state = 'unknown';
      continue;
    }
    if (row.sessionId === sessionId) return 'busy';
  }
  return state;
}

export async function claudeDirectory(value) {
  if (typeof value === 'string' && path.isAbsolute(value)) {
    const root = await fs.realpath(value).catch(() => '');
    if (root && (await fs.stat(root).catch(() => null))?.isDirectory()) return root;
  }
  throw new TaskAdapterError('binding_mismatch', 'native_project_context_mismatch');
}

export async function ordinaryProjectEdit(root, name, input, options) {
  const file = input?.file_path;
  if (!['Write', 'Edit'].includes(name) || typeof file !== 'string' || !path.isAbsolute(file)
      || file.includes('\0') || options?.defaultToNo || options?.blockedPath || options?.agentID
      || (process.platform === 'win32' && file.slice(2).includes(':'))) return false;
  const relative = path.relative(root, file);
  if (!relative || !insidePath(root, file) || path.normalize(file) !== file) return false;
  const parts = relative.split(path.sep);
  if (parts.some(part => part.startsWith('.'))) return false;
  try {
    if (await fs.realpath(root) !== root) return false;
    let directory = root;
    for (const [index, part] of parts.entries()) {
      directory = path.join(directory, part);
      const leaf = index === parts.length - 1;
      const info = await fs.lstat(directory).catch(error => {
        if (leaf && name === 'Write' && error.code === 'ENOENT') return null;
        throw error;
      });
      if (info && (info.isSymbolicLink() || (leaf ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()))) return false;
    }
    return true;
  } catch { return false; }
}

export function observeClaudeNativeAgentFrame(agents, spawnTools, frame, parentAssistant) {
  if (parentAssistant) {
    for (const block of frame.message?.content ?? [])
      if (block.type === 'tool_use' && ['Agent', 'Task'].includes(block.name)) spawnTools.add(block.id);
    return false;
  }
  if (frame.type !== 'system' || !frame.task_id) return false;
  const previous = agents.get(frame.task_id);
  if (frame.subtype === 'task_started' && !frame.skip_transcript
      && (frame.task_type === 'local_agent' || !frame.task_type && frame.subagent_type)
      && (spawnTools.has(frame.tool_use_id) || agents.has(frame.parent_task_id))) {
    if (previous && (!frame.run_id || previous.run_id && frame.run_id <= previous.run_id)) return false;
    agents.set(frame.task_id, { task_id: frame.task_id, item_id: frame.tool_use_id,
      parent_task_id: frame.parent_task_id, agent_type: frame.subagent_type, run_id: frame.run_id, status: 'running' });
    return true;
  }
  if (frame.subtype !== 'task_notification' || !previous || previous.run_id !== frame.run_id
      || !['completed', 'failed', 'stopped'].includes(frame.status)) return false;
  previous.status = frame.status;
  return true;
}

class ClaudeTurn {
  constructor(binding, { requestId, messageId, taskId, prompt, content, model, effort, mode, fast, sessionDefaultModel, changed, viewed }) {
    Object.assign(this, { binding, requestId, messageId, taskId, prompt, fast, changed, viewed });
    this.content = content || prompt;
    this.model = model || '';
    this.submittedSettings = { model: model || null, effort: effort || null, fast: fast ?? null };
    this.sessionDefaultModel = sessionDefaultModel || null;
    this.mode = mode;
    this.startedAt = Date.now();
    // Display state for an open conversation; receipts never read it.
    this.live = [];
    this.chars = 0;
    this.acceptance = Promise.withResolvers();
    this.inputChanged = Promise.withResolvers();
    this.inputClosed = false;
    this.requests = new Map();
    this.transcriptIds = new Map();
    this.output = '';
    this.partial = '';
  }

  async *input() {
    if (this.finished) return;
    this.yielded = true;
    yield { type: 'user', uuid: this.messageId, session_id: this.binding.threadId, parent_tool_use_id: null,
      message: { role: 'user', content: this.content } };
    while (!this.inputClosed) {
      const followup = this.followup;
      if (followup && !followup.yielded) {
        followup.yielded = true;
        yield { type: 'user', uuid: followup.id, session_id: this.binding.threadId, parent_tool_use_id: null,
          priority: 'next', origin: { kind: 'human' }, message: { role: 'user', content: followup.text } };
      } else {
        await this.inputChanged.promise;
        this.inputChanged = Promise.withResolvers();
      }
    }
  }

  closeInput() {
    this.inputClosed = true;
    this.inputChanged.resolve();
  }

  accept(source) {
    if (this.accepted || this.finished) return;
    this.accepted = source;
    this.acceptance.resolve(true);
    this.changed(this);
  }

  apply(frame) {
    if (this.finished || frame.session_id !== this.binding.threadId) return;
    this.display(frame);
    if (this.yielded && frame.type === 'active_goal' && (frame.value === null || typeof frame.value?.condition === 'string'))
      this.nativeGoal = frame.value === null ? null : { condition: frame.value.condition.slice(0, 16000),
        iterations: Number.isSafeInteger(frame.value.iterations) ? frame.value.iterations : null };
    if (this.yielded && frame.type === 'rate_limit_event' && frame.rate_limit_info) {
      const { status, resetsAt, utilization, rateLimitType } = frame.rate_limit_info;
      const event = this.rateLimit = { status, resetsAt, utilization, rateLimitType, observedAt: Date.now() };
      if (typeof this.query?.accountInfo === 'function')
        this.query.accountInfo().then(info => {
          Object.defineProperty(event, 'quotaIdentity', { value: claudeQuotaIdentity(info) });
        }, () => {});

    }
    if (frame.type === 'system' && frame.subtype === 'init') {
      this.capabilities = new Set(Array.isArray(frame.capabilities) ? frame.capabilities : []);
      this.cliVersion = frame.claude_code_version;
    }
    if (frame.type === 'result' && !this.accepted && frame.startup_failure_reason === 'session_held_by_background') {
      this.finish({ state: 'unknown', reason: 'session_busy_or_waiting' });
      return;
    }
    const ids = frame.user_message_uuids, tail = this.followup;
    const joined = tail?.yielded && !tail.done && !frame.parent_tool_use_id && !frame.parent_agent_id && !frame.agent_id
      && Array.isArray(ids) && ids.length === 2 && ids.includes(this.messageId) && ids.includes(tail.id)
      && (!frame.user_message_uuid || ids.includes(frame.user_message_uuid));
    const exact = joined || matchesPrompt(frame, this.binding.threadId, this.messageId);
    if (this.nativeAgents && this.yielded) {
      const parentAssistant = frame.type === 'assistant' && !frame.parent_tool_use_id && !frame.parent_agent_id && !frame.agent_id
        && (exact || this.firstAssistantId && frame.user_message_uuid === undefined && frame.user_message_uuids === undefined);
      if (observeClaudeNativeAgentFrame(this.nativeAgents, this.nativeAgentTools, frame, parentAssistant)) this.changed(this);
    }
    const failedResult = frame.type === 'result' && (terminalState(frame) === 'failed' || frame.startup_failure_reason);
    const unstamped = frame.user_message_uuid == null && (ids == null || Array.isArray(ids) && !ids.length);
    if (!frame.parent_tool_use_id && !frame.parent_agent_id && !frame.agent_id
        && (!frame.session_id || frame.session_id === this.binding.threadId)
        && (this.yielded || failedResult && frame.startup_failure_reason) && (exact || unstamped && !tail?.yielded)) {
      const auth = frame.type === 'assistant' ? authenticationMessage(frame, { assistant: true })
        : failedResult ? authenticationMessage(frame) : '';
      if (auth) {
        if (joined) {
          tail.done = true;
          tail.update({ state: 'FAILED', disposition: 'same_turn', native_turn_id: this.messageId,
            native_message_id: tail.id, ...(validId(frame.uuid) && { native_result_id: frame.uuid }) });
        }
        this.failAuthentication(auth, frame.type === 'result' && validId(frame.uuid) ? frame.uuid : undefined);
        return;
      }
    }
    if (/^\/goal(?:\s|$)/i.test(this.prompt.trim()) && this.yielded && frame.type === 'system'
        && frame.subtype === 'local_command_output' && typeof frame.content === 'string')
      this.localOutput = frame.content.slice(0, 16000);
    if (this.yielded && (frame.isReplay === true && matchesUser(frame, this.binding.threadId, this.messageId)
        || exact && validId(frame.uuid) && (frame.type === 'assistant' || frame.type === 'result')))
      this.accept('sdk_stream');
    if (!this.yielded || frame.parent_tool_use_id || frame.parent_agent_id || frame.agent_id) return;
    if (frame.type === 'user' && !frame.isReplay && validId(frame.uuid) && Array.isArray(frame.message?.content)
        && (exact || unstamped && !tail?.yielded)) {
      const blocks = frame.message.content;
      const tools = this.cancelRequested && this.accepted && !tail?.yielded ? this.unfinishedApprovedTools() : [];
      for (const block of blocks)
        if (block.type === 'tool_result') this.confirmRequest(block.tool_use_id, { nativeResultId: frame.uuid },
          { rejected: block.is_error === true });
      if (tools.length && tools.every(request => blocks.some(block => interruptedTool(block)
          && block.tool_use_id === request.snapshot.native.toolUseId))) {
        this.recordCancellation({ state: 'cancelled', resultId: frame.uuid, terminalReason: 'native_tool_interrupted' });
      }
    }
    if (frame.type === 'tool_progress' && validId(frame.uuid) &&
        Number.isFinite(frame.elapsed_time_seconds) && frame.elapsed_time_seconds >= 0 &&
        (exact || unstamped && !tail?.yielded)) {
      this.confirmRequest(frame.tool_use_id, { nativeProgressId: frame.uuid }, { toolName: frame.tool_name });
    }
    if (frame.type === 'assistant' && validId(frame.uuid)) {
      if ((exact || unstamped && this.firstAssistantId && !tail?.yielded) && frame.message?.model !== '<synthetic>'
          && !frame.error && contentText(frame.message?.content).trim()) {
        const [request, ...other] = this.unfinishedApprovedTools();
        if (request?.sdkAnswered && !other.length && frame.uuid !== request.assistantId
            && (!frame.message.id || frame.message.id !== request.assistantMessageId)) {
          this.recordApprovalEvidence(request, { nativeAssistantId: frame.uuid });
        }
      }
      // The SDK only stamps the first assistant frame. Later blocks are on
      // this query's stream and must still match their own persisted UUIDs.
      if (exact) this.firstAssistantId ??= frame.uuid;
      if (this.firstAssistantId && (exact || frame.user_message_uuid === undefined && frame.user_message_uuids === undefined)) {
        this.lastAssistantId = frame.uuid;
        this.assistantMessageId = frame.message?.id;
        this.transcriptIds.set(frame.uuid, 'assistant');
        const nativeModel = frame.message?.model;
        if (!frame.error && typeof nativeModel === 'string' && /^claude-[a-z0-9.-]{1,150}$/i.test(nativeModel))
          this.modelEvidence = { actual_model: nativeModel, source: 'claude_agent_sdk_assistant',
            assistant_uuid: frame.uuid, session_default_model: this.sessionDefaultModel,
            submitted_settings: this.submittedSettings };
      }
    } else if (frame.type === 'user' && !frame.isReplay && validId(frame.uuid)
        && Array.isArray(frame.message?.content) && frame.message.content.length
        && frame.message.content.every(block => block.type === 'tool_result')) {
      this.transcriptIds.set(frame.uuid, 'user');
    }
    if (frame.type === 'assistant' && exact) {
      const text = contentText(frame.message?.content);
      if (text) this.output = (this.output ? this.output + '\n' + text : text).slice(-16000);
      this.partial = '';
      this.changed(this);
    } else if (frame.type === 'stream_event') {
      const event = frame.event;
      if (event?.type === 'message_start') {
        this.partialExact = exact;
        this.partial = '';
      } else if (this.partialExact && (exact || frame.user_message_uuids === undefined && frame.user_message_uuid === undefined)) {
        if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
          this.partial = (this.partial + event.delta.text).slice(-16000);
          this.changed(this);
        }
      }
    } else if (frame.type === 'result' && validId(frame.uuid) && (exact
        || this.cancelRequested && this.accepted && unstamped && !tail?.yielded && terminalState(frame) === 'cancelled')) {
      for (const item of frame.permission_denials || [])
        this.confirmRequest(item.tool_use_id, { nativeResultId: frame.uuid }, { rejected: true, denialOnly: true });
      const state = terminalState(frame);
      const output = String(typeof frame.result === 'string' ? frame.result : this.output).slice(0, 16000);
      if (joined) {
        tail.done = true;
        tail.update({ state: state.toUpperCase(), disposition: 'same_turn', native_turn_id: this.messageId,
          native_message_id: tail.id, native_result_id: frame.uuid, user_message_uuids: [...ids] });
      }
      const errors = Array.isArray(frame.errors) ? frame.errors.filter(error => typeof error === 'string').join('\n') : '';
      if (this.cancelRequested && state === 'cancelled')
        this.recordCancellation({ state, resultId: frame.uuid, terminalReason: frame.terminal_reason });
      this.finish({ state, output, resultId: frame.uuid, terminalReason: frame.terminal_reason,
        ...(this.fast === true && ['on', 'off', 'cooldown'].includes(frame.fast_mode_state) && { fastMode: frame.fast_mode_state }),
        ...(this.localOutput && { localOutput: this.localOutput }),
        ...(state === 'failed' && { error: (errors || output || 'Claude native execution failed').slice(0, 2000) }),
        reason: state === 'failed' ? (frame.subtype?.startsWith('error_') ? frame.subtype : 'claude_native_failure')
          : state === 'unknown' ? 'claude_native_result_unclassified' : undefined });
    }
  }

  // What the phone shows while the turn runs. Subagent frames stay out, and
  // nothing here accepts, finishes or confirms the turn.
  display(frame) {
    if (frame.type === 'system') {
      if (frame.subtype === 'init' && frame.model) this.model = frame.model;
      if (['init', 'status'].includes(frame.subtype) && frame.permissionMode) this.mode = frame.permissionMode;
      if (frame.subtype === 'init' && Array.isArray(frame.slash_commands))
        this.commands = { names: frame.slash_commands, terminal: frame.terminal_slash_commands || [] };
      else if (frame.subtype !== 'status') return;
    } else if (!this.yielded || frame.parent_tool_use_id || frame.parent_agent_id || frame.agent_id) return;
    else if (frame.type === 'stream_event') {
      const event = frame.event;
      if (event?.type === 'message_start') this.partialMessage = { id: event.message?.id || '', blocks: [] };
      else if (event?.type === 'content_block_start' && this.partialMessage && Number.isSafeInteger(event.index) && event.index >= 0 && event.index < 1000)
        this.partialMessage.blocks[event.index] = { type: event.content_block?.type, text: event.content_block?.text || event.content_block?.thinking || '' };
      else if (event?.type === 'content_block_delta' && this.partialMessage?.blocks[event.index]) {
        const delta = event.delta?.text ?? event.delta?.thinking ?? '';
        this.partialMessage.blocks[event.index].text += delta;
        this.chars += delta.length;
        this.firstOutputAt ||= Date.now();
      } else if (event?.type === 'message_stop') this.partialMessage = null;
      else return;
    } else if ((frame.type === 'assistant' || frame.type === 'user' && !frame.isReplay) && validId(frame.uuid) && frame.uuid !== this.messageId) {
      this.live.push(transcriptRow(frame, frame.timestamp || Date.now()));
    } else if (frame.type === 'result') {
      this.result = { usage: frame.usage, durationMs: frame.duration_ms, modelUsage: frame.modelUsage,
        nativeCostUsd: frame.total_cost_usd, rateLimit: this.rateLimit };
      this.partialMessage = null;
    } else return;
    this.viewed?.(this);
  }

  failAuthentication(error, resultId) {
    this.finish({ state: 'failed', error, errorCode: CLAUDE_AUTH_FAILURE, reason: CLAUDE_AUTH_FAILURE,
      ...(resultId && { resultId }) });
    this.changed(this);
  }

  finish(result) {
    if (this.finished) return;
    this.finished = this.modelEvidence ? { ...result, modelEvidence: this.modelEvidence } : result;
    this.completedAt = Date.now();
    this.partialMessage = null;
    if (!this.followup || this.followup.done) this.closeInput();
    this.acceptance.resolve(false);
    for (const request of this.requests.values()) {
      request.settle(denial('Claude turn ended'));
      request.confirmation.resolve(null);
    }
  }

  request(name, input, options) {
    if (!this.yielded || this.finished || this.cancelRequested || options?.signal?.aborted)
      return Promise.resolve(denial('Claude request is stale'));
    let snapshot;
    try { snapshot = requestSnapshot(this, name, input, options); }
    catch { return Promise.resolve(denial('Unsupported Claude request shape')); }
    const previous = this.requests.get(snapshot.id);
    if (previous) return previous.snapshot.native.fingerprint === snapshot.native.fingerprint
      ? previous.promise : Promise.resolve(denial('Claude request identity changed'));
    const { promise, resolve } = Promise.withResolvers();
    const request = { snapshot, input, promise, signal: options.signal, confirmation: Promise.withResolvers(),
      assistantId: this.lastAssistantId, assistantMessageId: this.assistantMessageId, settled: false,
      settle: result => {
        if (request.settled) return false;
        request.settled = true;
        options.signal?.removeEventListener('abort', abort);
        resolve(result);
        this.changed(this);
        return true;
      },
    };
    const abort = () => request.settle(denial('Claude request expired'));
    this.requests.set(snapshot.id, request);
    options.signal?.addEventListener('abort', abort, { once: true });
    this.changed(this);
    return promise;
  }

  confirmRequest(toolUseId, evidence, { rejected = false, toolName, denialOnly = false } = {}) {
    if (!toolUseId) return;
    const request = [...this.requests.values()].find(item => item.decision && item.snapshot.native.toolUseId === toolUseId);
    if (!request?.settled || (request.decision === 'reject' ? !rejected : denialOnly || rejected && !request.sdkAnswered)) return;
    if (evidence.nativeProgressId && (request.snapshot.kind !== 'permission' || toolName !== request.snapshot.permission)) return;
    this.recordApprovalEvidence(request, evidence);
  }

  recordApprovalEvidence(request, evidence) {
    if (Object.keys(evidence).every(key => request.receipt?.[key])) return;
    const { id, native } = request.snapshot;
    request.receipt = { requestId: id, toolUseId: native.toolUseId, decision: request.decision, ...request.receipt, ...evidence };
    request.confirmation.resolve(request.receipt);
    this.changed(this);
  }

  unfinishedApprovedTools() {
    return [...this.requests.values()].filter(request => request.settled && request.decision === 'once'
      && request.snapshot.kind === 'permission' && (request.sdkAnswered || request.receipt?.nativeProgressId)
      && !request.receipt?.nativeResultId && !request.receipt?.nativeAssistantId);
  }

  recordCancellation(evidence) {
    if (this.cancellationEvidence) return;
    this.cancellationEvidence = evidence;
    // Publish exact native evidence while the iterator still owns the query.
    this.changed(this);
  }

  snapshot() {
    if (this.cancellationEvidence) return this.cancellationEvidence;
    if (this.finished?.errorCode === CLAUDE_AUTH_FAILURE) return this.finished;
    if (this.released) return this.finished.state === 'cancelled' && !this.cancelReceipt
      ? { ...this.finished, state: 'unknown', reason: 'native_cancel_receipt_unconfirmed' } : this.finished;
    if (!this.accepted) return { state: 'unknown', reason: 'native_receipt_pending' };
    const pending = [...this.requests.values()].find(request => !request.settled)?.snapshot;
    return { state: pending ? 'waiting' : 'running', pending, output: (this.output + '\n' + this.partial).trim().slice(-16000) };
  }
}

export class ClaudeState {
  #active = new Map();
  #mutating = new Set();
  #finished = new Map();
  #lastMessage = new Map();
  #listeners = new Set();
  #viewers = new Set();
  #metadata = new Map();
  #auth = null;
  #cliVersion = null;
  #compatibility = claudeSdkCompatibility();
  #settingsProbes = new Map();
  #contextLimits = new Map();

  constructor({ loadSdk = loadClaudeSdk, executable = cliOption, readAgents = readClaudeAgents,
    readAuth = readClaudeAuthStatus, readVersion = readClaudeCliVersion, receipts = claudeReceipts,
    now = Date.now } = {}) {
    this.loadSdk = loadSdk;
    this.executable = executable;
    this.readAgents = readAgents;
    this.readAuth = readAuth;
    this.readVersion = readVersion;
    this.receipts = receipts;
    this.now = now;
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  // Display updates are separate from the receipt signals used by task owners.
  watchView(listener) {
    this.#viewers.add(listener);
    return () => this.#viewers.delete(listener);
  }

  #view(turn) {
    for (const listener of this.#viewers) {
      try { listener(turn.binding); }
      catch { /* A view cannot change the outcome of an SDK action. */ }
    }
  }

  close() {
    for (const turn of this.#active.values()) {
      turn.finish({ state: 'unknown', reason: 'claude_relay_shutdown_without_exact_result' });
      try { turn.query?.close(); } catch {}
    }
  }

  #emit(turn, terminal = !!turn.cancellationEvidence || turn.finished?.errorCode === CLAUDE_AUTH_FAILURE) {
    for (const listener of this.#listeners) {
      try { listener(turn.binding, turn.messageId, terminal); }
      catch { /* A listener cannot change the outcome of an SDK action. */ }
    }
    this.#view(turn);
  }

  async available() {
    const report = await this.loadSdk();
    if (!report.sdk) return report;
    const reason = await claudeProfileReason();
    if (reason) return { reason };
    const executable = await this.executable(report);
    return { ...report, executable };
  }

  async probe() {
    const report = await this.available();
    const launcher = report.executable?.pathToClaudeCodeExecutable;
    if (!launcher || report.executable.reason) {
      this.#compatibility.runtime(report, null);
      return { ...report, compatibility: this.#compatibility.snapshot() };
    }
    if (this.#cliVersion?.launcher !== launcher) {
      if (this.#cliVersion) this.#compatibility = claudeSdkCompatibility();
      this.#cliVersion = { launcher, pending: Promise.resolve().then(() => this.readVersion(launcher)).catch(() => null) };
    }
    const profile = process.env.CLAUDE_CONFIG_DIR;
    if (this.#auth?.launcher !== launcher || this.#auth.profile !== profile || this.now() - this.#auth.at >= timing('claude_auth_age')) {
      this.#auth = { launcher, profile, at: this.now(), pending: Promise.resolve().then(() => this.readAuth(launcher))
        .catch(() => ({ state: 'unknown' })) };
    }
    const probe = this.#compatibility;
    const [auth, cli] = await Promise.all([this.#auth.pending, this.#cliVersion.pending]);
    probe.runtime(report, cli);
    return { ...report, auth, compatibility: probe.snapshot() };
  }

  async sdk() {
    const report = await this.available();
    if (!report.sdk) throw new TaskAdapterError('temporarily_unavailable', report.reason || 'claude_sdk_unavailable');
    if (report.executable.protected && report.executable.reason)
      throw new TaskAdapterError('temporarily_unavailable', report.executable.reason);
    return report;
  }

  async runtime() {
    const report = await this.sdk();
    if (report.executable.reason) throw new TaskAdapterError('temporarily_unavailable', report.executable.reason);
    return report;
  }

  async catalog(directory) {
    const { sdk } = await this.sdk();
    const root = directory ? await claudeDirectory(directory) : undefined;
    const sessions = await sdk.listSessions(root ? { dir: root, includeWorktrees: false } : {});
    const rows = new Map();
    for (const row of sessions) {
      if (!validId(row.sessionId) || row.archived) continue;
      const cwd = await claudeDirectory(row.cwd).catch(() => null);
      if (!cwd || root && cwd !== root) continue;
      rows.set(JSON.stringify([cwd, row.sessionId]), { ...row, cwd });
    }
    return [...rows.values()];
  }

  async list(directory) {
    const { executable } = await this.sdk();
    const root = directory ? await claudeDirectory(directory) : undefined;
    const catalog = await this.catalog(root);
    if (!catalog.length) return catalog;
    const native = await this.readAgents(executable.pathToClaudeCodeExecutable, root || homedir());
    if (native.state !== 'ready') return catalog;
    const active = new Set(native.rows.map(row => row.sessionId).filter(validId));
    return catalog.map(row => ({ ...row, nativeBusy: active.has(row.sessionId) }));
  }

  async info(binding, { newSession = false, allowArchived = false } = {}) {
    const { sdk } = await this.sdk();
    const info = await sdk.getSessionInfo(binding.threadId, { dir: binding.projectPath });
    if (!info) {
      if (newSession) return null;
      throw new TaskAdapterError('temporarily_unavailable', 'native_session_missing');
    }
    if (info.sessionId !== binding.threadId || await claudeDirectory(info.cwd) !== binding.projectPath)
      throw new TaskAdapterError('binding_mismatch', 'native_session_directory_mismatch');
    if (info.archived && !allowArchived) throw new TaskAdapterError('temporarily_unavailable', 'native_session_archived');
    return info;
  }

  busy(sessionId) { return this.#active.has(sessionId) || this.#mutating.has(sessionId); }

  viewing(binding) {
    const turn = this.#active.get(binding.threadId);
    return turn && !turn.finished && sameClaudeConversation(binding, turn.binding) ? turn : null;
  }

  // Ordinary conversation controls are shared. Task and Fusion controls have their own bindings.
  interactive(binding) {
    const turn = this.viewing(binding);
    return turn && !turn.taskId && (!turn.fusion || sameBinding(binding, turn.binding)) ? turn : null;
  }

  latest(binding) {
    const turn = this.#lastTurn(binding.threadId);
    return turn?.binding.projectPath === binding.projectPath ? turn : null;
  }

  activeTurns() { return [...this.#active.values()].filter(turn => !turn.finished); }

  get contextLimits() { return this.#contextLimits; }

  // Models and commands come from a process that receives no prompt: it keeps no
  // session, starts no hooks or MCP servers, and is closed after the native reply.
  metadata(directory) {
    const cached = this.#metadata.get(directory);
    if (cached?.value && this.now() - cached.at < METADATA_MS) return Promise.resolve(cached.value);
    if (cached?.pending) return cached.pending;
    const entry = { ...cached, at: this.now() };
    entry.pending = this.#readMetadata(directory).then(value => {
      Object.assign(entry, { value, at: this.now(), pending: null });
      return value;
    }, error => {
      entry.pending = null;
      if (!entry.value) this.#metadata.delete(directory);
      throw error;
    });
    this.#metadata.set(directory, entry);
    return entry.pending;
  }

  cachedMetadata(directory) { return this.#metadata.get(directory)?.value || { models: [], commands: [] }; }

  cachedResourceModels(allowSession) {
    return [...this.#metadata].filter(([workspace]) => allowSession({ workspace }))
      .flatMap(([, entry]) => entry.value?.models || []);
  }

  checkSettings(directory, profile) {
    const checks = this.#settingsProbes.get(directory) || new Set();
    this.#settingsProbes.set(directory, checks);
    const pending = this.#readMetadata(directory, profile).finally(() => {
      checks.delete(pending);
      if (!checks.size) this.#settingsProbes.delete(directory);
    });
    checks.add(pending);
    return pending;
  }

  async #readMetadata(directory, profile) {
    const runtime = await this.runtime();
    const cwd = await claudeDirectory(directory);
    const { query, close } = openClaudeMetadataQuery(runtime, {
      cwd, settingSources: ['user', 'project', 'local'], ...(profile?.model && { model: profile.model }),
    });
    this.#compatibility.query(query);
    let timer;
    try {
      const native = await Promise.race([(async () => {
        const init = await query.initializationResult();
        if (!profile) return init;
        if (typeof query.applyFlagSettings !== 'function' || typeof query.getSettings !== 'function')
          throw new TaskAdapterError('unsupported', 'native_setting_not_available');
        const flags = {
          ...(profile.effort && { effortLevel: profile.effort }),
          ...(typeof profile.fast === 'boolean' && { fastMode: profile.fast }),
        };
        const model = init.models?.find(row => profile.model
          ? row.value === profile.model || row.resolvedModel === profile.model : row.value === 'default');
        if (profile.effort && !model?.supportedEffortLevels?.includes(profile.effort)
            || profile.fast === true && (!model?.supportsFastMode || init.fast_mode_disabled_reason
              && init.fast_mode_disabled_reason !== 'sdk_opt_in_required'))
          throw new TaskAdapterError('definitely_not_applied', 'native_setting_not_available');
        await query.applyFlagSettings(flags);
        const settings = await query.getSettings();
        const effective = settings?.effective || settings?.settings;
        const effort = settings?.applied?.effort ?? effective?.effortLevel;
        const fast = settings?.applied?.fast_mode_state;
        if (profile.effort && effort !== profile.effort || typeof profile.fast === 'boolean' &&
          (fast ? (fast === 'on') !== profile.fast : effective?.fastMode !== profile.fast))
          throw new TaskAdapterError('definitely_not_applied', 'native_setting_not_available');
        return init;
      })(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new TaskAdapterError('temporarily_unavailable', 'claude_metadata_unavailable')), METADATA_TIMEOUT_MS);
      })]);
      return { models: (native.models || []).filter(row => typeof row?.value === 'string' && row.value),
        commands: (native.commands || []).filter(row => typeof row?.name === 'string' && row.name),
        ...(native.fast_mode_disabled_reason && { fastDisabledReason: native.fast_mode_disabled_reason }) };
    } finally {
      clearTimeout(timer);
      close();
    }
  }

  async #metadataIdle(directory) {
    const pending = this.#metadata.get(directory)?.pending;
    await Promise.allSettled([pending, ...(this.#settingsProbes.get(directory) || [])].filter(Boolean));
  }

  #rememberCommands(turn) {
    if (!turn.commands) return;
    const { names, terminal } = turn.commands, root = turn.binding.projectPath, cached = this.#metadata.get(root);
    if (!cached?.value) return;
    const known = new Map(cached.value.commands.map(row => [row.name, row]));
    cached.value = { ...cached.value, commands: names.filter(name => !terminal.includes(name))
      .map(name => known.get(name) || { name, description: '' }) };
  }

  async nativeOwner(binding, runtime) {
    try {
      const { executable } = runtime || await this.runtime();
      let native;
      try { native = await this.readAgents(executable.pathToClaudeCodeExecutable, binding.projectPath); }
      catch { /* Probe failure still allows checking the configured profile's PID registry. */ }
      if (native?.state === 'ready') {
        if (native.rows.some(row => row.sessionId === binding.threadId)) return { state: 'busy' };
        let complete = true;
        for (const row of native.rows) {
          if (validId(row.sessionId)) continue;
          const cwd = await claudeDirectory(row.cwd).catch(() => null);
          if (!cwd || cwd === binding.projectPath) {
            complete = false;
            break;
          }
        }
        if (complete) return { state: 'clear' };
      }
      return { state: await legacySessionOwner(binding.threadId), legacy: true };
    } catch {
      return { state: 'unknown' };
    }
  }

  #lastTurn(sessionId) {
    return this.#finished.get(turnKey(sessionId, this.#lastMessage.get(sessionId)));
  }

  async foreignWrite(binding, info, { allowArchived = false, runtime } = {}) {
    if (!info) return false;
    const id = binding.threadId;
    const turn = this.#lastTurn(id);
    try {
      if (this.busy(id) || !Number.isFinite(info.lastModified)) return true;
      const owner = await this.nativeOwner(binding, runtime);
      if (owner.state === 'busy') return true;
      const unchanged = async () => {
        const current = await this.info(binding, { allowArchived });
        return current.lastModified === info.lastModified && current.fileSize === info.fileSize
          && this.#lastTurn(id) === turn && !this.busy(id);
      };
      // A recent mtime alone cannot identify another writer. Compare the physical
      // transcript when there is a prior turn from this binding to anchor the check.
      if (!owner.legacy || !recentWrite(info, this.now()) || !turn?.finished.resultId
          || !turn.firstAssistantId || !sameClaudeConversation(turn.binding, binding)
          || !Number.isSafeInteger(info.fileSize)) return !await unchanged();
      const { sdk } = await this.sdk();
      if (typeof sdk.importSessionToStore !== 'function') return !await unchanged();
      // Read the physical transcript through the SDK so a competing branch
      // hidden by getSessionMessages' conversation projection is visible.
      let prompt = false, anchor = false, lastAssistant, foreign = false;
      await sdk.importSessionToStore(id, { append: async (_key, rows) => {
        for (const row of rows) {
          if (row.isSidechain || (row.type !== 'user' && row.type !== 'assistant')) continue;
          if (!prompt && row.uuid !== turn.messageId) continue;
          if (!prompt && matchesUser({ ...row, session_id: row.sessionId }, id, turn.messageId)) {
            prompt = true;
          } else if (row.sessionId !== id || turn.transcriptIds.get(row.uuid) !== row.type) {
            foreign = true;
          } else if (row.type === 'assistant') {
            anchor ||= row.uuid === turn.firstAssistantId;
            lastAssistant = row.uuid;
          }
        }
      } }, { dir: binding.projectPath, includeSubagents: false });
      return foreign || !anchor || lastAssistant !== turn.lastAssistantId || await legacySessionOwner(id) === 'busy'
        || !await unchanged();
    } catch {
      return true; // The transcript revision could not be revalidated.
    }
  }

  async history(binding, options) {
    const { sdk } = await this.sdk();
    if (!validId(binding.threadId) || await claudeDirectory(binding.projectPath) !== binding.projectPath)
      throw new TaskAdapterError('binding_mismatch', 'native_project_context_mismatch');
    const rows = await sdk.getSessionMessages(binding.threadId, { ...options, dir: binding.projectPath });
    return rows.filter(row => row.session_id === binding.threadId && !row.parent_tool_use_id && !row.parent_agent_id && !row.agent_id);
  }

  async mutateSession(binding, { allowArchived }, mutate) {
    const id = binding.threadId;
    const info = await this.info(binding, { allowArchived });
    if (await this.foreignWrite(binding, info, { allowArchived }) || this.busy(id))
      throw new TaskAdapterError('definitely_not_applied', 'session_busy_or_waiting');
    this.#mutating.add(id);
    try { return await mutate(); }
    finally { this.#mutating.delete(id); }
  }

  recover(binding, messageId, taskId) {
    return this.receipts.read(binding, messageId, taskId);
  }

  current(binding, messageId, taskId) {
    const turn = this.#active.get(binding.threadId);
    return turn && !turn.finished && sameBinding(binding, turn.binding)
      && (messageId === undefined || turn.messageId === messageId) && turn.taskId === taskId ? turn : null;
  }

  find(binding, messageId, taskId) {
    const turn = this.#active.get(binding.threadId)?.messageId === messageId
      ? this.#active.get(binding.threadId) : this.#finished.get(turnKey(binding.threadId, messageId));
    return turn && sameBinding(binding, turn.binding) && turn.taskId === taskId ? turn : null;
  }

  async start(binding, { requestId, messageId, taskId, prompt, content, model, mode, effort, fast, sessionDefaultModel, created, authorizeProjectEdit, beforeSubmit, worker, controller, scopedTask }) {
    const report = await this.runtime();
    // Let this project's metadata process close before checking its native writer.
    await this.#metadataIdle(binding.projectPath);
    let info = await this.info(binding, { newSession: created });
    const previous = this.#lastTurn(binding.threadId);
    const duplicate = async () => this.#finished.has(turnKey(binding.threadId, messageId)) ||
      await this.recover(binding, messageId, taskId) ||
      info && (await this.history(binding)).some(row => matchesUser(row, binding.threadId, messageId));
    if (await duplicate()) throw new TaskAdapterError('definitely_not_applied', 'claude_original_submission_exists');
    if (info) info = await this.info(binding);
    if (await this.foreignWrite(binding, info, { runtime: report }) || this.busy(binding.threadId) ||
        this.#lastTurn(binding.threadId) !== previous)
      throw new TaskAdapterError('definitely_not_applied', 'session_busy_or_waiting');
    const turn = new ClaudeTurn(binding, { requestId, messageId, taskId, prompt, content, model, effort, fast, sessionDefaultModel,
      mode: mode === NATIVE_MODE ? '' : mode || 'default', changed: value => this.#emit(value), viewed: value => this.#view(value) });
    const collaboration = worker?.collaboration;
    turn.fusion = Boolean(controller || worker);
    turn.fusionController = Boolean(controller);
    if (controller) {
      turn.nativeAgents = new Map();
      turn.nativeAgentTools = new Set();
    }
    this.#active.set(binding.threadId, turn);
    const ready = controller && Promise.withResolvers();
    const input = ready ? (async function* () {
      if (await ready.promise) yield* turn.input();
    })() : turn.input();
    try {
      // Core persists the exact native UUID before query() can consume the prompt.
      await beforeSubmit?.();
    } catch (error) {
      this.#active.delete(binding.threadId);
      throw error;
    }
    try {
      turn.query = nativeClaudeQuery(report.sdk, { prompt: input, scopedTask, options: {
        cwd: binding.projectPath, pathToClaudeCodeExecutable: report.executable.pathToClaudeCodeExecutable,
        includePartialMessages: true,
        settingSources: ['user', 'project', 'local'],
        ...(info ? { resume: binding.threadId } : { sessionId: binding.threadId }),
        ...(model ? { model } : {}), ...(mode === NATIVE_MODE ? {} : { permissionMode: mode || 'default' }),
        ...(effort && { effort }), ...(typeof fast === 'boolean' && { settings: { fastMode: fast } }),
        ...(controller && { strictMcpConfig: true, mcpServers: controller.servers,
          systemPrompt: { type: 'preset', preset: 'claude_code', append: controller.instructions } }),
        ...(worker && { strictMcpConfig: true, ...(worker.readOnly && { tools: ['Read', 'Grep', 'Glob'] }),
          ...(collaboration && { mcpServers: collaboration.servers,
            systemPrompt: { type: 'preset', preset: 'claude_code', append: collaboration.instructions } }) }),
        canUseTool: async (name, input, options) => {
          if (worker?.readOnly && !['Read', 'Grep', 'Glob'].includes(name) && !collaboration?.names.includes(name)) return denial('Fusion worker is read-only');
          const current = this.#active.get(binding.threadId);
          if (current && (current === turn || current.query === turn.query)) {
            this.#compatibility.request(name);
            // The SDK's default mode keeps native denies and hooks in force. Only this
            // exact opted-in RA turn can grant one ordinary in-project Write or Edit.
            if (authorizeProjectEdit && current === turn && turn.yielded && !turn.finished && !turn.cancelRequested &&
                !options?.signal?.aborted && await ordinaryProjectEdit(binding.projectPath, name, input, options)) {
              try {
                if (this.#active.get(binding.threadId) === turn && !turn.finished && !turn.cancelRequested &&
                    !options?.signal?.aborted && authorizeProjectEdit())
                  return { behavior: 'allow', updatedInput: input };
                return denial('Claude project edit is no longer authorized');
              } catch { return denial('Claude project edit is no longer authorized'); }
            }
            return current.request(name, input, options);
          }
          return denial('Claude request is stale');
        },
      } });
      this.#compatibility.query(turn.query);
    } catch (cause) {
      ready?.resolve(false);
      const auth = authenticationMessage(cause);
      if (auth) {
        turn.failAuthentication(auth);
        await this.#release(turn);
        return turn;
      }
      this.#active.delete(binding.threadId);
      turn.finish({ state: 'unknown', reason: 'claude_query_start_unconfirmed' });
      this.#remember(turn);
      throw new TaskAdapterError('outcome_unknown', 'claude_query_start_unconfirmed', { cause });
    }
    if (ready) {
      try { await requireControllerTools(turn.query, controller); }
      catch (cause) {
        ready.resolve(false);
        turn.closeInput();
        closeQuery(turn.query);
        this.#active.delete(binding.threadId);
        const error = new TaskAdapterError('definitely_not_applied', 'native_fusion_tool_catalog_unconfirmed', { cause });
        error.message = cause.message;
        throw error;
      }
      ready.resolve(true);
    }
    void this.#consume(turn);
    return turn;
  }

  #remember(turn) {
    turn.released = true;
    // Open views keep their reference until they reload the native history.
    turn.live = [];
    turn.content = undefined;
    for (const [model, usage] of Object.entries(turn.result?.modelUsage || {}))
      if (usage?.contextWindow > 0) {
        this.#contextLimits.set(model, usage.contextWindow);
        if (usage.canonicalModel) this.#contextLimits.set(usage.canonicalModel, usage.contextWindow);
      }
    this.#rememberCommands(turn);
    this.#finished.set(turnKey(turn.binding.threadId, turn.messageId), turn);
    if (this.#finished.size > MAX_FINISHED) this.#finished.delete(this.#finished.keys().next().value);
    const id = turn.binding.threadId;
    this.#lastMessage.delete(id);
    this.#lastMessage.set(id, turn.messageId);
    if (this.#lastMessage.size > MAX_FINISHED) this.#lastMessage.delete(this.#lastMessage.keys().next().value);
  }

  canAppendNext(turn) {
    if (!turn?.accepted || turn.fusion || turn.finished || turn.cancelRequested || turn.followup || turn.sharedInput
        || !turn.capabilities?.has('msg_lifecycle_v1') || !turn.capabilities.has('request_marker_lists_v1')) return false;
    const tools = new Set();
    for (const row of turn.live) for (const block of row.content) {
      if (row.role === 'assistant' && block.type === 'tool_use' && turn.transcriptIds.has(row.id)) tools.add(block.id);
      if (row.role === 'user' && block.type === 'tool_result') tools.delete(block.tool_use_id);
    }
    return tools.size > 0 || !!turn.snapshot().pending;
  }

  appendTarget(binding, { allowOwnedTask } = {}) {
    const turn = allowOwnedTask ? this.viewing(binding) : this.interactive(binding);
    if (turn?.taskId && !sameBinding(binding, turn.binding)) return null;
    return this.canAppendNext(turn) ? turn : null;
  }

  appendNext(binding, { id, text, beforeSubmit, update, allowOwnedTask }) {
    const turn = this.appendTarget(binding, { allowOwnedTask });
    if (!turn || !validId(id) || id === turn.messageId)
      throw new TaskAdapterError('definitely_not_applied', 'claude_native_append_not_current');
    const commit = () => {
      if (this.appendTarget(binding, { allowOwnedTask }) !== turn)
        throw new TaskAdapterError('definitely_not_applied', 'claude_native_append_not_current');
      turn.followup = { binding, id, text, update };
      turn.inputChanged.resolve();
      this.#view(turn);
    };
    const durable = beforeSubmit(turn.messageId);
    return typeof durable?.then === 'function' ? durable.then(commit) : commit();
  }

  async cancelNativeAppend(binding, id) {
    const turn = this.#active.get(binding.threadId), row = turn?.followup;
    if (!turn || !(turn.taskId ? sameBinding(binding, turn.binding) : sameClaudeConversation(binding, turn.binding))
        || !row || row.id !== id || row.started || row.done
        || row.cancelRequested || typeof turn.query.cancelAsyncMessage !== 'function')
      throw new TaskAdapterError('definitely_not_applied', 'claude_native_append_not_current');
    row.cancelRequested = true;
    let cancelled;
    try { cancelled = await turn.query.cancelAsyncMessage(id); }
    catch (cause) { throw new TaskAdapterError('outcome_unknown', 'native_receipt_pending', { cause }); }
    if (cancelled !== true) throw new TaskAdapterError('outcome_unknown', 'native_receipt_pending');
    if (!row.done && !row.started) {
      row.done = true;
      row.update({ state: 'CANCELLED', native_message_id: id });
      if (turn.finished) turn.closeInput();
    }
  }

  #nextTurn(turn, followup) {
    const next = new ClaudeTurn(followup.binding, { requestId: followup.id, messageId: followup.id, prompt: followup.text,
      model: turn.model, mode: turn.mode, fast: turn.fast, changed: value => this.#emit(value), viewed: value => this.#view(value) });
    Object.assign(next, { query: turn.query, yielded: true, sharedInput: true, capabilities: turn.capabilities });
    this.#active.set(turn.binding.threadId, next);
    return next;
  }

  async #release(turn, keep = false) {
    if (!keep && this.#active.get(turn.binding.threadId) === turn) this.#active.delete(turn.binding.threadId);
    if (turn.released) return;
    this.#remember(turn);
    await this.persistResult(turn);
    this.#emit(turn, ['completed', 'failed', 'cancelled'].includes(turn.snapshot().state));
  }

  async #consume(turn) {
    let active = turn;
    try {
      for await (const frame of turn.query) {
        if (frame.session_id !== turn.binding.threadId) continue;
        if (frame.type === 'system' && frame.subtype === 'init') this.#compatibility.init(frame, turn.query);
        const followup = turn.followup;
        const lifecycle = followup?.yielded && frame.type === 'command_lifecycle'
          && frame.command_uuid === followup.id ? frame.state : '';
        if (lifecycle === 'queued' && !followup.done && !followup.started)
          followup.update({ state: 'NATIVE_QUEUED' });
        if (lifecycle === 'cancelled' && !followup.done && active === turn && !followup.started) {
          followup.done = true;
          followup.update({ state: 'CANCELLED', native_message_id: followup.id });
        }
        if (lifecycle === 'started' && !followup.done) followup.started = true;
        if (active === turn && turn.finished && followup?.yielded && !followup.done
            && (lifecycle === 'started' || matchesPrompt(frame, turn.binding.threadId, followup.id))) {
          active = this.#nextTurn(turn, followup);
          if (lifecycle === 'started') active.accept('sdk_lifecycle');
          followup.update({ state: 'NATIVE_RUNNING', disposition: 'next_turn',
            native_turn_id: followup.id, native_message_id: followup.id });
        }
        active.apply(frame);
        if (!turn.finished) continue;
        if (!followup || followup.done) break;
        if (active === turn) {
          await this.#release(turn, true);
          continue;
        }
        if (!active.finished) continue;
        const users = frame.user_message_uuids;
        if (Array.isArray(users) ? !users.includes(followup.id) || users.includes(turn.messageId)
          : frame.user_message_uuid !== followup.id) break;
        followup.done = true;
        const result = active.finished;
        followup.update({ state: result.state.toUpperCase(), disposition: 'next_turn',
          native_turn_id: followup.id, native_message_id: followup.id, native_result_id: result.resultId,
          ...(Array.isArray(users) && { user_message_uuids: [...users] }) });
        break;
      }
    } catch (error) {
      const auth = authenticationMessage(error);
      if (auth) active.failAuthentication(auth);
      // Other stream errors still need the exact native result.
    } finally {
      if (turn.followup && !turn.followup.done) {
        turn.followup.done = true;
        turn.followup.update({ state: 'UNKNOWN' });
      }
      turn.closeInput();
      if (active.closeReceipt) active.closedByRelay = await active.closeReceipt;
      if (active.closedByRelay) active.finish({ state: 'cancelled', closedByRelay: true });
      else active.finish({ state: 'unknown', reason: 'claude_stream_closed_without_exact_result' });
      if (!active.closedByRelay) closeQuery(turn.query);
      if (active !== turn) await this.#release(turn);
      await this.#release(active);
    }
  }

  async persistResult(turn) {
    const terminal = turn.snapshot();
    if (['unknown', 'failed', 'cancelled', 'completed'].includes(terminal.state))
      diagnosticEvent('receipt', {
        reason: terminal.errorCode || terminal.reason || (terminal.state === 'cancelled'
          ? 'native_turn_interruption_confirmed' : terminal.state === 'unknown' ? 'readback_unconfirmed'
            : terminal.state === 'failed' ? 'native_turn_failed' : 'native_turn_finished'),
        to: terminal.state.toUpperCase(), thread_id: turn.binding.threadId, native_message_id: turn.messageId,
        native_turn_id: turn.messageId, native_request_id: turn.requestId, native_result_id: terminal.resultId,
        terminal: terminal.state !== 'unknown',
      });
    if (terminal.errorCode !== CLAUDE_AUTH_FAILURE && !terminal.closedByRelay
        && (!turn.accepted || !terminal.resultId || !['completed', 'failed', 'cancelled'].includes(terminal.state))) return;
    await this.receipts.write(turn, terminal).catch(() => {});
  }

  async accepted(turn, timeout) {
    let timer;
    try {
      const result = await Promise.race([turn.acceptance.promise, new Promise(resolve => {
        timer = setTimeout(() => resolve(false), timeout);
      })]);
      if (result) return true;
      if (turn.finished?.errorCode === CLAUDE_AUTH_FAILURE) return !!turn.accepted;
      const found = (await this.history(turn.binding)).some(row => matchesUser(row, turn.binding.threadId, turn.messageId));
      if (found) turn.accept('sdk_history');
      return found;
    } finally { clearTimeout(timer); }
  }

  prepareRequest(turn, requestId, kind, decision, answers) {
    const request = turn?.requests.get(requestId);
    if (!request || !turn.accepted || request.settled || request.snapshot.kind !== kind || turn.cancelRequested)
      throw new TaskAdapterError('definitely_not_applied', 'native_approval_not_current');
    if (decision !== 'once' && decision !== 'reject')
      throw new TaskAdapterError('unsupported', 'native_decision_unsupported');
    const result = decision === 'reject' ? denial(kind === 'question' ? 'User dismissed the question' : 'User denied this action')
      : { behavior: 'allow', updatedInput: kind === 'permission' ? request.input
        : { ...request.input, answers: questionAnswers(request.snapshot.questions, answers) } };
    return { request, result, decision };
  }

  answer(turn, prepared) {
    const { request, result, decision } = prepared;
    if (this.current(turn.binding, turn.messageId, turn.taskId) !== turn || turn.cancelRequested
        || turn.requests.get(request.snapshot.id) !== request || request.settled || request.signal?.aborted)
      throw new TaskAdapterError('definitely_not_applied', 'native_approval_not_current');
    request.decision = decision;
    request.settle(result);
  }

  async decisionReceipt(prepared, timeout, turn) {
    const { request, decision } = prepared;
    if (request.snapshot.kind === 'permission' && decision === 'once') {
      // Let the SDK resume its canUseTool handler before checking the live
      // query. This acknowledges the answer, without asserting tool execution.
      await nextTick();
      if (!request.signal?.aborted && !turn.cancelRequested && this.current(turn.binding, turn.messageId, turn.taskId) === turn) {
        request.sdkAnswered = true;
        return { ...request.receipt, sdkAnsweredRequestId: request.snapshot.id };
      }
      return request.receipt || null;
    }
    let timer;
    try {
      return await Promise.race([prepared.request.confirmation.promise, new Promise(resolve => {
        timer = setTimeout(() => resolve(null), timeout);
      })]);
    } finally { clearTimeout(timer); }
  }

  // A menu choice also applies to the running turn it was made in. The native
  // reply names the mode now in effect, which can differ from the request.
  async applySettings(turn, change) {
    if (this.current(turn.binding, turn.messageId, turn.taskId) !== turn || turn.taskId) return;
    try {
      if ('model' in change) await turn.query.setModel(change.model || undefined);
      if (change.mode && change.mode !== NATIVE_MODE) {
        const receipt = await turn.query.setPermissionMode(change.mode);
        if (receipt?.mode && receipt.mode !== change.mode)
          throw new TaskAdapterError('definitely_not_applied', 'native_setting_not_available');
        turn.mode = change.mode;
      }
    } catch (error) {
      if (!turn.finished) throw error;
    }
    this.#view(turn);
  }

  canInterrupt(turn) {
    if (!turn?.query || turn.finished || turn.cancelRequested) return false;
    if (turn.capabilities?.has('interrupt_receipt_v1') && typeof turn.query.interrupt === 'function')
      return !!turn.accepted;
    // Older CLIs lack a native interruption receipt. The bound
    // SDK query can confirm close for its exact owner and without queued input.
    const exactTask = validId(turn.taskId) && turn.requestId === turn.taskId && turn.messageId === turn.taskId;
    const exactController = turn.fusionController && !turn.taskId && validId(turn.messageId);
    return !!turn.yielded && (exactTask || exactController) && (!turn.followup || turn.followup.done)
      && typeof turn.query.close === 'function';
  }

  async interrupt(turn) {
    if (!this.canInterrupt(turn) || this.current(turn.binding, turn.messageId, turn.taskId) !== turn)
      throw new TaskAdapterError('binding_mismatch', 'cannot_prove_active_native_turn_for_cancel');
    turn.cancelRequested = true;
    if (!turn.capabilities?.has('interrupt_receipt_v1') || typeof turn.query.interrupt !== 'function') {
      turn.closeReceipt = Promise.resolve(closeQuery(turn.query));
      if (!await turn.closeReceipt) return null;
      turn.closedByRelay = true;
      return turn.cancelReceipt = { stillQueued: [] };
    }
    let receipt;
    try { receipt = await turn.query.interrupt(); }
    catch { return null; }
    if (!Array.isArray(receipt?.still_queued) || receipt.still_queued.some(id => id !== turn.followup?.id)) return null;
    turn.cancelReceipt = { stillQueued: receipt.still_queued };
    if (turn.released) await this.persistResult(turn);
    this.#emit(turn, turn.snapshot().state === 'cancelled');
    return turn.cancelReceipt;
  }
}

export const claudeCode = new ClaudeState();
