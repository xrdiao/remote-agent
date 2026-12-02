import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { TaskAdapterError } from '../integrations/ra-mcp/task-adapter.mjs';
import { claudeProfileReason, cliOption, loadClaudeSdk, readClaudeAgents } from './sdk.mjs';
import { contentText, matchesPrompt, matchesUser, questionAnswers, requestSnapshot, terminalState, UUID } from './protocol.mjs';
import { claudeReceipts } from './receipts.mjs';

const FOREIGN_WRITE_MS = 10000;
const MAX_FINISHED = 128;
const denial = message => ({ behavior: 'deny', message });
const sameBinding = (a, b) => a.app === b.app && a.transportId === b.transportId && a.deviceId === b.deviceId
  && a.projectPath === b.projectPath && a.threadId === b.threadId;
const turnKey = (id, messageId) => JSON.stringify([id, messageId]);
const validId = id => typeof id === 'string' && UUID.test(id);
const recentWrite = (info, now) => info && now - info.lastModified < FOREIGN_WRITE_MS;

async function legacySessionOwner(sessionId) {
  const config = process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude');
  if (!path.isAbsolute(config)) return 'unknown';
  const directory = path.join(config, 'sessions');
  const files = await fs.readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!files) return 'unknown';
  for (const filename of files) {
    if (!/^[1-9]\d*\.json$/.test(filename)) continue;
    const pid = Number(filename.slice(0, -5));
    if (!Number.isSafeInteger(pid)) return 'unknown';
    try { process.kill(pid, 0); }
    catch (error) {
      if (error.code === 'ESRCH') continue;
      if (error.code !== 'EPERM') return 'unknown';
    }
    const row = await fs.readFile(path.join(directory, filename), 'utf8').then(JSON.parse).catch(error => {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
      throw error;
    });
    if (!row || row.pid !== pid || !validId(row.sessionId)) return 'unknown';
    if (row.sessionId === sessionId) return 'busy';
  }
  return 'clear';
}

export async function claudeDirectory(value) {
  if (typeof value === 'string' && path.isAbsolute(value)) {
    const root = await fs.realpath(value).catch(() => '');
    if (root && (await fs.stat(root).catch(() => null))?.isDirectory()) return root;
  }
  throw new TaskAdapterError('binding_mismatch', 'native_project_context_mismatch');
}

class ClaudeTurn {
  constructor(binding, { requestId, messageId, taskId, prompt, changed }) {
    Object.assign(this, { binding, requestId, messageId, taskId, prompt, changed });
    this.acceptance = Promise.withResolvers();
    this.inputDone = Promise.withResolvers();
    this.requests = new Map();
    this.transcriptIds = new Map();
    this.output = '';
    this.partial = '';
  }

  async *input() {
    if (this.finished) return;
    this.yielded = true;
    yield { type: 'user', uuid: this.messageId, session_id: this.binding.threadId, parent_tool_use_id: null,
      message: { role: 'user', content: this.prompt } };
    await this.inputDone.promise;
  }

  accept(source) {
    if (this.accepted || this.finished) return;
    this.accepted = source;
    this.acceptance.resolve(true);
    this.changed(this);
  }

  apply(frame) {
    if (this.finished || frame.session_id !== this.binding.threadId) return;
    if (frame.type === 'system' && frame.subtype === 'init') {
      this.capabilities = new Set(Array.isArray(frame.capabilities) ? frame.capabilities : []);
      this.cliVersion = frame.claude_code_version;
    }
    if (frame.type === 'result' && !this.accepted && frame.startup_failure_reason === 'session_held_by_background') {
      this.finish({ state: 'unknown', reason: 'session_busy_or_waiting' });
      return;
    }
    const exact = matchesPrompt(frame, this.binding.threadId, this.messageId);
    if (this.yielded && (frame.isReplay === true && matchesUser(frame, this.binding.threadId, this.messageId)
        || exact && validId(frame.uuid) && (frame.type === 'assistant' || frame.type === 'result')))
      this.accept('sdk_stream');
    if (frame.type === 'user' && !frame.isReplay && validId(frame.uuid) && Array.isArray(frame.message?.content))
      for (const block of frame.message.content)
        if (block.type === 'tool_result') this.confirmRequest(block.tool_use_id, frame.uuid, block.is_error === true);
    if (!this.yielded || frame.parent_tool_use_id || frame.parent_agent_id || frame.agent_id) return;
    if (frame.type === 'assistant' && validId(frame.uuid)) {
      // The SDK only stamps the first assistant frame. Later blocks are on
      // this query's stream and must still match their own persisted UUIDs.
      if (exact) this.firstAssistantId ??= frame.uuid;
      if (this.firstAssistantId && (exact || frame.user_message_uuid === undefined && frame.user_message_uuids === undefined)) {
        this.lastAssistantId = frame.uuid;
        this.transcriptIds.set(frame.uuid, 'assistant');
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
    } else if (frame.type === 'result' && exact && validId(frame.uuid)) {
      for (const item of frame.permission_denials || []) this.confirmRequest(item.tool_use_id, frame.uuid, true, true);
      const state = terminalState(frame);
      const output = String(typeof frame.result === 'string' ? frame.result : this.output).slice(0, 16000);
      this.finish({ state, output, resultId: frame.uuid, terminalReason: frame.terminal_reason,
        reason: state === 'failed' ? frame.subtype : state === 'unknown' ? 'claude_native_result_unclassified' : undefined });
    }
  }

  finish(result) {
    if (this.finished) return;
    this.finished = result;
    this.inputDone.resolve();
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
    const request = { snapshot, input, promise, confirmation: Promise.withResolvers(), settled: false, settle: result => {
      if (request.settled) return false;
      request.settled = true;
      options.signal?.removeEventListener('abort', abort);
      resolve(result);
      this.changed(this);
      return true;
    } };
    const abort = () => request.settle(denial('Claude request expired'));
    this.requests.set(snapshot.id, request);
    options.signal?.addEventListener('abort', abort, { once: true });
    this.changed(this);
    return promise;
  }

  confirmRequest(toolUseId, nativeResultId, rejected, denialOnly = false) {
    if (!toolUseId) return;
    const request = [...this.requests.values()].find(item => item.decision && item.snapshot.native.toolUseId === toolUseId);
    if (!request || request.receipt || rejected !== (request.decision === 'reject') || denialOnly && !rejected) return;
    request.receipt = { requestId: request.snapshot.id, toolUseId, nativeResultId, decision: request.decision };
    request.confirmation.resolve(request.receipt);
    this.changed(this);
  }

  snapshot() {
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

  constructor({ loadSdk = loadClaudeSdk, executable = cliOption, readAgents = readClaudeAgents, receipts = claudeReceipts,
    now = Date.now } = {}) {
    this.loadSdk = loadSdk;
    this.executable = executable;
    this.readAgents = readAgents;
    this.receipts = receipts;
    this.now = now;
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  close() {
    for (const turn of this.#active.values()) {
      turn.finish({ state: 'unknown', reason: 'claude_relay_shutdown_without_exact_result' });
      try { turn.query?.close(); } catch {}
    }
  }

  #emit(turn, terminal = false) {
    for (const listener of this.#listeners) {
      try { listener(turn.binding, turn.messageId, terminal); }
      catch { /* A listener cannot change the outcome of an SDK action. */ }
    }
  }

  async available() {
    const report = await this.loadSdk();
    if (!report.sdk) return report;
    const reason = await claudeProfileReason();
    if (reason) return { reason };
    const executable = await this.executable(report);
    return { ...report, executable };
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

  async list(directory) {
    const { sdk, executable } = await this.sdk();
    const root = directory ? await claudeDirectory(directory) : undefined;
    const sessions = await sdk.listSessions(root ? { dir: root, includeWorktrees: false } : {});
    const rows = new Map();
    for (const row of sessions) {
      if (!validId(row.sessionId) || row.archived) continue;
      const cwd = await claudeDirectory(row.cwd).catch(() => null);
      if (!cwd || root && cwd !== root) continue;
      rows.set(JSON.stringify([cwd, row.sessionId]), { ...row, cwd });
    }
    const catalog = [...rows.values()];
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

  async nativeOwner(binding, runtime) {
    try {
      const { executable } = runtime || await this.runtime();
      const native = await this.readAgents(executable.pathToClaudeCodeExecutable, binding.projectPath);
      if (native.state === 'unsupported') return { state: await legacySessionOwner(binding.threadId), legacy: true };
      if (native.state !== 'ready') return { state: 'unknown' };
      for (const row of native.rows) {
        if (row.sessionId === binding.threadId) return { state: 'busy' };
        if (!validId(row.sessionId)) {
          const cwd = await claudeDirectory(row.cwd).catch(() => null);
          if (!cwd || cwd === binding.projectPath) return { state: 'unknown' };
        }
      }
      return { state: 'clear' };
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
      if (owner.state !== 'clear') return true;
      const unchanged = async () => {
        const current = await this.info(binding, { allowArchived });
        return current.lastModified === info.lastModified && current.fileSize === info.fileSize
          && this.#lastTurn(id) === turn && !this.busy(id);
      };
      if (!owner.legacy || !recentWrite(info, this.now())) return !await unchanged();
      if (!turn?.finished.resultId || !turn.firstAssistantId || !sameBinding(turn.binding, binding)
          || !Number.isSafeInteger(info.fileSize)) return true;
      const { sdk } = await this.sdk();
      if (typeof sdk.importSessionToStore !== 'function') return true;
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
      return foreign || !anchor || lastAssistant !== turn.lastAssistantId || await legacySessionOwner(id) !== 'clear'
        || !await unchanged();
    } catch {
      return true; // Ownership could not be confirmed for a recent write.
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

  async start(binding, { requestId, messageId, taskId, prompt, model, mode, created, beforeSubmit }) {
    const report = await this.runtime();
    let info = await this.info(binding, { newSession: created });
    const previous = this.#lastTurn(binding.threadId);
    const duplicate = async () => this.#finished.has(turnKey(binding.threadId, messageId)) ||
      await this.recover(binding, messageId, taskId) ||
      info && (await this.history(binding)).some(row => matchesUser(row, binding.threadId, messageId));
    if (await duplicate()) throw new TaskAdapterError('definitely_not_applied', 'claude_original_submission_exists');
    if (info) info = await this.info(binding);
    if (info && process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN)
      throw new TaskAdapterError('definitely_not_applied', 'native_operation_unsupported');
    if (await this.foreignWrite(binding, info, { runtime: report }) || this.busy(binding.threadId) ||
        this.#lastTurn(binding.threadId) !== previous)
      throw new TaskAdapterError('definitely_not_applied', 'session_busy_or_waiting');
    const turn = new ClaudeTurn(binding, { requestId, messageId, taskId, prompt, changed: value => this.#emit(value) });
    this.#active.set(binding.threadId, turn);
    try {
      // Core persists the exact native UUID before query() can consume the prompt.
      beforeSubmit?.();
    } catch (error) {
      this.#active.delete(binding.threadId);
      throw error;
    }
    try {
      turn.query = report.sdk.query({ prompt: turn.input(), options: {
        cwd: binding.projectPath, pathToClaudeCodeExecutable: report.executable.pathToClaudeCodeExecutable,
        includePartialMessages: true,
        settingSources: ['user', 'project', 'local'],
        ...(info ? { resume: binding.threadId } : { sessionId: binding.threadId }),
        ...(model ? { model } : {}), permissionMode: mode || 'default',
        canUseTool: (name, input, options) => turn.request(name, input, options),
      } });
    } catch (cause) {
      this.#active.delete(binding.threadId);
      turn.finish({ state: 'unknown', reason: 'claude_query_start_unconfirmed' });
      this.#remember(turn);
      throw new TaskAdapterError('outcome_unknown', 'claude_query_start_unconfirmed', { cause });
    }
    void this.#consume(turn);
    return turn;
  }

  #remember(turn) {
    turn.released = true;
    this.#finished.set(turnKey(turn.binding.threadId, turn.messageId), turn);
    if (this.#finished.size > MAX_FINISHED) this.#finished.delete(this.#finished.keys().next().value);
    const id = turn.binding.threadId;
    this.#lastMessage.delete(id);
    this.#lastMessage.set(id, turn.messageId);
    if (this.#lastMessage.size > MAX_FINISHED) this.#lastMessage.delete(this.#lastMessage.keys().next().value);
  }

  async #consume(turn) {
    try {
      for await (const frame of turn.query) {
        turn.apply(frame);
        if (turn.finished) break;
      }
    } catch { /* Without a matching result, an interrupted transport leaves the outcome open. */ }
    finally {
      turn.finish({ state: 'unknown', reason: 'claude_stream_closed_without_exact_result' });
      try { turn.query.close(); } catch {}
      if (this.#active.get(turn.binding.threadId) === turn) this.#active.delete(turn.binding.threadId);
      this.#remember(turn);
      await this.persistResult(turn);
      this.#emit(turn, ['completed', 'failed', 'cancelled'].includes(turn.snapshot().state));
    }
  }

  async persistResult(turn) {
    const terminal = turn.snapshot();
    if (!turn.accepted || !terminal.resultId || !['completed', 'failed', 'cancelled'].includes(terminal.state)) return;
    await this.receipts.write(turn, terminal).catch(() => {});
  }

  async accepted(turn, timeout) {
    let timer;
    try {
      const result = await Promise.race([turn.acceptance.promise, new Promise(resolve => {
        timer = setTimeout(() => resolve(false), timeout);
      })]);
      if (result) return true;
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
        || turn.requests.get(request.snapshot.id) !== request || request.settled)
      throw new TaskAdapterError('definitely_not_applied', 'native_approval_not_current');
    request.decision = decision;
    request.settle(result);
  }

  async decisionReceipt(prepared, timeout) {
    let timer;
    try {
      return await Promise.race([prepared.request.confirmation.promise, new Promise(resolve => {
        timer = setTimeout(() => resolve(null), timeout);
      })]);
    } finally { clearTimeout(timer); }
  }

  canInterrupt(turn) {
    return !!(turn?.accepted && !turn.cancelRequested && turn.capabilities?.has('interrupt_receipt_v1')
      && typeof turn.query.interrupt === 'function');
  }

  async interrupt(turn) {
    if (!this.canInterrupt(turn) || this.current(turn.binding, turn.messageId, turn.taskId) !== turn)
      throw new TaskAdapterError('binding_mismatch', 'cannot_prove_active_native_turn_for_cancel');
    turn.cancelRequested = true;
    let receipt;
    try { receipt = await turn.query.interrupt(); }
    catch { return null; }
    if (!Array.isArray(receipt?.still_queued) || receipt.still_queued.length) return null;
    turn.cancelReceipt = { stillQueued: [] };
    if (turn.released) await this.persistResult(turn);
    this.#emit(turn, turn.snapshot().state === 'cancelled');
    return turn.cancelReceipt;
  }
}

export const claudeCode = new ClaudeState();
