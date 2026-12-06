import { acceptAcpTurn, observeAcp, ownsAcpTurn } from '../../shared/acp-observation.mjs';
import { observeAcpElicitation, receiveAcpElicitation } from '../../shared/acp-elicitation.mjs';
import { isDeepStrictEqual } from 'node:util';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { timing } from '../../../task-timing.mjs';
import { diagnosticEvent } from '../../../agent/task-diagnostics.mjs';
import { dispatchQueueChanged } from '../../../agent/dispatch-capacity.mjs';
import { acpError } from '../../shared/acp-stdio-client.mjs';
import { GROK_TRANSPORT, GROK_WINDOW, GrokAcpClient, nativeGrokId, requestIdValue } from './client.mjs';

const prefix = 'acp/grok/';
const rawId = value => typeof value === 'string' && value.startsWith(prefix) && nativeGrokId(value.slice(prefix.length))
  ? value.slice(prefix.length) : null;
export const isGrokThread = value => !!rawId(value);
export const grokBinding = (deviceId, projectPath, threadId, origin) => ({
  bindingVersion: 1, app: 'cursor', transportId: GROK_TRANSPORT, windowId: GROK_WINDOW,
  deviceId, projectPath, threadId, nativeSessionId: rawId(threadId), ...(origin && { origin }),
});
const unavailable = code => acpError('temporarily_unavailable', code);
const refused = code => acpError('definitely_not_applied', code);
const unknown = code => acpError('outcome_unknown', code);
const mismatch = () => acpError('binding_mismatch', 'native_project_context_mismatch');

export async function grokProject(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw mismatch();
  const directory = await realpath(value).catch(() => null);
  if (!directory || !(await stat(directory).catch(() => null))?.isDirectory()) throw mismatch();
  return directory;
}

export const grokText = blocks => blocks.filter(block => block?.type === 'text').map(block => block.text || '').join('');
const roles = { user_message_chunk: 'user', agent_message_chunk: 'assistant', agent_thought_chunk: 'thinking' };
const toolIdValue = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !value.includes('\0');
const stopStates = { end_turn: 'completed', cancelled: 'cancelled', refusal: 'failed', max_tokens: 'failed', max_turn_requests: 'failed' };

function append(rows, update) {
  const { sessionUpdate, content, toolCallId } = update;
  const role = roles[sessionUpdate];
  if (role && content?.type) {
    const id = requestIdValue(update._meta?.messageId) ? update._meta.messageId : null;
    const last = rows.at(-1);
    if (last?.role === role && last.nativeId === id) last.blocks.push(content);
    else rows.push({ id: id || 'grok-display-' + rows.length, nativeId: id, role, blocks: [content] });
  } else if (['tool_call', 'tool_call_update'].includes(sessionUpdate) && toolIdValue(toolCallId)) {
    let row = rows.findLast(item => item.tool?.toolCallId === toolCallId);
    if (!row) rows.push(row = { id: toolCallId, nativeId: toolCallId, role: 'tool', blocks: [], tool: {} });
    Object.assign(row.tool, update);
  }
}

const choice = (value, label, current) => ({ id: value, value, label: String(label || value), checked: current === value });
function options(result, previous = {}) {
  const kinds = { model: 'model', thought_level: 'effort' };
  const configs = Array.isArray(result.configOptions) ? Object.fromEntries(result.configOptions.flatMap(option => {
    const kind = Object.hasOwn(kinds, option.category) && kinds[option.category];
    if (!kind || !requestIdValue(option.id) || !requestIdValue(option.currentValue)) return [];
    const items = (option.options || []).flatMap(group => group.options || [group])
      .filter(row => requestIdValue(row.value) && !row.disabled)
      .map(row => choice(row.value, row.name, option.currentValue));
    return [[kind, { id: option.id, kind, value: option.currentValue, items }]];
  })) : { ...previous };
  const { currentModeId, availableModes } = result.modes || {};
  if (requestIdValue(currentModeId) && Array.isArray(availableModes))
    configs.permission = { id: 'mode', kind: 'permission', value: currentModeId, items: availableModes
      .filter(row => requestIdValue(row.id)).map(row => choice(row.id, row.name, currentModeId)) };
  else if (previous.permission) configs.permission = previous.permission;
  return configs;
}

export class GrokAcpRuntime extends EventEmitter {
  constructor({ connect = GrokAcpClient.connect, home = os.homedir(), ackMs = timing('cursor_acp_acceptance') } = {}) {
    super();
    this.connectNative = connect;
    this.home = home;
    this.ackMs = ackMs;
    this.active = new Map();
    this.routingSettings = new Map();
    this.turns = new Map();
    this.fresh = new Map();
    this.loaded = new Map();
    this.locks = new Set();
  }

  connect() {
    if (this.client && !this.client.closed) return Promise.resolve(this.client);
    if (this.retryAt > Date.now()) return Promise.reject(this.unavailable);
    this.connecting ||= this.connectNative({ cwd: this.home }).then(client => {
      this.client = client;
      client.on('notification', frame => this.update(client, frame));
      client.on('request', frame => this.permission(client, frame));
      client.once('disconnect', () => {
        if (this.client !== client) return;
        this.client = null;
        this.fresh.clear();
        for (const turn of this.active.values())
          if (turn.client === client) this.finish(turn, 'unknown', 'grok_acp_connection_closed');
      });
      return client;
    }).catch(error => {
      this.unavailable = error;
      this.retryAt = Date.now() + timing('cursor_acp_probe');
      throw error;
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  close() { this.client?.close(); }

  releaseUnauthenticated(client, error) {
    if (client !== this.client || !client.authenticationRequired || this.active.size) return;
    this.unavailable = Object.assign(error, { protected: client.protected, version: client.version });
    this.retryAt = Date.now() + timing('cursor_acp_probe');
    client.close();
  }

  async probe() {
    let client;
    try {
      client = await this.connect();
      // ACP initialize advertises authentication options before sign-in.
      if (!client.authenticationRequired && (!this.lastProbe || this.lastProbe.client !== client
          || Date.now() - this.lastProbe.at >= timing('cursor_acp_probe'))) {
        const pending = client.call('session/list', { cwd: this.home }).then(result => {
          if (!Array.isArray(result?.sessions)) throw unavailable('grok_acp_receipt_invalid');
        });
        this.lastProbe = { client, at: Date.now(), pending };
      }
      await this.lastProbe?.pending;
      if (client.authenticationRequired) throw unavailable('grok_acp_authentication_required');
      return { available: true, protected: client.protected, version: client.version, protocolVersion: client.info.protocolVersion,
        capabilities: client.info.agentCapabilities };
    } catch (error) {
      if (client) this.releaseUnauthenticated(client, error);
      return { available: false, reason: error.code || 'grok_acp_handshake_failed',
        protected: client?.protected ?? error.protected, version: client?.version ?? error.version };
    }
  }

  routingConfig(id, project) {
    const row = this.routingSettings.get(id);
    return row?.project === project && row.client === this.client && !row.client.closed ? row.config : undefined;
  }

  rememberRoutingConfig(id, project, client, config) {
    this.routingSettings.delete(id);
    this.routingSettings.set(id, { project, client, config });
    if (this.routingSettings.size > 128) this.routingSettings.delete(this.routingSettings.keys().next().value);
  }

  async list(project) {
    if (project) project = await grokProject(project);
    const client = await this.connect(), rows = new Map(), cursors = new Set();
    let cursor;
    do {
      const page = await client.call('session/list', { ...(project && { cwd: project }), ...(cursor && { cursor }) }).catch(error => {
        if (error.code === 'grok_acp_authentication_required') this.releaseUnauthenticated(client, error);
        throw error;
      });
      if (!Array.isArray(page?.sessions)) throw unavailable('grok_acp_receipt_invalid');
      for (const row of page.sessions) {
        if (!nativeGrokId(row?.sessionId) || !path.isAbsolute(typeof row.cwd === 'string' ? row.cwd : '')) continue;
        if (project && path.normalize(row.cwd) !== project) continue;
        const cwd = await grokProject(row.cwd).catch(() => null);
        if (!cwd || project && cwd !== project) continue;
        const id = prefix + row.sessionId;
        if (rows.has(id) && rows.get(id).cwd !== cwd) throw mismatch();
        rows.set(id, { id, cwd, title: String(row.title || '').slice(0, 200), updatedAt: Date.parse(row.updatedAt || '') || 0 });
      }
      cursor = page.nextCursor;
      if (cursor != null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor) || cursors.size >= 100))
        throw unavailable('grok_acp_receipt_invalid');
      cursors.add(cursor);
    } while (cursor);
    for (const [id, entry] of this.fresh)
      if (!rows.has(id) && (!project || project === entry.cwd))
        rows.set(id, { id, cwd: entry.cwd, title: '', updatedAt: entry.updatedAt });
    return [...rows.values()];
  }

  assertBinding(binding) {
    if (binding?.app !== 'cursor' || binding.transportId !== GROK_TRANSPORT || binding.windowId !== GROK_WINDOW
        || !isGrokThread(binding.threadId)) throw mismatch();
  }

  async exact(binding) {
    this.assertBinding(binding);
    if (await grokProject(binding.projectPath) !== binding.projectPath) throw mismatch();
    const fresh = this.fresh.get(binding.threadId);
    if (fresh?.cwd === binding.projectPath && fresh.client === this.client && !fresh.client.closed) return fresh;
    const row = (await this.list(binding.projectPath)).find(row => row.id === binding.threadId);
    if (!row) throw acpError('binding_mismatch', 'native_session_missing');
    return row;
  }

  async create(binding, authorize, mcpServers = []) {
    const cwd = await grokProject(binding.projectPath), client = await this.connect();
    if (cwd !== binding.projectPath) throw mismatch();
    await authorize?.();
    const result = await client.call('session/new', { cwd, mcpServers });
    if (!nativeGrokId(result?.sessionId)) throw unknown('native_creation_identity_mismatch');
    const id = prefix + result.sessionId;
    // Grok's native directory omits an empty session until its first prompt.
    this.fresh.set(id, { id, cwd, client, rows: [], config: options(result), mcpServers, updatedAt: Date.now(), provisional: true });
    this.emit('directory');
    return { ...binding, threadId: id, nativeSessionId: result.sessionId };
  }

  async release(client, id) {
    if (client.closed) return;
    const result = await client.call('session/close', { sessionId: rawId(id) });
    const state = result?._meta?.['x.ai/closeOutcome'];
    if (state !== 'closed' && state !== 'notResident') throw unknown('grok_acp_receipt_invalid');
  }

  async access(binding, action, mcpServers = []) {
    this.assertBinding(binding);
    const id = binding.threadId;
    if (this.locks.has(id) || this.active.has(id)) throw refused('session_busy_or_waiting');
    this.locks.add(id);
    let held;
    try {
      const row = await this.exact(binding), client = await this.connect();
      const state = row.provisional ? row : { client, rows: [], config: {} };
      if (row.provisional && mcpServers.length && !isDeepStrictEqual(row.mcpServers, mcpServers))
        throw refused('grok_acp_fusion_mcp_configuration_mismatch');
      this.loaded.set(id, state);
      if (!row.provisional) {
        try {
          const result = await client.call('session/load', { cwd: binding.projectPath, sessionId: rawId(id), mcpServers });
          held = client;
          state.config = options(result, state.config);
        } catch (error) {
          if (error.outcomeUnknown) client.close();
          throw refused(error.code || 'grok_acp_request_failed');
        }
      }
      const result = await action(state, client);
      this.rememberRoutingConfig(id, binding.projectPath, client, state.config);
      return result;
    } finally {
      this.loaded.delete(id);
      try { if (held && !this.active.has(id)) await this.release(held, id).catch(() => held.close()); }
      finally { this.locks.delete(id); }
    }
  }

  history(binding) {
    this.assertBinding(binding);
    const running = this.active.get(binding.threadId);
    if (running?.binding.projectPath === binding.projectPath && running.rows) return { rows: running.rows, config: running.config };
    return this.access(binding, ({ rows, config }) => ({ rows, config }));
  }

  async setConfig(client, id, state, kind, value) {
    const setting = state.config[kind];
    if (!setting?.items.some(item => item.value === value)) throw refused('native_setting_not_available');
    if (setting.value === value) return setting;
    if (kind === 'permission') {
      const mode = Promise.withResolvers();
      state.modeWrite = { value, confirm: mode.resolve };
      try {
        await client.call('session/set_mode', { sessionId: rawId(id), modeId: value });
        await observeAcp(mode.promise, timing('settings_readback'));
      } finally { delete state.modeWrite; }
    } else {
      const result = await client.call('session/set_config_option', { sessionId: rawId(id), configId: setting.id, value });
      state.config = options(result, state.config);
    }
    if (state.config[kind]?.value !== value) throw unknown('native_settings_receipt_unconfirmed');
    return state.config[kind];
  }

  setSetting(binding, kind, value, authorize) {
    return this.access(binding, async (state, client) => {
      await authorize?.();
      return this.setConfig(client, binding.threadId, state, kind, value);
    });
  }

  async closeSession(binding, authorize) {
    this.assertBinding(binding);
    const id = binding.threadId;
    if (this.locks.has(id) || this.active.has(id)) throw refused('session_busy_or_waiting');
    this.locks.add(id);
    try {
      const row = await this.exact(binding);
      await authorize?.();
      if (row.provisional) {
        await this.release(row.client, id);
        this.fresh.delete(id);
        this.emit('directory');
      }
      return { closed: true, persisted: !row.provisional };
    } finally { this.locks.delete(id); }
  }

  start(binding, { requestId, content, model, effort, authorize, beforeSubmit, mcpServers = [] }) {
    if (!requestIdValue(requestId) || !Array.isArray(content) || !content.length) throw refused('invalid_task_prompt');
    const id = binding.threadId;
    return this.access(binding, async (state, client) => {
      if (this.turns.has(requestId)) throw refused('operation_id_conflict');
      if (state.mcpServers?.length && !isDeepStrictEqual(state.mcpServers, mcpServers))
        throw refused('grok_acp_fusion_mcp_configuration_mismatch');
      await authorize?.();
      try {
        if (model) await this.setConfig(client, id, state, 'model', model);
        if (effort) await this.setConfig(client, id, state, 'effort', effort);
      } catch (error) { throw refused(error.code || 'native_settings_receipt_unconfirmed'); }
      await beforeSubmit?.();
      // Grok supplies the user message ID in replay and the prompt ID on
      // completion. While running, the original JSON-RPC request is stable.
      const turn = { binding, client, requestId, rows: state.rows, config: state.config, output: '',
        user: grokText(content), state: 'running', accepted: false, terminal: false, pending: new Map(), approvals: new Map(),
        acceptance: Promise.withResolvers(), completion: Promise.withResolvers(), observedAt: Date.now(), startedAt: Date.now() };
      this.active.set(id, turn);
      this.turns.set(requestId, turn);
      if (this.turns.size > 256) {
        const old = [...this.turns.values()].find(value => value.terminal);
        if (old) this.turns.delete(old.requestId);
      }
      turn.rows.push({ id: 'grok-submitted-' + requestId, nativeId: null, role: 'user', blocks: content });
      void client.call('session/prompt', { sessionId: rawId(id), prompt: content }, { id: requestId, timeout: 0 })
        .then(result => this.finalize(turn, result), error => this.finish(turn,
          error.outcomeUnknown ? 'unknown' : 'failed', error.code || 'grok_acp_request_failed'));
      this.changed(turn);
      return turn;
    }, mcpServers);
  }

  find(binding, requestId) {
    const turn = this.turns.get(requestId);
    return turn?.binding.threadId === binding.threadId && turn.binding.projectPath === binding.projectPath
      && turn.binding.deviceId === binding.deviceId ? turn : null;
  }

  update(client, { method, params }) {
    if (client !== this.client || method !== 'session/update' || !nativeGrokId(params?.sessionId) || !params.update) return;
    const id = prefix + params.sessionId, loaded = this.loaded.get(id), turn = this.active.get(id), update = params.update;
    const state = turn && !turn.terminal ? turn : loaded;
    if (!state || state.client !== client) return;
    if (update.sessionUpdate === 'current_mode_update') {
      const mode = state.config.permission;
      if (mode?.items.some(row => row.value === update.currentModeId)) {
        state.config.permission = { ...mode, value: update.currentModeId,
          items: mode.items.map(row => ({ ...row, checked: row.value === update.currentModeId })) };
        if (state.modeWrite?.value === update.currentModeId) state.modeWrite.confirm();
      }
    }
    if (update.sessionUpdate === 'config_option_update') state.config = options(update, state.config);
    if (state === turn && ['config_option_update', 'current_mode_update'].includes(update.sessionUpdate))
      this.rememberRoutingConfig(id, turn.binding.projectPath, client, state.config);
    if (state !== turn) { append(state.rows, update); return; }
    if (update.sessionUpdate === 'user_message_chunk') return;
    if (roles[update.sessionUpdate] || update.sessionUpdate === 'tool_call') acceptAcpTurn(turn);
    if (update.sessionUpdate === 'agent_message_chunk')
      turn.output = (turn.output + grokText([update.content])).slice(-32000);
    if (update.sessionUpdate === 'tool_call_update' && ['in_progress', 'completed', 'failed'].includes(update.status)) {
      turn.approvals.get(update.toolCallId)?.resolve(update.toolCallId);
      turn.approvals.delete(update.toolCallId);
    }
    observeAcpElicitation(turn, update.sessionUpdate);
    append(turn.rows, update);
    turn.observedAt = Date.now();
    this.changed(turn);
  }

  permission(client, frame) {
    if (receiveAcpElicitation(client, frame, id => this.active.get(prefix + id), turn => {
      acceptAcpTurn(turn);
      turn.observedAt = Date.now();
      this.changed(turn);
    })) return;
    if (frame.method !== 'session/request_permission') return client.reject(frame.id);
    const raw = frame.params?.sessionId, turn = nativeGrokId(raw) && this.active.get(prefix + raw);
    const wireId = frame.id, tool = frame.params?.toolCall, list = frame.params?.options;
    const numeric = Number.isSafeInteger(wireId) && wireId >= 0;
    // The ledger requires a nontrivial string ID. Keep distinct JSON-RPC
    // number and string identities, and answer the original wire ID.
    const id = numeric ? 'grok:n:' + wireId : requestIdValue(wireId)
      ? 'grok:s:' + createHash('sha256').update(wireId).digest('hex') : null;
    if (!turn || turn.client !== client || !this.owns(turn) || !id
        || !toolIdValue(tool?.toolCallId) || !Array.isArray(list) || list.length > 20
        || list.some(row => !requestIdValue(row?.optionId)) || new Set(list.map(row => row.optionId)).size !== list.length
        || turn.pending.has(id)) {
      client.respond(wireId, { outcome: { outcome: 'cancelled' } });
      return;
    }
    const options = list.filter(row => ['allow_once', 'reject_once'].includes(row.kind));
    if (!options.length) {
      client.respond(wireId, { outcome: { outcome: 'cancelled' } });
      return;
    }
    acceptAcpTurn(turn);
    turn.pending.set(id, { id, wireId, toolId: tool.toolCallId, title: String(tool.title || 'Grok'),
      command: tool.kind === 'execute' && typeof tool.rawInput?.command === 'string' ? tool.rawInput.command : undefined, options });
    turn.observedAt = Date.now();
    this.changed(turn);
  }

  owns(turn) { return ownsAcpTurn(this.active, turn); }
  accepted(turn) { return turn.accepted || observeAcp(turn.acceptance.promise, this.ackMs, false); }
  cancel(turn) {
    if (!this.owns(turn)) throw refused('cannot_prove_active_native_acp_turn_for_cancel');
    if (turn.cancelSent) return;
    turn.client.notify('session/cancel', { sessionId: rawId(turn.binding.threadId) });
    turn.cancelSent = true;
  }

  answer(turn, id, decision) {
    const request = turn.pending.get(id), kind = { once: 'allow_once', reject: 'reject_once' }[decision];
    const choices = request?.options?.filter(row => row.kind === kind);
    if (!this.owns(turn) || !turn.accepted || choices?.length !== 1 || !kind)
      throw refused('native_approval_not_current');
    const progress = Promise.withResolvers();
    turn.approvals.set(request.toolId, { ...progress, decision });
    try { turn.client.respond(request.wireId, { outcome: { outcome: 'selected', optionId: choices[0].optionId } }); }
    catch (error) { turn.approvals.delete(request.toolId); throw error; }
    turn.pending.delete(id);
    this.changed(turn);
    return { ...request, proof: progress.promise };
  }
  approvalEvidence(request) { return observeAcp(request.proof, this.ackMs); }

  finalize(turn, result) {
    if (turn.terminal) return;
    const meta = result?._meta;
    const state = result?.stopReason && Object.hasOwn(stopStates, result.stopReason) && stopStates[result.stopReason];
    if (!state || meta?.sessionId !== rawId(turn.binding.threadId) || !requestIdValue(meta.promptId))
      return this.finish(turn, 'unknown', 'grok_acp_receipt_invalid');
    // JSON-RPC already matched our wire ID. Grok's _meta.requestId is its
    // own native prompt identifier, not the client's JSON-RPC ID.
    acceptAcpTurn(turn);
    turn.resultId = meta.promptId;
    this.finish(turn, state, result.stopReason);
  }

  finish(turn, state, reason) {
    if (turn.terminal) return;
    observeAcpElicitation(turn, reason);
    const id = turn.binding.threadId;
    turn.terminal = true;
    turn.state = state;
    turn.reason = reason;
    turn.finishedAt = turn.observedAt = Date.now();
    turn.userIds = turn.rows.filter(row => row.role === 'user' && row.nativeId).map(row => row.nativeId);
    if (state === 'failed' && !turn.accepted) turn.rows.pop();
    turn.pending.clear();
    for (const [toolId, approval] of turn.approvals)
      approval.resolve(state === 'cancelled' && !turn.cancelSent && approval.decision === 'reject' ? toolId : undefined);
    turn.approvals.clear();
    turn.acceptance.resolve(turn.accepted);
    this.changed(turn);
    if (turn.accepted) this.fresh.delete(id);
    const release = this.fresh.has(id) ? Promise.resolve() : this.release(turn.client, id).catch(() => turn.client.close());
    void release.finally(() => {
      if (this.active.get(id) === turn) this.active.delete(id);
      turn.completion.resolve(turn);
      this.changed(turn);
      turn.rows = null;
    });
  }

  changed(turn) {
    if (!turn.diagnosed && turn.accepted || turn.terminal && !turn.terminalDiagnosed) {
      turn.diagnosed ||= turn.accepted;
      turn.terminalDiagnosed ||= turn.terminal;
      diagnosticEvent('receipt', { reason: turn.reason || 'readback_matched',
        thread_id: turn.binding.threadId, native_request_id: turn.requestId, native_result_id: turn.resultId });
    }
    turn.nativeObservedAt = turn.observedAt;
    this.emit('change', turn.binding, turn, turn.terminal);
    dispatchQueueChanged('cursor');
  }
}

export const grokAcp = new GrokAcpRuntime();
