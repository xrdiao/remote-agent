import { receiveAcpElicitation } from '../shared/acp-elicitation.mjs';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { AgyClient, agyError } from './client.mjs';
import { timing } from '../../task-timing.mjs';
import { diagnosticEvent } from '../../agent/task-diagnostics.mjs';
import { registerDispatchActivity } from '../../agent/dispatch-capacity.mjs';

export const AGY = 'agy';
export const AGY_TRANSPORT = 'agy:acp';
export const idValue = value => typeof value === 'string' && /^[\w.:-]{1,256}$/.test(value);
export const unsupported = () => agyError('unsupported', 'native_operation_unsupported');
export function rejectUnsupported() { throw unsupported(); }
const digest = value => createHash('sha256').update(value).digest('hex');
const busy = () => agyError('definitely_not_applied', 'session_busy_or_waiting');
const mismatch = () => agyError('binding_mismatch', 'native_project_context_mismatch');

export async function agyDirectory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw mismatch();
  const canonical = await realpath(value).catch(() => null);
  if (!canonical || !(await stat(canonical).catch(() => null))?.isDirectory()) throw mismatch();
  return canonical;
}

const kindByCategory = { model: 'model', thought_level: 'effort', mode: 'permission' };
const choiceRows = list => (Array.isArray(list) ? list : []).flatMap(row => Array.isArray(row?.options) ? row.options : [row]);
function settings(rows) {
  const result = {};
  for (const option of Array.isArray(rows) ? rows : []) {
    const kind = kindByCategory[option?.category];
    if (!kind || !idValue(option.id) || typeof option.currentValue !== 'string') continue;
    const items = choiceRows(option.options).filter(row => idValue(row?.value)).map(row => ({
      id: row.value, value: row.value, label: String(row.name || row.value), checked: row.value === option.currentValue,
    }));
    if (items.some(item => item.checked)) result[kind] = { id: option.id, kind, value: option.currentValue, items };
  }
  return result;
}

export const turnId = turn => turn.receiptTurnId || turn.requestId;

const transcriptIdentity = update => update.messageId ?? update.id ?? update._meta?.messageId;

function recordChunk(rows, update) {
  const type = update.sessionUpdate;
  const role = { user_message_chunk: 'user', agent_message_chunk: 'assistant', agent_thought_chunk: 'thinking' }[type];
  if (role && update.content?.type) {
    const id = transcriptIdentity(update);
    const nativeId = idValue(id) ? id : null;
    const last = rows.at(-1);
    if (last?.role === role && last.nativeId === nativeId) last.blocks.push(update.content);
    else rows.push({ id: nativeId || 'agy-replay-' + rows.length, nativeId, role, blocks: [update.content] });
    return;
  }
  if (!['tool_call', 'tool_call_update'].includes(type) || !idValue(update.toolCallId)) return;
  let row = rows.findLast(item => item.tool?.toolCallId === update.toolCallId);
  if (!row) rows.push(row = { id: update.toolCallId, nativeId: update.toolCallId, role: 'tool', blocks: [], tool: {} });
  Object.assign(row.tool, update);
}
export function agyToolCommand(tool) {
  if (tool?.kind !== 'execute') return;
  const { CommandLine, command } = tool.rawInput || {};
  if (typeof CommandLine === 'string' && typeof command === 'string' && CommandLine !== command) return;
  const value = CommandLine ?? command;
  return typeof value === 'string' && value.length <= 2000 ? value : undefined;
}
const textOf = blocks => blocks.filter(block => block?.type === 'text').map(block => block.text || '').join('');

export class AgyRuntime extends EventEmitter {
  constructor({ connect = AgyClient.connect, home = os.homedir(), ackMs = timing('agy_acceptance') } = {}) {
    super();
    this.connectNative = connect;
    this.home = home;
    this.ackMs = ackMs;
    this.sessions = new Map();
    this.turns = new Map();
    this.active = new Map();
    this.loading = new Map();
    this.settingWrites = new Set();
  }

  connect() {
    if (this.client && !this.client.closed) return Promise.resolve(this.client);
    if (this.recheckAt > Date.now()) return Promise.reject(this.unavailable);
    this.starting ||= this.connectNative({ cwd: this.home }).then(client => {
      this.client = client;
      client.on('notification', row => this.update(client, row));
      client.on('request', row => this.requestPermission(client, row));
      client.once('disconnect', () => {
        if (this.client !== client) return;
        this.client = null;
        for (const [id, row] of this.sessions) if (row.client === client) {
          this.sessions.delete(id);
          void row.tools?.close().catch(() => {});
        }
        for (const turn of this.active.values()) {
          if (turn.client !== client) continue;
          this.finish(turn, 'unknown', 'agy_connection_closed');
        }
      });
      return client;
    }).catch(error => {
      this.unavailable = error;
      this.recheckAt = Date.now() + timing('agy_reconnect');
      throw error;
    }).finally(() => { this.starting = null; });
    return this.starting;
  }
  close() { this.client?.close(); }

  async probe() {
    try {
      const client = await this.connect();
      const capabilities = client.info.agentCapabilities || {};
      const reason = client.authRequired ? 'agy_authentication_failed' : '';
      if (reason && !this.active.size) {
        this.unavailable = Object.assign(agyError('temporarily_unavailable', reason), { protected: client.protected });
        this.recheckAt = Date.now() + timing('agy_reconnect');
        client.close();
      }
      return { available: !reason, reason, protected: client.protected, version: client.info.agentInfo?.version,
        protocolVersion: client.info.protocolVersion, capabilities };
    } catch (error) { return { available: false, reason: error.code || 'agy_handshake_failed', protected: error.protected }; }
  }

  async list(project) {
    if (project) project = await agyDirectory(project);
    const client = await this.connect();
    if (!client.info.agentCapabilities?.sessionCapabilities?.list) throw unsupported();
    const found = new Map(), cursors = new Set();
    let cursor;
    do {
      const response = await client.request('session/list', { ...(project && { cwd: project }), ...(cursor && { cursor }) });
      if (!Array.isArray(response?.sessions)) throw agyError('temporarily_unavailable', 'agy_native_response_invalid');
      for (const row of response.sessions) {
        if (!idValue(row?.sessionId) || typeof row.cwd !== 'string' || !path.isAbsolute(row.cwd)) continue;
        // Discard every non-matching project before retaining titles or other metadata.
        const cwd = await agyDirectory(row.cwd).catch(() => null);
        if (!cwd || project && cwd !== project) continue;
        const info = { sessionId: row.sessionId, cwd, title: String(row.title || '').slice(0, 200),
          updatedAt: Date.parse(row.updatedAt || '') || 0 };
        const prior = found.get(row.sessionId);
        if (prior && prior.cwd !== cwd) throw mismatch();
        found.set(row.sessionId, info);
      }
      cursor = response.nextCursor;
      if (cursor != null && (typeof cursor !== 'string' || cursors.has(cursor) || cursors.size >= 100))
        throw agyError('temporarily_unavailable', 'agy_native_response_invalid');
      cursors.add(cursor);
    } while (cursor);
    for (const row of this.sessions.values())
      if (row.client === client && (!project || row.cwd === project) && !found.has(row.sessionId)) found.set(row.sessionId, this.meta(row));
    return [...found.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  meta({ sessionId, cwd, title, updatedAt }) { return { sessionId, cwd, title, updatedAt }; }
  validateRef(ref) {
    if (ref?.app !== AGY || ref.transportId !== AGY_TRANSPORT || !idValue(ref.threadId) || !ref.projectPath) throw mismatch();
  }

  async readSession(ref) {
    this.validateRef(ref);
    if (await agyDirectory(ref.projectPath) !== ref.projectPath) throw mismatch();
    const [row] = (await this.list(ref.projectPath)).filter(item => item.sessionId === ref.threadId);
    if (!row) throw agyError('binding_mismatch', 'native_session_missing');
    return row;
  }

  makeSession(client, info, result, rows = [], tools) {
    const row = { ...info, client, rows, tools, config: settings(result.configOptions) };
    this.sessions.set(row.sessionId, row);
    return row;
  }

  async createSession(project, beforeCreate, tools) {
    if (await agyDirectory(project) !== project) throw mismatch();
    const client = await this.connect();
    await beforeCreate?.();
    const result = await client.request('session/new', { cwd: project, mcpServers: tools ? [tools.config] : [] });
    if (!idValue(result?.sessionId) || this.sessions.has(result.sessionId))
      throw agyError('outcome_unknown', 'native_creation_identity_mismatch');
    const row = this.makeSession(client, { sessionId: result.sessionId, cwd: project, title: '', updatedAt: Date.now() }, result, [], tools);
    this.emit('catalog');
    return row;
  }

  async load(ref, tools) {
    this.validateRef(ref);
    if (await agyDirectory(ref.projectPath) !== ref.projectPath) throw mismatch();
    const client = await this.connect(), current = this.sessions.get(ref.threadId);
    if (current?.client === client) {
      if (current.cwd !== ref.projectPath || tools && current.tools !== tools) throw mismatch();
      return current;
    }
    const previous = this.loading.get(ref.threadId);
    if (previous) {
      if (previous.cwd !== ref.projectPath || tools && previous.tools !== tools) throw mismatch();
      return previous.promise;
    }
    const entry = { cwd: ref.projectPath, rows: [], tools };
    entry.promise = (async () => {
      if (!client.info.agentCapabilities?.loadSession) throw unsupported();
      const info = await this.readSession(ref);
      if (this.client !== client) throw agyError('temporarily_unavailable', 'agy_connection_closed');
      entry.client = client;
      const result = await client.request('session/load', { sessionId: ref.threadId, cwd: ref.projectPath, mcpServers: tools ? [tools.config] : [] });
      if (result?.sessionId && result.sessionId !== ref.threadId) throw mismatch();
      return this.makeSession(client, info, result || {}, entry.rows, tools);
    })().finally(() => { this.loading.delete(ref.threadId); });
    this.loading.set(ref.threadId, entry);
    return entry.promise;
  }

  async closeSession(ref, authorize) {
    if (this.active.has(ref.threadId)) throw busy();
    const row = await this.load(ref);
    if (row.tools && ref.origin !== 'fusion') throw agyError('definitely_not_applied', 'native_session_claimed');
    if (this.active.has(ref.threadId) || this.settingWrites.has(ref.threadId)) throw busy();
    if (!row.client.info.agentCapabilities?.sessionCapabilities?.close) throw unsupported();
    // Keep the record mapped while a native close is pending so another caller
    // cannot load and write this ID behind that close.
    this.settingWrites.add(ref.threadId);
    try {
      authorize?.();
      await row.client.request('session/close', { sessionId: row.sessionId });
      this.sessions.delete(row.sessionId);
      await row.tools?.close();
    } finally { this.settingWrites.delete(ref.threadId); }
    return { ok: true, action: 'close', thread_id: ref.threadId };
  }

  async readSetting(ref, kind) {
    const row = await this.load(ref);
    if (!row.config[kind]) throw unsupported();
    return row.config[kind];
  }

  async updateSetting(ref, kind, value, authorize) {
    const row = await this.load(ref), current = row.config[kind];
    if (row.tools && ref.origin !== 'fusion') throw agyError('definitely_not_applied', 'native_session_claimed');
    if (!current?.items.some(item => item.value === value)) throw agyError('definitely_not_applied', 'native_setting_not_available');
    if (this.active.has(ref.threadId) || this.settingWrites.has(ref.threadId)) throw busy();
    if (current.value === value) return current;
    this.settingWrites.add(ref.threadId);
    try {
      await authorize?.();
      const result = await row.client.request('session/set_config_option', { sessionId: ref.threadId, configId: current.id, value });
      const verified = settings(result?.configOptions)[kind];
      if (verified?.value !== value) throw agyError('outcome_unknown', 'native_settings_receipt_unconfirmed');
      row.config = settings(result.configOptions);
      this.emit('change', ref);
      return verified;
    } finally { this.settingWrites.delete(ref.threadId); }
  }

  changes(turn, terminal = false) {
    this.emit('change', turn.binding, turn, terminal);
  }

  accept(turn) {
    if (turn.accepted) return;
    turn.receiptTurnId = turn.nativeTurnId || turn.requestId;
    turn.accepted = true;
    turn.acceptance.resolve(true);
    this.changes(turn);
  }

  finish(turn, state, reason, result) {
    if (this.active.get(turn.binding.threadId) !== turn) return;
    turn.state = state;
    turn.pending.clear();
    turn.reason = reason;
    if (idValue(result?.resultId)) turn.resultId = result.resultId;
    turn.finishedAt = Date.now();
    turn.acceptance.resolve(turn.accepted === true);
    this.active.delete(turn.binding.threadId);
    diagnosticEvent('receipt', { reason: state === 'completed' ? 'native_turn_finished' : reason, thread_id: turn.binding.threadId,
      native_request_id: turn.requestId, observed_turn_id: turnId(turn) }, turn.diagnostic || null);
    turn.completion.resolve(turn);
    this.changes(turn, true);
    this.emit('catalog');
  }

  async start(ref, { requestId, content, beforeSubmit, diagnostic, tools }) {
    if (!idValue(requestId) || !Array.isArray(content) || !content.length)
      throw agyError('definitely_not_applied', 'invalid_task_prompt');
    const row = await this.load(ref), client = row.client;
    if (row.tools && (ref.origin !== 'fusion' || row.tools !== tools))
      throw agyError('definitely_not_applied', 'native_session_claimed');
    if (client.authRequired) throw agyError('definitely_not_applied', 'agy_authentication_failed');
    if (content.some(block => block.type === 'image') && !client.info.agentCapabilities?.promptCapabilities?.image
        || content.some(block => block.type === 'resource') && !client.info.agentCapabilities?.promptCapabilities?.embeddedContext)
      throw unsupported();
    if (this.active.has(ref.threadId) || this.settingWrites.has(ref.threadId)) throw busy();
    if (this.turns.has(requestId)) throw agyError('definitely_not_applied', 'operation_id_conflict');
    const turn = { binding: ref, client, requestId, startedAt: Date.now(), state: 'running', output: '',
      acceptance: Promise.withResolvers(), completion: Promise.withResolvers(), pending: new Map(), nativeTools: new Map(), diagnostic };
    this.active.set(ref.threadId, turn);
    this.turns.set(requestId, turn);
    try { await beforeSubmit?.(); }
    catch (error) { this.turns.delete(requestId); this.active.delete(ref.threadId); throw error; }
    if (this.turns.size > 256) {
      const oldest = [...this.turns.entries()].find(([, item]) => item.finishedAt);
      if (oldest) this.turns.delete(oldest[0]);
    }
    const user = { id: requestId, nativeId: null, role: 'user', blocks: content, requestId };
    turn.user = textOf(content);
    row.rows.push(user);
    row.updatedAt = turn.startedAt;
    void client.request('session/prompt', { sessionId: ref.threadId, prompt: content }, { id: requestId, timeout: 0 })
      .then(result => {
        if (this.active.get(ref.threadId) !== turn) return;
        if (idValue(result?.userMessageId)) turn.nativeMessageId = user.nativeId = result.userMessageId;
        if (idValue(result?.turnId)) turn.nativeTurnId = result.turnId;
        if (!['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'].includes(result?.stopReason)) {
          this.finish(turn, 'unknown', 'agy_native_response_invalid');
          return;
        }
        this.accept(turn);
        this.finish(turn, result.stopReason === 'cancelled' ? 'cancelled' : 'completed', result.stopReason, result);
      }, error => {
        if (!turn.accepted && row.rows.at(-1) === user && error.outcomeUnknown === false) row.rows.pop();
        const failed = error.code === 'agy_authentication_failed' || error.outcomeUnknown === false;
        this.finish(turn, failed ? 'failed' : 'unknown', error.code || 'agy_native_request_failed');
      });
    this.changes(turn);
    return turn;
  }

  async accepted(turn) {
    let timer;
    try {
      return turn.accepted || await Promise.race([turn.acceptance.promise,
        new Promise(resolve => { timer = setTimeout(() => resolve(false), this.ackMs); })]);
    } finally { clearTimeout(timer); }
  }

  update(client, { method, params }) {
    if (client !== this.client || method !== 'session/update' || !idValue(params?.sessionId)) return;
    const { sessionId, update } = params;
    if (!update || typeof update.sessionUpdate !== 'string') return;
    const loading = this.loading.get(sessionId), session = this.sessions.get(sessionId), turn = this.active.get(sessionId);
    if (loading?.client === client) { recordChunk(loading.rows, update); return; }
    if (!session || session.client !== client) return;
    if (update.sessionUpdate === 'config_option_update') session.config = settings(update.configOptions);
    if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string') session.title = update.title.slice(0, 200);
    if (!turn || turn.client !== client) return;
    turn.nativeObservedAt = Date.now();
    if (update.sessionUpdate === 'user_message_chunk') {
      const row = session.rows.findLast(item => item.requestId === turn.requestId);
      const id = transcriptIdentity(update);
      if (row && idValue(id) && !turn.nativeMessageId) row.nativeId = turn.nativeMessageId = id;
      this.accept(turn);
    } else {
      recordChunk(session.rows, update);
      if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate) && idValue(update.toolCallId)) {
        const previous = turn.nativeTools.get(update.toolCallId);
        turn.nativeTools.set(update.toolCallId, { ...previous, ...update });
      }
      if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        turn.output = (turn.output + textOf([update.content])).slice(-32000);
        turn.resultId = idValue(transcriptIdentity(update)) ? transcriptIdentity(update) : turn.resultId;
        this.accept(turn);
      } else if (['agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate)) this.accept(turn);
    }
    this.changes(turn);
  }

  requestPermission(client, row) {
    if (client === this.client && receiveAcpElicitation(client, row, id => this.active.get(id), turn => {
      this.accept(turn);
      turn.nativeObservedAt = Date.now();
      this.changes(turn);
    })) return;
    if (client !== this.client || row.method !== 'session/request_permission') { client.reject(row.id, -32601); return; }
    const turn = this.active.get(row.params?.sessionId), tool = row.params?.toolCall, options = row.params?.options;
    if (!turn || turn.client !== client || !idValue(tool?.toolCallId) || !Array.isArray(options)
        || !options.length || options.length > 20 || options.some(option => !idValue(option?.optionId))
        || new Set(options.map(option => option.optionId)).size !== options.length) {
      client.respond(row.id, { outcome: { outcome: 'cancelled' } }); return;
    }
    const id = 'agy-perm-' + digest(JSON.stringify([client.generation, turn.requestId, row.id]));
    if (turn.pending.has(id)) return;
    turn.pending.set(id, { id, kind: 'permission', requestId: row.id, toolUseId: tool.toolCallId,
      title: String(tool.title || '').slice(0, 240),
      command: agyToolCommand(tool),
      options: options.map(option => ({
        optionId: option.optionId, name: String(option.name || option.kind || '').slice(0, 120), kind: option.kind,
      })) });
    turn.nativeObservedAt = Date.now();
    this.accept(turn);
    this.changes(turn);
  }

  answer(turn, id, decision) {
    const request = turn.pending.get(id), active = this.active.get(turn.binding.threadId);
    if (!request || request.kind !== 'permission' || active !== turn || turn.client !== this.client)
      throw agyError('definitely_not_applied', 'native_approval_not_current');
    const kind = decision === 'once' ? 'allow_once' : decision === 'reject' ? 'reject_once' : '';
    const matches = request.options.filter(row => row.kind === kind);
    if (matches.length !== 1) throw agyError('definitely_not_applied', 'native_permission_option_not_once');
    turn.client.respond(request.requestId, { outcome: { outcome: 'selected', optionId: matches[0].optionId } });
    turn.pending.delete(id);
    this.changes(turn);
    return request;
  }

  cancel(turn) {
    if (this.active.get(turn.binding.threadId) !== turn || turn.client !== this.client || !turn.accepted)
      throw agyError('binding_mismatch', 'native_cancel_turn_changed');
    if (turn.cancelRequested) return;
    // A cancellation notification is sent only to this exact live session.
    turn.client.notify('session/cancel', { sessionId: turn.binding.threadId });
    turn.cancelRequested = true;
    this.changes(turn);
  }

  find(ref, requestId) {
    const turn = this.turns.get(requestId);
    return turn && turn.binding.threadId === ref.threadId && turn.binding.projectPath === ref.projectPath
      && turn.binding.deviceId === ref.deviceId ? turn : null;
  }
}

export const agy = new AgyRuntime();
registerDispatchActivity('agy-acp-direct', app => app !== AGY ? [] : [...agy.active.values()]
  .filter(turn => turn.accepted && turn.binding.origin === 'mcp-direct')
  .map(turn => ({ app, id: turn.requestId, owner: turn.binding.deviceId,
    threadId: turn.binding.threadId, project: turn.binding.projectPath,
    status: turn.pending.size ? 'WAITING' : 'RUNNING', boundAt: turn.startedAt,
    nativeObservedAt: turn.nativeObservedAt, nativeTurnId: turnId(turn), connectionGeneration: turn.client.generation })));
