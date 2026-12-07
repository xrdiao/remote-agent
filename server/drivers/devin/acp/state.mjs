import { acpModeCategories, acpText as textOf, appendAcpUpdate, hasAcpToolProgress,
  normalizeAcpSettings, rememberAcpTool } from '../../shared/acp-session-updates.mjs';
import { acpPromptTerminalState, createAcpRoutingSettings, pruneAcpTurnHistory } from '../../shared/acp-records.mjs';
import { acceptAcpTurn, acpProbeDetails, observeAcp, ownsAcpTurn } from '../../shared/acp-observation.mjs';
import { acpWaiting, observeAcpElicitation, receiveAcpElicitation } from '../../shared/acp-elicitation.mjs';
import { EventEmitter } from 'node:events';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { timing } from '../../../task-timing.mjs';
import { diagnosticEvent } from '../../../agent/task-diagnostics.mjs';
import { dispatchQueueChanged, registerDispatchActivity } from '../../../agent/dispatch-capacity.mjs';
import { acpPreflightError, acpWireId, acpWireKey } from '../../shared/acp-stdio-client.mjs';
import { DEVIN_ACP, DEVIN_ACP_WINDOW, DevinAcpClient, acpError, nativeId } from './client.mjs';

const prefix = 'acp/devin-cli/';
const clientMessage = 'cognition.ai/clientMessageId';
const eventId = 'cognition.ai/eventId';
const daemonStatus = 'cognition.ai/daemon/sessionStatus';
const mismatch = () => acpError('binding_mismatch', 'native_project_context_mismatch');
const unavailable = code => acpError('temporarily_unavailable', code);
const refused = code => acpError('definitely_not_applied', code);
const busy = () => refused('session_busy_or_waiting');
const busyStates = new Set(['working', 'pending', 'canceling']);

export function devinSessionStatus(row, turn) {
  if (turn) {
    const waiting = acpWaiting(turn.pending ? turn : null);
    return { ...waiting, busy: !turn.terminal && !turn.finishedAt && !waiting.waiting, statusKnown: true };
  }
  const waiting = row.state === 'waiting' ? 'approval' : '';
  const busy = busyStates.has(row.state) || !row.state && row.busy === true;
  return { busy, waiting, waitingText: '', statusKnown: !!(busy || waiting || row.state === 'idle' || !row.held) };
}

export const devinThread = id => prefix + id;
export const devinNativeId = id => typeof id === 'string' && id.startsWith(prefix) && nativeId(id.slice(prefix.length))
  ? id.slice(prefix.length) : undefined;
export const devinAcpBinding = (deviceId, projectPath, threadId) => ({
  bindingVersion: 1, app: 'devin', transportId: DEVIN_ACP, windowId: DEVIN_ACP_WINDOW,
  deviceId, projectPath, threadId, nativeSessionId: threadId,
});

export async function devinProject(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw mismatch();
  const canonical = await realpath(value).catch(() => null);
  if (!canonical || !(await stat(canonical).catch(() => null))?.isDirectory()) throw mismatch();
  return canonical;
}

const replay = {
  messageId(update, role) {
    const id = role === 'user' && update._meta?.[clientMessage] || update._meta?.[eventId];
    return nativeId(id) ? id : null;
  },
  validToolId: nativeId,
  displayPrefix: 'devin-stream-',
};
const configuration = options => normalizeAcpSettings(options, { categories: acpModeCategories, validId: nativeId });

// The replay event stream has authoritative user and assistant IDs. A new
// user boundary, a matching client ID and confirmed terminal reply are separate facts.
export function devinReplayResult(rows, requestId, expected) {
  const users = rows.map((row, index) => ({ row, index })).filter(({ row }) => row.role === 'user' && row.nativeId === requestId);
  if (users.length !== 1 || expected !== undefined && textOf(users[0].row.blocks) !== expected) return;
  const tail = rows.slice(users[0].index + 1);
  const next = tail.findIndex(row => row.role === 'user');
  const result = (next < 0 ? tail : tail.slice(0, next)).findLast(row => row.role === 'assistant' && row.nativeId);
  return { nativeMessageId: requestId, resultId: result?.nativeId, output: result && textOf(result.blocks) };
}

export class DevinAcpRuntime extends EventEmitter {
  constructor({ connect = DevinAcpClient.connect, home = os.homedir(), ackMs = timing('devin_acp_acceptance') } = {}) {
    super();
    this.connectNative = connect;
    this.home = home;
    this.ackMs = ackMs;
    this.active = new Map();
    this.routingSettings = createAcpRoutingSettings();
    this.turns = new Map();
    this.loading = new Map();
    this.releasePending = new Map();
    this.locks = new Set();
  }

  connect() {
    if (this.client && !this.client.closed) return Promise.resolve(this.client);
    if (this.unavailableUntil > Date.now()) return Promise.reject(this.lastError);
    this.connecting ||= this.connectNative({ cwd: this.home }).then(client => {
      this.client = client;
      client.on('notification', frame => this.update(client, frame));
      client.on('request', frame => this.permission(client, frame));
      client.once('disconnect', () => {
        if (this.client !== client) return;
        this.client = null;
        this.releasePending.clear();
        for (const turn of this.active.values()) {
          if (turn.client !== client || turn.terminal) continue;
          this.finish(turn, 'unknown', 'devin_acp_connection_closed');
        }
      });
      return client;
    }).catch(error => {
      this.lastError = error;
      this.unavailableUntil = Date.now() + 5000;
      throw error;
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  close() { this.client?.close(); }

  async probe() {
    let client;
    try {
      client = await this.connect();
      if (client.authenticationRequired) {
        const page = await client.call('session/list', { cwd: this.home });
        if (!Array.isArray(page?.sessions)) throw unavailable('devin_acp_receipt_invalid');
        client.authenticationRequired = false;
      }
      return { available: true, protected: client.protected, version: client.info.agentInfo.version,
        archive: this.supportsArchive(client),
        protocolVersion: client.info.protocolVersion, capabilities: client.info.agentCapabilities, ...acpProbeDetails(client) };
    } catch (error) {
      const protectedPath = client?.protected ?? error.protected, version = client?.info?.agentInfo?.version;
      if (error.code === 'devin_acp_authentication_required' && client === this.client
          && !this.active.size && !this.locks.size && !this.releasePending.size && !client?.pending?.size) {
        this.lastError = error;
        this.unavailableUntil = Date.now() + 5000;
        client?.close();
      }
      return { available: false, reason: error.code || 'devin_acp_handshake_failed',
        ...(protectedPath !== undefined && { protected: protectedPath }), ...(version && { version }), ...acpProbeDetails(client, error) };
    }
  }

  routingConfig(id, project) {
    return this.routingSettings.read(id, project, this.client);
  }

  async list(project) {
    if (project) project = await devinProject(project);
    const client = await this.connect(), rows = new Map(), seen = new Set();
    let cursor;
    do {
      const page = await client.call('session/list', { ...(project && { cwd: project }), ...(cursor && { cursor }) });
      if (!Array.isArray(page?.sessions)) throw unavailable('devin_acp_receipt_invalid');
      for (const item of page.sessions) {
        if (!nativeId(item?.sessionId) || !item.cwd) continue;
        const cwd = await devinProject(item.cwd).catch(() => null);
        if (!cwd || project && cwd !== project) continue;
        const id = devinThread(item.sessionId), prior = rows.get(id);
        if (prior && prior.cwd !== cwd) throw mismatch();
        const state = item._meta?.[daemonStatus];
        rows.set(id, { id, cwd, title: String(item.title || '').slice(0, 200),
          updatedAt: Date.parse(item.updatedAt || '') || 0,
          archived: item._meta?.['cognition.ai/isArchived'] === true,
          held: state?.held === true || item._meta?.['cognition.ai/isLocked'] === true,
          state: state?.state,
        });
      }
      cursor = page.nextCursor;
      if (cursor && (typeof cursor !== 'string' || seen.has(cursor) || seen.size >= 100))
        throw unavailable('devin_acp_receipt_invalid');
      seen.add(cursor);
    } while (cursor);
    return [...rows.values()].map(row => ({ ...row, ...devinSessionStatus(row) }));
  }

  assertBinding(binding) {
    if (binding?.app !== 'devin' || binding.transportId !== DEVIN_ACP || binding.windowId !== DEVIN_ACP_WINDOW
        || !devinNativeId(binding.threadId)) throw mismatch();
  }

  async exact(binding) {
    this.assertBinding(binding);
    if (await devinProject(binding.projectPath) !== binding.projectPath) throw mismatch();
    const row = (await this.list(binding.projectPath)).find(item => item.id === binding.threadId);
    if (!row) throw acpError('binding_mismatch', 'native_session_missing');
    return row;
  }

  supportsArchive(client) {
    const archive = client?.info?.agentCapabilities?.sessionCapabilities?.archive;
    return client?.info?.agentInfo?.version !== '3000.16.16' && !client?.archiveUnsupported
      && (archive === true || archive !== null && typeof archive === 'object');
  }

  async release(client, id) {
    if (client.closed) return;
    this.releasePending.set(id, client);
    await client.call('session/close', { sessionId: devinNativeId(id) });
    this.releasePending.delete(id);
  }

  async create(binding, authorize) {
    const cwd = await devinProject(binding.projectPath), client = await this.connect();
    authorize?.();
    const result = await client.call('session/new', { cwd, mcpServers: [],
      _meta: { 'cognition.ai/persistOnCreate': true } });
    if (!nativeId(result?.sessionId)) throw acpError('outcome_unknown', 'native_creation_identity_mismatch');
    const exact = { ...binding, threadId: devinThread(result.sessionId), nativeSessionId: devinThread(result.sessionId) };
    try {
      await this.release(client, exact.threadId);
      await this.exact(exact);
    } catch (cause) {
      throw acpError('outcome_unknown', 'native_creation_identity_mismatch', cause);
    }
    return exact;
  }

  async models(project) {
    const cwd = await devinProject(project), client = await this.connect();
    // Without persistOnCreate Devin drops the empty catalogue session on close.
    const reply = await client.call('session/new', { cwd, mcpServers: [] });
    if (!nativeId(reply?.sessionId)) throw unavailable('devin_acp_receipt_invalid');
    try {
      const { model, effort } = configuration(reply.configOptions);
      const items = model?.items.length ? model.items : model ? [{ value: model.value, label: model.value }] : [];
      return items.map(item => ({ id: item.value, label: item.label,
        efforts: (effort?.items || []).map(choice => ({ id: choice.value, label: choice.value, title: choice.label })) }));
    } finally { await this.release(client, devinThread(reply.sessionId)); }
  }

  async changeSession(binding, action, title, authorize) {
    this.assertBinding(binding);
    const id = binding.threadId;
    if (this.locks.has(id) || this.active.has(id)) throw refused('native_session_claimed');
    this.locks.add(id);
    try {
      const client = await this.connect();
      const method = { rename: '_cognition.ai/session/rename', archive: 'session/archive' }[action];
      if (action !== 'close' && (!method || action === 'archive' && !this.supportsArchive(client)))
        throw refused('native_operation_unsupported');
      const row = await this.exact(binding), releaseOwner = this.releasePending.get(id);
      if (row.busy || row.waiting || row.held && (action !== 'close' || releaseOwner !== client)
          || action !== 'close' && (row.archived || releaseOwner)) throw refused('native_session_claimed');
      await authorize?.();
      if (action === 'close') {
        if (releaseOwner) await this.release(releaseOwner, id);
        return { action, confirmed: true, historyPreserved: true, ...(releaseOwner ? {} : { already: true }) };
      }
      try {
        await client.call(method, { sessionId: devinNativeId(id), ...(action === 'rename' ? { title } : { archived: true }) });
      } catch (error) {
        if (action === 'archive' && error.rpcCode === -32601) {
          client.archiveUnsupported = true;
          error.code = 'native_operation_unsupported';
        }
        throw error;
      }
      let after;
      try { after = (await this.list(binding.projectPath)).find(item => item.id === id); }
      catch (cause) { throw acpError('outcome_unknown', 'native_session_receipt_unconfirmed', cause); }
      const confirmed = action === 'rename' ? after?.title === title : !after || after.archived;
      if (confirmed) this.emit('directory');
      return { action, confirmed,
        ...(action === 'rename' && { title: after?.title }) };
    } finally { this.locks.delete(id); }
  }

  async load(binding, client, mcpServers = []) {
    const rows = [], id = binding.threadId;
    const pending = { client, rows };
    this.loading.set(id, pending);
    try {
      const result = await client.call('session/load', { cwd: binding.projectPath, sessionId: devinNativeId(id), mcpServers });
      return { rows, config: configuration(result.configOptions) };
    } catch (error) {
      if (error.outcomeUnknown && !client.closed) this.releasePending.set(id, client);
      throw acpPreflightError(error);
    } finally { this.loading.delete(id); }
  }

  async access(binding, mutate, mcpServers) {
    const id = binding.threadId;
    if (this.locks.has(id) || this.active.has(id)) throw busy();
    this.locks.add(id);
    let loaded, client;
    try {
      const meta = await this.exact(binding);
      if (meta.held || this.releasePending.has(id)) throw refused('native_session_claimed');
      client = await this.connect();
      loaded = await this.load(binding, client, mcpServers);
      const result = await mutate(loaded, client);
      this.routingSettings.remember(id, binding.projectPath, client, loaded.config);
      return result;
    } finally {
      // The native read or mutation has its own receipt. A failed close leaves
      // only this writer fenced by releasePending until the explicit close.
      try { if (loaded && !this.active.has(id)) await this.release(client, id).catch(() => {}); }
      finally { this.locks.delete(id); }
    }
  }

  async history(binding) {
    this.assertBinding(binding);
    const turn = this.active.get(binding.threadId);
    if (turn && turn.binding.projectPath === binding.projectPath) return { rows: turn.rows, config: turn.config };
    return this.access(binding, data => data);
  }

  async setConfig(client, id, state, kind, value) {
    const setting = state.config[kind];
    if (!setting?.items.some(choice => choice.value === value)) throw refused('native_setting_not_available');
    const reply = await client.call('session/set_config_option', { sessionId: devinNativeId(id), configId: setting.id, value });
    state.config = configuration(reply.configOptions);
    if (state.config[kind]?.value !== value) throw acpError('outcome_unknown', 'native_settings_receipt_unconfirmed');
    return state.config[kind];
  }

  async setSetting(binding, kind, value, authorize) {
    return this.access(binding, (state, client) => {
      authorize?.();
      return this.setConfig(client, binding.threadId, state, kind, value);
    });
  }

  async start(binding, { requestId, content, model, effort, authorize, beforeSubmit, mcpServers }) {
    if (!nativeId(requestId) || !Array.isArray(content) || !content.length) throw refused('invalid_task_prompt');
    const { threadId } = binding;
    return this.access(binding, async (loaded, client) => {
      if (this.turns.has(requestId)) throw refused('operation_id_conflict');
      authorize?.();
      for (const [kind, value] of Object.entries({ model, effort })) {
        if (!value || value === loaded.config[kind]?.value) continue;
        try { await this.setConfig(client, threadId, loaded, kind, value); }
        catch (error) { throw acpPreflightError(error); }
      }
      await beforeSubmit?.();
      const turn = { binding, client, requestId, ...loaded, accepted: false, state: 'running', user: textOf(content), output: '',
        pending: new Map(), tools: new Map(), approvals: new Map(),
        acceptance: Promise.withResolvers(), completion: Promise.withResolvers(),
        observedAt: Date.now(), startedAt: Date.now(),
      };
      this.active.set(threadId, turn);
      this.turns.set(requestId, turn);
      pruneAcpTurnHistory(this.turns, value => value.terminal);
      const wire = client.call('session/prompt', { sessionId: devinNativeId(threadId), prompt: content,
        _meta: { [clientMessage]: requestId } }, { id: requestId, timeout: 0 });
      void wire.then(result => this.finalize(turn, result), error => {
        this.finish(turn, error.outcomeUnknown ? 'unknown' : 'failed', error.code || 'devin_acp_request_failed');
      });
      this.changed(turn);
      return turn;
    }, mcpServers);
  }

  find(binding, requestId) {
    const turn = this.turns.get(requestId);
    return turn?.binding.threadId === binding.threadId && turn.binding.projectPath === binding.projectPath ? turn : null;
  }

  update(client, { method, params }) {
    if (this.client !== client || method !== 'session/update' || !nativeId(params?.sessionId) || !params.update) return;
    const id = devinThread(params.sessionId), update = params.update, loading = this.loading.get(id);
    if (loading?.client === client) { appendAcpUpdate(loading.rows, update, replay); return; }
    const turn = this.active.get(id);
    if (!turn || turn.client !== client || turn.terminal) return;
    if (update.sessionUpdate === 'user_message_chunk') {
      if (update._meta?.[clientMessage] !== turn.requestId) return;
      acceptAcpTurn(turn);
    }
    if (update.sessionUpdate === 'config_option_update') {
      turn.config = configuration(update.configOptions);
      this.routingSettings.remember(id, turn.binding.projectPath, client, turn.config);
    }
    if (update.sessionUpdate === 'agent_message_chunk' && turn.accepted)
      turn.output = (turn.output + textOf([update.content])).slice(-32000);
    if (nativeId(update.toolCallId)) {
      rememberAcpTool(turn.tools, update);
      const approval = turn.approvals.get(update.toolCallId);
      if (approval && hasAcpToolProgress(update)) {
        approval.resolve(update.toolCallId);
        turn.approvals.delete(update.toolCallId);
      }
    }
    observeAcpElicitation(turn, update.sessionUpdate);
    appendAcpUpdate(turn.rows, update, replay);
    turn.observedAt = Date.now();
    this.changed(turn);
  }

  permission(client, frame) {
    if (receiveAcpElicitation(client, frame, id => this.active.get(devinThread(id)), turn => {
      acceptAcpTurn(turn);
      turn.observedAt = Date.now();
      this.changed(turn);
    })) return;
    if (frame.method !== 'session/request_permission' || !nativeId(frame.params?.sessionId)) return client.reject(frame.id);
    const turn = this.active.get(devinThread(frame.params.sessionId));
    const toolId = frame.params.toolCall?.toolCallId, options = frame.params.options, wireId = frame.id;
    const id = Number.isSafeInteger(wireId) ? 'acp-permission/' + acpWireKey(wireId) : wireId;
    if (!acpWireId(wireId) || typeof wireId === 'string' && !nativeId(wireId)) return;
    if (turn?.client === client && turn.pending.has(id)) return;
    if (!turn || turn.client !== client || !this.owns(turn) || !nativeId(toolId)
        || !Array.isArray(options) || options.length > 20 || options.some(row => !nativeId(row?.optionId))
        || new Set(options.map(row => row.optionId)).size !== options.length) {
      client.respond(frame.id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    const tool = turn.tools.get(toolId), editable = frame.params.toolCall._meta?.['cognition.ai/editableCommand'];
    const observed = tool?.rawInput?.command;
    const command = tool?.kind === 'execute' && typeof observed === 'string' && (editable === undefined || editable === observed)
      ? observed : undefined;
    const choices = options.filter(row => ['allow_once','reject_once'].includes(row.kind));
    if (!choices.length) return client.respond(wireId, { outcome: { outcome: 'cancelled' } });
    acceptAcpTurn(turn);
    turn.observedAt = Date.now();
    turn.pending.set(id, { id, wireId, toolId, title: tool?.title || 'Devin', command, options: choices });
    this.changed(turn);
  }

  answer(turn, id, decision) {
    const request = turn.pending.get(id);
    const kind = { once: 'allow_once', reject: 'reject_once' }[decision];
    const choices = request?.options?.filter(option => option.kind === kind);
    if (!turn.accepted || !this.owns(turn) || choices?.length !== 1 || !kind) throw refused('native_approval_not_current');
    const proof = Promise.withResolvers();
    turn.approvals.set(request.toolId, proof);
    try { turn.client.respond(request.wireId, { outcome: { outcome: 'selected', optionId: choices[0].optionId } }); }
    catch (error) { turn.approvals.delete(request.toolId); throw error; }
    request.proof = proof.promise;
    turn.pending.delete(id);
    this.changed(turn);
    return request;
  }

  approvalEvidence(request) { return observeAcp(request.proof, this.ackMs); }

  owns(turn) { return ownsAcpTurn(this.active, turn); }
  cancel(turn) {
    if (!turn.accepted || !this.owns(turn)) throw refused('cannot_prove_active_native_acp_turn_for_cancel');
    if (turn.cancelSent) return;
    turn.client.notify('session/cancel', { sessionId: devinNativeId(turn.binding.threadId) });
    turn.cancelSent = true;
  }


  accepted(turn) { return turn.accepted || observeAcp(turn.acceptance.promise, this.ackMs, false); }

  finalize(turn, result) {
    if (turn.terminal) return;
    const state = acpPromptTerminalState(result?.stopReason);
    if (result?._meta?.['cognition.ai/userMessageId'] !== turn.requestId || !state)
      return this.finish(turn, 'unknown', 'devin_acp_receipt_invalid');
    acceptAcpTurn(turn);
    this.finish(turn, state, result.stopReason);
  }

  finish(turn, state, reason) {
    if (turn.terminal) return;
    observeAcpElicitation(turn, reason);
    turn.terminal = true;
    turn.finishedAt = Date.now();
    turn.userIds = turn.rows.filter(row => row.role === 'user' && row.nativeId).map(row => row.nativeId);
    turn.state = state;
    turn.reason = reason;
    turn.pending.clear();
    for (const approval of turn.approvals.values()) approval.resolve(undefined);
    turn.approvals.clear();
    turn.acceptance.resolve(turn.accepted);
    const id = turn.binding.threadId;
    this.changed(turn);
    void this.release(turn.client, id).catch(() => {}).finally(() => {
      if (this.active.get(id) === turn) this.active.delete(id);
      turn.completion.resolve(turn);
      this.changed(turn);
      turn.rows = null;
      turn.tools.clear();
    });
  }

  async reconcileActive(hint) {
    if (hint?.app && hint.app !== 'devin') return;
    const active = [...this.active.values()].filter(turn => !turn.terminal
      && (!hint?.threadId || hint.threadId === turn.binding.threadId)
      && Date.now() - turn.observedAt >= timing('dispatch_observation'));
    const projects = new Map();
    await Promise.all(active.map(async turn => {
      const { projectPath, threadId } = turn.binding;
      if (!projects.has(projectPath)) projects.set(projectPath, this.list(projectPath).catch(() => null));
      const rows = await projects.get(projectPath);
      if (!this.owns(turn) || !rows) return;
      const row = rows.find(entry => entry.id === threadId);
      if (row?.held && (row.busy || row.waiting || turn.pending.size)) turn.observedAt = Date.now();
      else this.finish(turn, 'unknown', 'native_idle_without_terminal_result');
    }));
  }

  changed(turn) {
    if (turn.terminal || !turn.diagnosed && turn.accepted) {
      turn.diagnosed = true;
      diagnosticEvent('receipt', { reason: turn.reason || 'readback_matched',
        thread_id: turn.binding.threadId, native_request_id: turn.requestId, ...(turn.accepted && { native_message_id: turn.requestId }) });
    }
    this.emit('change', turn.binding, turn);
    dispatchQueueChanged('devin');
  }
}

export const devinAcp = new DevinAcpRuntime();
registerDispatchActivity('devin-acp', app => app === 'devin' ? [...devinAcp.active.values()]
  .filter(turn => !turn.terminal && ['pwa', 'devin-acp-queue'].includes(turn.binding.origin)).map(turn => ({
    app, threadId: turn.binding.threadId, windowId: DEVIN_ACP_WINDOW, project: turn.binding.projectPath,
    id: turn.requestId, nativeObservedAt: turn.observedAt, boundAt: turn.startedAt,
  })) : [], hint => devinAcp.reconcileActive(hint));
