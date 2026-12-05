import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defineDriver, DRIVER_CONTRACT_VERSION, evidence } from '../../contract.mjs';
import { dispatchQueueChanged, registerDispatchActivity } from '../../../agent/dispatch-capacity.mjs';
import { AGY, agyDirectory, unsupported, rejectUnsupported } from '../state.mjs';
import { agyDesktopExecutable, desktopError } from './launcher.mjs';
import { connectDesktopOwner, desktopSocket, launchDesktopOwner } from './owner.mjs';
import { evaluateDesktop } from './renderer.mjs';

export const DESKTOP = 'agy:desktop';
export const DESKTOP_WINDOW = 'desktop';
const POLL = 160;
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
const definite = code => desktopError(code, 'definitely_not_applied');
const mismatch = () => desktopError('native_project_context_mismatch', 'binding_mismatch');
const version = client => client.info?.version?.userAgent?.match(/(?:^|\s)Antigravity\/([\w.+-]+)/i)?.[1];
const clean = value => value?.replace(/\r\n/g, '\n').trim();
const signature = row => JSON.stringify([row.role, clean(row.text), row.observedId]);
const toProject = uri => {
  try {
    const directory = fileURLToPath(uri);
    return pathToFileURL(directory).href === uri ? directory : undefined;
  } catch { return undefined; }
};
export const desktopBinding = (deviceId, projectPath, threadId = '', origin) => ({
  bindingVersion: 1, app: AGY, transportId: DESKTOP, windowId: DESKTOP_WINDOW, deviceId,
  projectPath, threadId, nativeSessionId: threadId, ...(origin && { origin }),
});
export const desktopIds = turn => ({ nativeRequestId: turn.requestId,
  ...(turn.accepted && { nativeMessageId: turn.messageId, nativeTurnId: turn.turnId }) });

export class AgyDesktopRuntime extends EventEmitter {
  constructor({ executable = agyDesktopExecutable, connect = connectDesktopOwner, launch = launchDesktopOwner,
    socket = desktopSocket, evaluate = evaluateDesktop, receiptMs = 5000, wait = delay } = {}) {
    super();
    Object.assign(this, { executable, connect, launch, socket, evaluate, receiptMs, wait });
    this.turns = new Map();
    this.tail = Promise.resolve();
  }

  run(action) {
    const operation = this.tail.then(action);
    this.tail = operation.catch(() => {});
    return operation;
  }

  async open(launch = false) {
    if (this.client) return this.client;
    if (this.connecting) {
      const previous = this.connecting;
      try { return await previous; }
      catch (error) {
        if (!launch || error.code !== 'agy_desktop_window_not_open') throw error;
        return this.open(true);
      }
    }
    this.connecting = (async () => {
      const executable = await this.executable();
      this.protected = executable.protected;
      const socket = this.socket();
      let client;
      try { client = await this.connect(socket, executable); }
      catch (error) {
        if (!launch || error.code !== 'agy_desktop_window_not_open') throw error;
        await this.launch(socket, executable);
        client = await this.connect(socket, executable);
      }
      client.once('disconnect', () => {
        if (this.client !== client) return;
        this.client = null;
        this.target = null;
        if (this.active) this.finish(this.active, 'unknown', 'agy_desktop_connection_closed');
      });
      return this.client = client;
    })().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async page(action, binding = {}, input = {}) {
    const client = await this.open();
    const { targetInfos } = await client.request('Target.getTargets');
    const pages = targetInfos.filter(row => row.type === 'page'
      && /^https:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//.test(row.url));
    if (pages.length !== 1) throw desktopError('agy_desktop_renderer_unavailable');
    if (this.target?.id !== pages[0].targetId) {
      if (this.target) await client.request('Target.detachFromTarget', { sessionId: this.target.session }).catch(() => {});
      const { sessionId } = await client.request('Target.attachToTarget', { targetId: pages[0].targetId, flatten: true });
      this.target = { id: pages[0].targetId, session: sessionId };
    }
    return this.evaluate(client, this.target.session, action, {
      ...(binding.projectPath && { uri: pathToFileURL(binding.projectPath).href }),
      id: binding.threadId, ...input,
    });
  }

  async probe(projectPath) {
    try {
      const state = await this.run(() => this.page('catalog', { projectPath }));
      const reason = state?.login ? 'agy_desktop_authentication_required' : !state?.renderer ? 'agy_desktop_renderer_incompatible'
        : !state.projects.length ? 'agy_desktop_project_not_bound' : undefined;
      return { available: !reason, reason, protected: this.protected, version: version(this.client),
        protocolVersion: this.client.info.version.protocolVersion };
    } catch (error) {
      return { available: false, reason: error.code || 'agy_desktop_renderer_unavailable',
        protected: error.protected ?? this.protected };
    }
  }

  async directory(projectPath) {
    const state = await this.page('catalog', { projectPath });
    if (state?.login) throw desktopError('agy_desktop_authentication_required');
    if (!state?.renderer) throw desktopError('agy_desktop_renderer_incompatible');
    const projects = state.projects.map(row => toProject(row.uri)).filter(Boolean);
    const rows = state.rows.flatMap(row => {
      const cwd = toProject(row.uri);
      return cwd ? [{ cwd, sessionId: row.id, title: row.title, busy: state.current === row.id && state.busy,
        waiting: state.current === row.id && state.waiting,
        waitingText: state.current === row.id ? state.waitingText || '' : '' }] : [];
    });
    return { ...state, projects, rows };
  }

  async waitFor(check, ms = this.receiptMs) {
    const until = Date.now() + ms;
    do {
      const result = await check();
      if (result) return result;
      if (Date.now() >= until) break;
      await this.wait(POLL);
    } while (true);
    return null;
  }

  async ensure(binding, { create = false, select = false } = {}) {
    if (binding.transportId !== DESKTOP || binding.windowId !== DESKTOP_WINDOW
        || await agyDirectory(binding.projectPath) !== binding.projectPath) throw mismatch();
    let state = await this.directory(binding.projectPath);
    if (!state.projects.includes(binding.projectPath)) throw definite('agy_desktop_project_not_bound');
    if (this.active && (this.active.binding.threadId !== binding.threadId || this.active.binding.projectPath !== binding.projectPath))
      throw definite('native_window_busy_waiting_or_draft');
    if (create) return state;
    const row = state.rows.find(item => item.sessionId === binding.threadId);
    if (!row) throw mismatch();
    if (!select || state.current === binding.threadId) return state;
    if (!(await this.page('open', binding))?.ok) throw definite('native_window_busy_waiting_or_draft');
    state = await this.waitFor(async () => {
      const next = await this.directory(binding.projectPath);
      return next.current === binding.threadId && next.rows.some(item => item.sessionId === binding.threadId) && next;
    });
    if (!state) throw definite('agy_desktop_session_not_ready');
    return state;
  }

  async history(binding, { select = true } = {}) {
    return this.run(async () => {
      const state = await this.ensure(binding, { select });
      if (state.current !== binding.threadId) throw mismatch();
      const observed = await this.page('observe', binding);
      if (!observed) throw mismatch();
      return observed.turns.map((row, index) => ({ id: 'desktop-display-' + digest(binding.threadId, index, signature(row)),
        ...(row.observedId && { nativeId: row.observedId }), role: row.role,
        blocks: [{ type: 'text', text: row.text }] }));
    });
  }

  async submit(binding, input) {
    return this.run(async () => {
      const { requestId, beforeSubmit, onMaterialized, authorizeCommit } = input;
      const text = clean(input.text);
      if (!requestId || !text) throw definite('agy_desktop_text_required');
      const previous = this.turns.get(requestId);
      if (previous) {
        if (previous.binding.projectPath !== binding.projectPath || previous.binding.deviceId !== binding.deviceId
            || binding.threadId && previous.binding.threadId !== binding.threadId || previous.text !== text)
          throw mismatch();
        return previous;
      }
      if (this.active) throw definite('native_window_busy_waiting_or_draft');
      const creating = !binding.threadId;
      const state = await this.ensure(binding, { create: creating, select: !creating });
      if (state.busy || state.waiting || state.hasDraft) throw definite('native_window_busy_waiting_or_draft');
      let focused = false;
      if (creating) {
        focused = await this.waitFor(async () => {
          if ((await this.page('focus', binding))?.ok) return true;
          await this.page('new', binding);
          return false;
        });
      } else focused = (await this.page('focus', binding))?.ok;
      if (!focused) throw definite('agy_desktop_session_not_ready');
      const baseline = creating ? [] : (await this.page('observe', binding))?.turns;
      if (!baseline) throw mismatch();
      // Persist the write boundary before touching the native draft. If input
      // preparation fails, this attempt is never replayed automatically.
      await beforeSubmit?.(binding);
      if (!(await this.page('focus', binding))?.ok) throw definite('agy_desktop_session_not_ready');
      await this.client.request('Input.insertText', { text }, this.target.session);
      const ready = await this.waitFor(async () => (await this.page('commitStatus', binding, { text }))?.ok);
      if (!ready) throw definite((await this.page('commitStatus', binding, { text }))?.reason || 'agy_desktop_send_disabled');
      authorizeCommit?.();
      const turn = { binding, requestId, text, baseline: baseline.map(signature),
        previous: state.rows.map(row => row.sessionId), state: 'running', pending: new Map(), onMaterialized,
        directReceipt: input.directReceipt,
        generation: this.client.info.generation, receiptDeadline: Date.now() + this.receiptMs };
      this.active = turn;
      this.turns.set(requestId, turn);
      if (this.turns.size > 256) this.turns.delete(this.turns.keys().next().value);
      try {
        let result;
        try { result = await this.page('commit', binding, { text }); }
        catch (error) {
          // A CDP timeout after clicking does not prove the text was rejected.
          if (!error.outcomeUnknown) throw error;
          return turn;
        }
        if (!result?.ok) {
          this.finish(turn, 'failed', result?.reason || 'agy_desktop_send_disabled');
          throw definite(turn.reason);
        }
      } finally {
        if (this.active === turn) this.schedule(turn, 0);
      }
      return turn;
    });
  }

  schedule(turn, ms = POLL) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.run(() => this.observe(turn)).catch(error => {
        if (turn === this.active) this.finish(turn, 'unknown', error.code || 'agy_desktop_observation_lost');
      });
    }, ms);
    this.timer.unref();
  }

  change(turn) { this.emit('change', turn.binding, turn, !['running', 'waiting'].includes(turn.state)); }
  finish(turn, state, reason) {
    turn.state = state;
    turn.reason = reason;
    turn.pending.clear();
    if (this.active === turn) { this.active = null; clearTimeout(this.timer); }
    this.change(turn);
    dispatchQueueChanged(AGY);
  }

  async observe(turn) {
    if (turn !== this.active) return;
    if (!turn.binding.threadId) {
      const seen = await this.page('materialized', turn.binding, { previous: turn.previous });
      if (seen?.id) {
        const exact = { ...turn.binding, threadId: seen.id, nativeSessionId: seen.id };
        const snapshot = await this.page('observe', exact);
        if (snapshot?.turns[0]?.role === 'user' && clean(snapshot.turns[0].text) === turn.text) {
          await turn.onMaterialized?.(exact);
          turn.binding = exact;
        }
      }
    }
    const observed = turn.binding.threadId && await this.page('observe', turn.binding);
    if (!observed) {
      if (Date.now() >= turn.receiptDeadline) this.finish(turn, 'unknown', 'agy_desktop_original_receipt_unavailable');
      else this.schedule(turn);
      return;
    }
    const start = turn.baseline.length;
    const user = observed.turns[start];
    if (!turn.baseline.every((value, index) => value === signature(observed.turns[index] || {}))
        || user && (user.role !== 'user' || clean(user.text) !== turn.text)
        || observed.turns.slice(start + 1).some(row => row.role === 'user')) {
      this.finish(turn, 'unknown', 'agy_desktop_history_changed');
      return;
    }
    if (!user) {
      if (!observed.busy && Date.now() >= turn.receiptDeadline) this.finish(turn, 'unknown', 'agy_desktop_original_receipt_unavailable');
      else this.schedule(turn);
      return;
    }
    if (!turn.accepted) {
      turn.accepted = true;
      // Direct sends reconcile against the operation ID persisted before the click.
      turn.messageId = turn.directReceipt ? turn.requestId
        : user.observedId || 'desktop-user-' + digest(turn.binding.threadId, turn.requestId);
      turn.turnId = turn.directReceipt ? turn.requestId
        : 'desktop-turn-' + digest(turn.generation, turn.binding.threadId, turn.requestId);
      turn.acceptedAt = Date.now();
    }
    turn.observedAt = Date.now();
    turn.boundUser = { index: start, text: turn.text, observedId: user.observedId };
    const request = observed.permission;
    if (request?.signature !== turn.permissionSignature) {
      turn.pending.clear();
      turn.permissionSignature = request?.signature;
      if (request) {
        turn.requestOrdinal = (turn.requestOrdinal || 0) + 1;
        const id = 'desktop-permission-' + digest(turn.turnId, turn.requestOrdinal, request.signature);
        turn.pending.set(id, { id, ...request, title: 'Antigravity', options: [
          { kind: 'allow_once', name: 'Yes, allow this time' }, { kind: 'reject_once', name: 'No' },
        ] });
      }
    }
    const result = observed.turns.slice(start + 1).filter(row => row.role === 'assistant');
    if (!observed.busy && !observed.waiting && turn.cancelRequested) {
      this.finish(turn, 'cancelled', 'agy_desktop_stop_control_cleared');
      return;
    }
    if (!observed.busy && !observed.waiting && result.length) {
      turn.output = result.map(row => row.text).join('\n');
      turn.resultId = result.at(-1).observedId || 'desktop-result-' + digest(turn.turnId, turn.output);
      this.finish(turn, 'completed');
      return;
    }
    if (!observed.busy && !observed.waiting && Date.now() >= turn.receiptDeadline) {
      this.finish(turn, 'unknown', 'agy_desktop_idle_without_result');
      return;
    }
    turn.state = observed.waiting ? 'waiting' : 'running';
    const snapshot = digest(turn.state, turn.permissionSignature, result.map(signature));
    if (snapshot !== turn.lastSnapshot) {
      turn.lastSnapshot = snapshot;
      this.change(turn);
    }
    this.schedule(turn);
  }

  find(binding, id) {
    const turn = this.turns.get(id);
    return turn?.binding.deviceId === binding.deviceId && turn.binding.threadId === binding.threadId
      && turn.binding.projectPath === binding.projectPath ? turn : undefined;
  }

  stop(turn, authorize) {
    return this.run(async () => {
      if (turn !== this.active || !turn.accepted) throw definite('native_cancel_turn_changed');
      if (!turn.cancelRequested) {
        authorize?.();
        if (!(await this.page('stop', turn.binding, { user: turn.boundUser }))?.ok) throw definite('native_cancel_turn_changed');
        turn.cancelRequested = true;
      }
      await this.observe(turn);
      return turn;
    });
  }

  answer(turn, id, decision, authorize) {
    return this.run(async () => {
      const request = turn.pending.get(id);
      if (turn !== this.active || !request || !['once', 'reject'].includes(decision))
        throw definite('native_approval_not_current');
      authorize?.();
      const exact = { signature: request.signature, decision, user: turn.boundUser };
      if (!(await this.page('approvalSelect', turn.binding, exact))?.ok
          || !await this.waitFor(async () => (await this.page('approve', turn.binding, exact))?.ok))
        throw definite('native_approval_not_current');
      const accepted = await this.waitFor(async () => {
        const observed = await this.page('observe', turn.binding);
        return observed && observed.permission?.signature !== request.signature;
      });
      if (accepted) await this.observe(turn);
      return Boolean(accepted);
    });
  }

  async archive(binding, authorize) {
    return this.run(async () => {
      const state = await this.ensure(binding, { select: true });
      if (this.active || state.busy || state.waiting || state.hasDraft) throw definite('native_window_busy_waiting_or_draft');
      authorize?.();
      if (!(await this.page('archive', binding))?.ok) throw definite('agy_desktop_archive_unavailable');
      if (!await this.waitFor(async () => !(await this.directory(binding.projectPath)).rows.some(row => row.sessionId === binding.threadId)))
        throw desktopError('agy_desktop_archive_unconfirmed', 'outcome_unknown');
      return { archived: true, thread_id: binding.threadId };
    });
  }

  setting(binding, kind, value, authorize) {
    return this.run(async () => {
      if (!['model', 'permission'].includes(kind) || value !== undefined && kind !== 'permission') throw unsupported();
      await this.ensure(binding, { select: true });
      const keys = { default: 'Default', request_review: 'Request Review' };
      if (value !== undefined && !Object.hasOwn(keys, value)) throw unsupported();
      const read = async () => {
        const settings = await this.page('settings', binding);
        const label = settings?.[kind];
        if (!label) throw desktopError('agy_desktop_setting_unavailable');
        return label;
      };
      let label = await read();
      if (value !== undefined && label !== keys[value]) {
        if (this.active) throw definite('native_window_busy_waiting_or_draft');
        authorize?.();
        if (!(await this.page('permissionMenu', binding))?.ok
            || !await this.waitFor(async () => (await this.page('permissionSelect', binding, { value }))?.ok))
          throw definite('agy_desktop_setting_unavailable');
        label = await this.waitFor(async () => await read() === keys[value] && keys[value]);
        if (!label) throw desktopError('agy_desktop_setting_unconfirmed', 'outcome_unknown');
      }
      const values = kind === 'model' ? { [label]: label } : keys;
      const items = Object.entries(values).map(([id, name]) => ({ id, value: id, label: name, checked: name === label }));
      return { kind, value: items.find(item => item.checked)?.value ?? label, items, readOnly: kind === 'model' };
    });
  }

  close() { this.client?.close(); }
}

export const agyDesktop = new AgyDesktopRuntime();
function desktopActivity(app, origin) {
  const turn = agyDesktop.active;
  if (app !== AGY || !turn?.accepted || (turn.directReceipt ? 'mcp-direct' : turn.binding.origin) !== origin) return [];
  return [{ app, id: turn.requestId, owner: turn.binding.deviceId, threadId: turn.binding.threadId,
    windowId: DESKTOP_WINDOW, project: turn.binding.projectPath, status: turn.state, nativeObservedAt: turn.observedAt,
    boundAt: turn.acceptedAt, nativeTurnId: turn.turnId, connectionGeneration: turn.generation }];
}
registerDispatchActivity('agy-desktop-pwa', app => desktopActivity(app, 'pwa'));
registerDispatchActivity('agy-desktop-direct', app => desktopActivity(app, 'mcp-direct'));

export function createAgyDesktopDriver(runtime = agyDesktop) {
  return defineDriver({
    contractVersion: DRIVER_CONTRACT_VERSION,
    runtime: {
      probe: project => runtime.probe(project), requireRuntime: () => runtime.open(true), close: () => runtime.close(),
      discover: () => runtime.run(() => runtime.directory()),
    },
    session: {
      listSessions: project => runtime.run(async () => (await runtime.directory(project)).rows),
      readSession: binding => runtime.run(async () => {
        const state = await runtime.ensure(binding);
        return state.rows.find(row => row.sessionId === binding.threadId);
      }),
      readHistory: (binding, options) => runtime.history(binding, options),
      createSession: rejectUnsupported,
      async manageSession(binding, { action, authorize }) {
        if (action === 'actions') return { actions: ['archive'], archiveSupported: true, closeSupported: false };
        if (action !== 'archive') throw unsupported();
        return runtime.archive(binding, authorize);
      },
    },
    submission: {
      async send(binding, { mode, native }) {
        if (mode !== 'start') throw unsupported();
        const turn = await runtime.submit(binding, native);
        return { outcome: 'unknown', binding: turn.binding, reason: 'native_receipt_pending',
          ids: desktopIds(turn), nativeResult: turn };
      },
      async readReceipt(turn) {
        await runtime.waitFor(() => turn.accepted || turn.state === 'failed' || turn.state === 'unknown', runtime.receiptMs + 2 * POLL);
        const ids = desktopIds(turn), binding = turn.binding;
        return { outcome: turn.accepted ? 'submitted' : 'unknown', binding, ids,
          proof: evidence('submission', binding, ids), nativeResult: turn,
          ...(!turn.accepted && { reason: turn.reason || 'agy_desktop_original_receipt_unavailable' }) };
      },
    },
    control: {
      cancel: (_binding, { turn, authorize }) => runtime.stop(turn, authorize),
      approve: (_binding, { turn, requestId, decision, authorize }) => runtime.answer(turn, requestId, decision, authorize),
      answerQuestion: rejectUnsupported,
    },
    settings: {
      readSettings: (binding, kind) => runtime.setting(binding, kind),
      updateSettings: (binding, kind, value, authorize) => runtime.setting(binding, kind, value, authorize),
    },
    events: {
      subscribe(listener) { runtime.on('change', listener); return () => runtime.off('change', listener); },
    },
  });
}
export const agyDesktopDriver = createAgyDesktopDriver();
