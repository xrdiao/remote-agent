import { acpModeCategories, acpText as textOf, appendAcpUpdate, isAcpToolUpdate,
  normalizeAcpSettings, rememberAcpTool } from '../shared/acp-session-updates.mjs';
import { acpPromptTerminalState, pruneAcpTurnHistory } from '../shared/acp-records.mjs';
import { acceptAcpTurn, acpProbeDetails, observeAcp } from '../shared/acp-observation.mjs';
import { observeAcpElicitation, receiveAcpElicitation } from '../shared/acp-elicitation.mjs';
import { createHash } from 'node:crypto';
import { acpProjectMismatch as mismatch, acpProjectDirectory as dshDirectory,
  acpSessionMetadata, AcpRuntime, readAcpDirectory } from '../shared/acp-runtime.mjs';
import path from 'node:path';
import os from 'node:os';
import { DshClient, dshError } from './client.mjs';
import { timing } from '../../task-timing.mjs';
import { diagnosticEvent } from '../../agent/task-diagnostics.mjs';
import { registerDispatchActivity } from '../../core/driver.mjs';

export const DSH = 'dsh';
export const DSH_TRANSPORT = 'dsh:acp';
export const idValue = value => typeof value === 'string' && /^[\w.:-]{1,256}$/.test(value);
export const unsupported = () => dshError('unsupported', 'native_operation_unsupported');
export function rejectUnsupported() { throw unsupported(); }
const busy = () => dshError('definitely_not_applied', 'session_busy_or_waiting');
const settingValue = value => typeof value === 'string' && value.length > 0 && value.length <= 512
  && !/[\r\n\u0000]/.test(value);
const settings = rows => normalizeAcpSettings(rows, {
  categories: acpModeCategories, validId: settingValue, validCurrent: settingValue,
  includeDisabled: true, requireCurrentChoice: true,
});

export { dshDirectory };

export const turnId = turn => turn.receiptTurnId || turn.requestId;

const transcriptIdentity = update => update.messageId ?? update._meta?.messageId ?? update._meta?.dsh?.messageId;
const replay = {
  messageId(update) {
    const id = transcriptIdentity(update);
    return idValue(id) ? id : null;
  },
  validToolId: idValue,
  displayPrefix: 'dsh-replay-',
};

export function dshToolCommand(tool) {
  if (tool?.kind !== 'execute') return;
  const value = tool.rawInput?.command ?? tool.rawInput?.cmd ?? tool.rawInput?.CommandLine;
  return typeof value === 'string' && value.length <= 2000 ? value : undefined;
}

export class DshRuntime extends AcpRuntime {
  constructor({ connect = DshClient.connect, home = os.homedir(), ackMs = timing('dsh_acceptance') } = {}) {
    super({ connect, home, ackMs, retryMs: () => timing('dsh_reconnect') });
    this.sessions = new Map();
    this.loading = new Map();
    this.settingWrites = new Set();
  }

  onDisconnect(client) {
    for (const [id, row] of this.sessions) if (row.client === client) this.sessions.delete(id);
    for (const turn of this.active.values())
      if (turn.client === client) this.finish(turn, 'unknown', 'dsh_connection_closed');
  }

  async probe() {
    try {
      const client = await this.connect();
      return { available: true, protected: client.protected, version: client.info?.agentInfo?.version,
        protocolVersion: client.info?.protocolVersion, capabilities: client.info?.agentCapabilities,
        ...acpProbeDetails(client) };
    } catch (error) {
      return { available: false, reason: error.code || 'dsh_handshake_failed', protected: error.protected,
        ...acpProbeDetails(null, error) };
    }
  }

  async list(project) {
    if (project) project = await dshDirectory(project);
    const client = await this.connect();
    if (!client.info?.agentCapabilities?.sessionCapabilities?.list) throw unsupported();
    const found = await readAcpDirectory({ project,
      readPage: args => client.call('session/list', args),
      invalid: () => dshError('temporarily_unavailable', 'dsh_native_response_invalid'),
      async normalize(row) {
        if (!idValue(row?.sessionId) || typeof row.cwd !== 'string' || !path.isAbsolute(row.cwd)) return;
        const cwd = await dshDirectory(row.cwd).catch(() => null);
        if (!cwd || project && cwd !== project) return;
        return [row.sessionId, { sessionId: row.sessionId, cwd, ...acpSessionMetadata(row) }];
      },
    });
    for (const row of this.sessions.values())
      if (row.client === client && (!project || row.cwd === project) && !found.has(row.sessionId))
        found.set(row.sessionId, this.meta(row));
    return [...found.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  meta({ sessionId, cwd, title, updatedAt }) { return { sessionId, cwd, title, updatedAt }; }

  validateRef(ref) {
    if (ref?.app !== DSH || ref.transportId !== DSH_TRANSPORT || !idValue(ref.threadId) || !ref.projectPath) throw mismatch();
  }

  async readSession(ref) {
    this.validateRef(ref);
    if (await dshDirectory(ref.projectPath) !== ref.projectPath) throw mismatch();
    const [row] = (await this.list(ref.projectPath)).filter(item => item.sessionId === ref.threadId);
    if (!row) throw dshError('binding_mismatch', 'native_session_missing');
    return row;
  }

  makeSession(client, info, result, rows = []) {
    const row = { ...info, client, rows, config: settings(result?.configOptions) };
    this.sessions.set(row.sessionId, row);
    return row;
  }

  async createSession(project, beforeCreate) {
    if (await dshDirectory(project) !== project) throw mismatch();
    const client = await this.connect();
    await beforeCreate?.();
    const result = await client.call('session/new', { cwd: project, mcpServers: [] });
    if (!idValue(result?.sessionId) || this.sessions.has(result.sessionId))
      throw dshError('outcome_unknown', 'dsh_native_creation_identity_mismatch');
    const row = this.makeSession(client, { sessionId: result.sessionId, cwd: project, title: '', updatedAt: Date.now() }, result);
    this.emit('catalog', this.meta(row));
    return row;
  }

  async load(ref) {
    this.validateRef(ref);
    if (await dshDirectory(ref.projectPath) !== ref.projectPath) throw mismatch();
    const client = await this.connect(), current = this.sessions.get(ref.threadId);
    if (current?.client === client) {
      if (current.cwd !== ref.projectPath) throw mismatch();
      return current;
    }
    const previous = this.loading.get(ref.threadId);
    if (previous) {
      if (previous.cwd !== ref.projectPath) throw mismatch();
      return previous.promise;
    }
    const entry = { cwd: ref.projectPath, rows: [] };
    entry.promise = (async () => {
      if (!client.info?.agentCapabilities?.loadSession) throw unsupported();
      const info = await this.readSession(ref);
      if (this.client !== client) throw dshError('temporarily_unavailable', 'dsh_connection_closed');
      entry.client = client;
      const result = await client.call('session/load', { sessionId: ref.threadId, cwd: ref.projectPath, mcpServers: [] });
      if (result?.sessionId && result.sessionId !== ref.threadId) throw mismatch();
      return this.makeSession(client, info, result || {}, entry.rows);
    })().finally(() => { this.loading.delete(ref.threadId); });
    this.loading.set(ref.threadId, entry);
    return entry.promise;
  }

  async closeSession(ref, authorize) {
    if (this.active.has(ref.threadId)) throw busy();
    const row = await this.load(ref);
    if (this.active.has(ref.threadId) || this.settingWrites.has(ref.threadId)) throw busy();
    if (!row.client.info?.agentCapabilities?.sessionCapabilities?.close) throw unsupported();
    this.settingWrites.add(ref.threadId);
    try {
      authorize?.();
      await row.client.call('session/close', { sessionId: row.sessionId });
      this.sessions.delete(row.sessionId);
    } finally { this.settingWrites.delete(ref.threadId); }
    this.emit('catalog');
    return { ok: true, action: 'close', thread_id: ref.threadId };
  }

  async archiveSession(ref, authorize) {
    if (this.active.has(ref.threadId)) throw busy();
    const row = await this.load(ref);
    if (this.active.has(ref.threadId) || this.settingWrites.has(ref.threadId)) throw busy();
    if (!row.client.info?.agentCapabilities?.sessionCapabilities?.delete) throw unsupported();
    this.settingWrites.add(ref.threadId);
    try {
      authorize?.();
      await row.client.call('session/delete', { sessionId: row.sessionId });
      this.sessions.delete(row.sessionId);
    } finally { this.settingWrites.delete(ref.threadId); }
    this.emit('catalog');
    return { ok: true, action: 'archive', archived: true, confirmed: true, thread_id: ref.threadId };
  }

  async readSetting(ref, kind) {
    const row = await this.load(ref);
    if (!row.config[kind]) throw unsupported();
    return row.config[kind];
  }

  async updateSetting(ref, kind, value, authorize) {
    const row = await this.load(ref), current = row.config[kind];
    if (!current?.items.some(item => item.value === value))
      throw dshError('definitely_not_applied', 'native_setting_not_available');
    if (this.active.has(ref.threadId) || this.settingWrites.has(ref.threadId)) throw busy();
    if (current.value === value) return current;
    this.settingWrites.add(ref.threadId);
    try {
      await authorize?.();
      const result = await row.client.call('session/set_config_option', { sessionId: ref.threadId, configId: current.id, value });
      const verified = settings(result?.configOptions)[kind];
      if (verified?.value !== value) throw dshError('outcome_unknown', 'native_settings_receipt_unconfirmed');
      row.config = settings(result.configOptions);
      this.emit('change', ref);
      return verified;
    } finally { this.settingWrites.delete(ref.threadId); }
  }

  changed(turn, terminal = false) { this.emit('change', turn.binding, turn, terminal); }

  accept(turn) {
    if (!acceptAcpTurn(turn)) return;
    turn.receiptTurnId = turn.nativeTurnId || turn.requestId;
    this.changed(turn);
  }

  finish(turn, state, reason, result) {
    if (this.active.get(turn.binding.threadId) !== turn) return;
    observeAcpElicitation(turn, reason);
    turn.state = state;
    turn.pending.clear();
    turn.reason = reason;
    if (idValue(result?.resultId)) turn.resultId = result.resultId;
    turn.finishedAt = Date.now();
    turn.acceptance.resolve(turn.accepted === true);
    this.active.delete(turn.binding.threadId);
    diagnosticEvent('receipt', { reason: state === 'completed' ? 'native_turn_finished' : reason,
      thread_id: turn.binding.threadId, native_request_id: turn.requestId, observed_turn_id: turnId(turn) }, turn.diagnostic || null);
    turn.completion.resolve(turn);
    this.changed(turn, true);
    this.emit('catalog');
  }

  async start(ref, { requestId, content, beforeSubmit, diagnostic }) {
    if (!idValue(requestId) || !Array.isArray(content) || !content.length)
      throw dshError('definitely_not_applied', 'invalid_task_prompt');
    const row = await this.load(ref), client = row.client;
    if (content.some(block => block.type === 'image') && !client.info?.agentCapabilities?.promptCapabilities?.image
        || content.some(block => block.type === 'resource') && !client.info?.agentCapabilities?.promptCapabilities?.embeddedContext)
      throw unsupported();
    if (this.active.has(ref.threadId) || this.settingWrites.has(ref.threadId)) throw busy();
    if (this.turns.has(requestId)) throw dshError('definitely_not_applied', 'operation_id_conflict');
    const turn = { binding: ref, client, requestId, startedAt: Date.now(), state: 'running', output: '',
      acceptance: Promise.withResolvers(), completion: Promise.withResolvers(), pending: new Map(),
      nativeTools: new Map(), diagnostic };
    this.active.set(ref.threadId, turn);
    this.turns.set(requestId, turn);
    try { await beforeSubmit?.(); }
    catch (error) { this.turns.delete(requestId); this.active.delete(ref.threadId); throw error; }
    pruneAcpTurnHistory(this.turns, item => item.finishedAt);
    const user = { id: requestId, nativeId: null, role: 'user', blocks: content, requestId };
    turn.user = textOf(content);
    row.rows.push(user);
    row.updatedAt = turn.startedAt;
    void client.call('session/prompt', { sessionId: ref.threadId, prompt: content }, { id: requestId, timeout: 0 })
      .then(result => {
        if (this.active.get(ref.threadId) !== turn) return;
        if (idValue(result?.userMessageId)) turn.nativeMessageId = user.nativeId = result.userMessageId;
        if (idValue(result?.turnId)) turn.nativeTurnId = result.turnId;
        const state = acpPromptTerminalState(result?.stopReason);
        if (!state) {
          this.finish(turn, 'unknown', 'dsh_native_response_invalid');
          return;
        }
        this.accept(turn);
        this.finish(turn, state, result.stopReason, result);
      }, error => {
        if (!turn.accepted && row.rows.at(-1) === user && error.outcomeUnknown === false) row.rows.pop();
        const failed = error.outcomeUnknown === false;
        this.finish(turn, failed ? 'failed' : 'unknown', error.code || 'dsh_native_request_failed');
      });
    this.changed(turn);
    return turn;
  }

  accepted(turn) { return turn.accepted || observeAcp(turn.acceptance.promise, this.ackMs, false); }

  update(client, { method, params }) {
    if (client !== this.client || method !== 'session/update' || !idValue(params?.sessionId)) return;
    const { sessionId, update } = params;
    if (!update || typeof update.sessionUpdate !== 'string') return;
    const loading = this.loading.get(sessionId), session = this.sessions.get(sessionId), turn = this.active.get(sessionId);
    if (loading?.client === client) { appendAcpUpdate(loading.rows, update, replay); return; }
    if (!session || session.client !== client) return;
    if (update.sessionUpdate === 'config_option_update') session.config = settings(update.configOptions);
    if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string') session.title = update.title.slice(0, 200);
    if (!turn || turn.client !== client) {
      appendAcpUpdate(session.rows, update, replay);
      if (update.sessionUpdate === 'session_info_update' || update.sessionUpdate === 'config_option_update') this.emit('catalog');
      return;
    }
    turn.nativeObservedAt = Date.now();
    if (!turn.accepted && client.pending.get(turn.requestId)?.method === 'session/prompt') this.accept(turn);
    observeAcpElicitation(turn, update.sessionUpdate);
    if (update.sessionUpdate === 'user_message_chunk') {
      const row = session.rows.findLast(item => item.requestId === turn.requestId);
      const id = transcriptIdentity(update);
      if (row && idValue(id) && !turn.nativeMessageId) row.nativeId = turn.nativeMessageId = id;
      this.accept(turn);
    } else {
      appendAcpUpdate(session.rows, update, replay);
      if (isAcpToolUpdate(update) && idValue(update.toolCallId)) rememberAcpTool(turn.nativeTools, update);
      if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        turn.output = (turn.output + textOf([update.content])).slice(-32000);
        this.accept(turn);
      } else if (['agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate)) this.accept(turn);
    }
    this.changed(turn);
  }

  onRequest(client, frame) { return this.requestPermission(client, frame); }

  requestPermission(client, row) {
    const prompt = id => {
      const turn = this.active.get(id);
      if (turn?.client === client && client.pending.get(turn.requestId)?.method === 'session/prompt') return turn;
    };
    if (client === this.client && receiveAcpElicitation(client, row, prompt, turn => {
      this.accept(turn);
      turn.nativeObservedAt = Date.now();
      this.changed(turn);
    })) return;
    if (client !== this.client || row.method !== 'session/request_permission') { client.reject(row.id); return; }
    const turn = prompt(row.params?.sessionId), tool = row.params?.toolCall, options = row.params?.options;
    if (!turn || !idValue(tool?.toolCallId) || !Array.isArray(options)
        || !options.length || options.length > 20 || options.some(option => !idValue(option?.optionId))
        || new Set(options.map(option => option.optionId)).size !== options.length) {
      client.respond(row.id, { outcome: { outcome: 'cancelled' } }); return;
    }
    const id = 'dsh-perm-' + createHash('sha256').update(JSON.stringify([client.generation, turn.requestId, row.id])).digest('hex');
    if (turn.pending.has(id)) return;
    turn.pending.set(id, { id, kind: 'permission', requestId: row.id, toolUseId: tool.toolCallId, sessionId: row.params.sessionId,
      title: String(tool.title || '').slice(0, 240), command: dshToolCommand(tool),
      options: options.map(option => ({ optionId: option.optionId, name: String(option.name || option.kind || '').slice(0, 120), kind: option.kind })) });
    turn.nativeObservedAt = Date.now();
    this.accept(turn);
    this.changed(turn);
  }

  answer(turn, id, decision) {
    const request = turn.pending.get(id), active = this.active.get(turn.binding.threadId);
    if (!request || request.kind !== 'permission' || active !== turn || turn.client !== this.client)
      throw dshError('definitely_not_applied', 'native_approval_not_current');
    const kind = decision === 'once' ? 'allow_once' : decision === 'reject' ? 'reject_once' : '';
    const matches = request.options.filter(row => row.kind === kind);
    if (matches.length !== 1) throw dshError('definitely_not_applied', 'native_permission_option_not_once');
    turn.client.respond(request.requestId, { outcome: { outcome: 'selected', optionId: matches[0].optionId } });
    turn.pending.delete(id);
    this.changed(turn);
    return request;
  }

  cancel(turn) {
    if (this.active.get(turn.binding.threadId) !== turn || turn.client !== this.client || !turn.accepted)
      throw dshError('binding_mismatch', 'native_cancel_turn_changed');
    if (turn.cancelRequested) return;
    turn.client.notify('session/cancel', { sessionId: turn.binding.threadId });
    turn.cancelRequested = true;
    this.changed(turn);
  }

  find(ref, requestId) {
    const turn = this.turns.get(requestId);
    return turn && turn.binding.threadId === ref.threadId && turn.binding.projectPath === ref.projectPath
      && turn.binding.deviceId === ref.deviceId ? turn : null;
  }

  owns(turn) { return this.active.get(turn.binding.threadId) === turn && !turn.client.closed; }
  supportsArchive(client = this.client) { return Boolean(client?.info?.agentCapabilities?.sessionCapabilities?.delete); }
}

export const dsh = new DshRuntime();
registerDispatchActivity('dsh-acp-direct', app => app !== DSH ? [] : [...dsh.active.values()]
  .filter(turn => turn.accepted && turn.binding.origin === 'mcp-direct')
  .map(turn => ({ app, id: turn.requestId, owner: turn.binding.deviceId,
    threadId: turn.binding.threadId, project: turn.binding.projectPath,
    status: turn.pending.size ? 'WAITING' : 'RUNNING', boundAt: turn.startedAt,
    nativeObservedAt: turn.nativeObservedAt, nativeTurnId: turnId(turn), connectionGeneration: turn.client.generation })));
