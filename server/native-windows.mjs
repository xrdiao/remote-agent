import { localFilePath } from '../lib/platform.mjs';
import { Cdp, cdpRead, awaitCdpRead } from './cdp.mjs';
import { watchChat } from './agent/updates.mjs';
import { observeDesktopCompatibility } from './drivers/shared/desktop-compatibility.mjs';
import { PAGE_SRC, helpersCall } from './page/build.mjs';
import { editorRoots } from '../lib/files.mjs';
import { bindOperation, withOperation } from './operations.mjs';
import { projectSessionIds, reconcileSessionCatalog, updateProjectWindowTargets } from './project-windows.mjs';
import { desktopAgentIds } from './agents/definitions.mjs';
import { cursorWindow, cursorSource as findCursorSource } from './drivers/cursor/window.mjs';
import { devinWindow, devinSource as findDevinSource } from './drivers/devin/window.mjs';

import { rememberSessionStatuses, sessionId } from '../lib/session-library.mjs';
import { signalDispatchTerminal } from './agent/dispatch-capacity.mjs';
import { isDesktopTaskApp, signalNativeTaskChange } from './agent/task-events.mjs';

const desktopWindows = { __proto__: null, cursor: cursorWindow, devin: devinWindow };
// The page extract keeps the native turn on _nativeState for session status.
// Desktop send receipts only carry the user message id, so the published chat
// must keep that same turn. Fusion media reads it as lastChat.run.
export function conversationChatSnapshot(chat) {
  const state = chat?._nativeState || null;
  if (!chat) return { chat, state };
  delete chat._nativeState;
  if (state?.run) chat.run = state.run;
  return { chat, state };
}

// Native connections and read state belong to windows, not to a phone's current view.
const windows = new Map();
const catalogListeners = new Map(), catalogReads = new Map();
export const nativeSessionCatalog = app => catalogReads.get(app)?.catalog;
export function nativeCompatibilityReports(app) {
  return [...windows.values()].filter(source => source.win?.app === app && source.compatibilitySnapshot)
    .map(source => source.compatibilitySnapshot);
}
export function subscribeCatalog(app, changed) {
  if (!catalogListeners.has(app)) catalogListeners.set(app, new Set());
  const listeners = catalogListeners.get(app);
  listeners.add(changed);
  return () => listeners.delete(changed);
}
const publishCatalog = (app, error) => withOperation(null, () => {
  if (error) {
    const read = catalogReads.get(app);
    if (read) read.error = error;
    console.error(`[catalog:${app}] ${error.message}`);
  }
  for (const changed of catalogListeners.get(app) || []) changed(error);
});
async function refreshSessionCatalog(source, changed, background = false) {
  const app = source.win?.app;
  const policy = desktopWindows[app];
  if (!policy) return;
  if (!catalogReads.has(app)) catalogReads.set(app, { at: 0 });
  const read = catalogReads.get(app);
  if (read.promise) {
    if (!background && read.partial) {
      await read.promise;
      return refreshSessionCatalog(source, changed);
    }
    if (changed) read.pending = { source, background };
    return read.promise;
  }
  if (!changed && read.catalog && Date.now() - read.at < 15000) return;
  const candidates = policy.mergeCatalogs ? [...new Set([source, ...[...windows.values()].filter(window => window.win?.app === app)])] : [source];
  const deferred = background ? candidates.filter(window => window.foregroundReads) : [];
  for (const window of deferred) window.deferBackgroundRead('session-catalog', () => refreshSessionCatalog(window, true, true), null)
    .catch(error => { if (windows.get(window.cdp.wsUrl) === window) publishCatalog(app, error); });
  const sources = candidates.filter(window => !deferred.includes(window));
  if (!sources.length) return;
  read.partial = deferred.length > 0;
  read.at = Date.now();
  read.promise = (async () => {
    const ids = projectSessionIds(app);
    if (policy.mergeCatalogs) for (const window of sources) {
      const id = sessionId(app, window.thread);
      if (id && !ids.includes(id)) ids.push(id);
    }
    const readWindow = (window, ids) => window.cdp.evaluate(
      helpersCall(`nativeSessionInfo(${JSON.stringify(app)}, ${JSON.stringify(ids)}, true)`), { timeout: 30000 });
    const results = await Promise.allSettled(sources.map(async window => {
      await window.connect();
      return (policy.readCatalog || readWindow)(window, ids, readWindow);
    }));
    if (results.every(result => result.status === 'rejected')) throw results[0].reason;
    const catalogs = results.map(result => result.status === 'fulfilled' ? result.value : { ready: false });
    // A deferred renderer is unavailable for this scan, so partial reads cannot
    // establish that a Devin session is absent from every native directory.
    const catalog = policy.mergeCatalogs?.(catalogs, deferred) ?? catalogs[0];
    if (!catalog.ready) return;
    if (deferred.length && read.catalog) {
      const seen = new Set([...catalog.rows.map(row => row.id), ...catalog.removed]);
      // Deferring one renderer must not erase its last published directory rows.
      catalog.rows.push(...read.catalog.rows.filter(row => !seen.has(row.id)));
    }
    catalog.observedAt = Date.now();
    catalog.rows = catalog.rows.map(row => row.host || !row.workspace ? row : { ...row, workspace: localFilePath(row.workspace) });
    await policy.reconcileCatalog?.(catalog);
    const first = !read.catalog, recovered = !!read.error, reconciled = reconcileSessionCatalog(app, catalog);
    for (const id of [...(catalog.removed || []), ...catalog.rows.filter(row => row.archived).map(row => row.id)])
      for (const window of windows.values()) if (window.win?.app === app) window.forgetSession(id);
    read.catalog = catalog;
    read.error = null;
    if (first || changed || reconciled || recovered) publishCatalog(app);
  })().catch(error => publishCatalog(app, error)).finally(() => {
    read.promise = null;
    read.partial = false;
    const pending = read.pending;
    read.pending = null;
    if (pending) refreshSessionCatalog(pending.source, true, pending.background).catch(error => publishCatalog(app, error));
  });
  await read.promise;
}
let discover = null, discovering = null, discoveryAt = 0;
let targets = [];
export const nativeTargets = () => targets;

export class NativeCdp extends Cdp {
  constructor(url, app) {
    super(url);
    this.nativeWindow = windows.get(url);
    if (!this.nativeWindow) windows.set(url, this.nativeWindow = new NativeWindow(url));
    if (app) this.nativeWindow.app = app;
    this.nativeWindow.clients.add(this);
  }
  get ws() { return this.nativeWindow.cdp.ws; }
  connect() { return awaitCdpRead(this.nativeWindow.connect()); }
  send(method, params, timeout) {
    if (method === 'Emulation.setFocusEmulationEnabled') {
      const focus = this.nativeWindow.focus;
      if (params.enabled) focus.add(this); else focus.delete(this);
      return this.nativeWindow.cdp.send(method, { enabled: !!focus.size }, timeout);
    }
    return this.nativeWindow.cdp.send(method, params, timeout);
  }
  on(method, fn) {
    super.on(method, fn);
    this.nativeWindow.cdp.on(method, event => {
      for (const client of this.nativeWindow.clients) client.handlers.get(method)?.(event);
    });
  }
  close() {
    if (this.nativeWindow.focus.has(this)) this.send('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
    this.nativeWindow.clients.delete(this);
    this.handlers.clear();
    this.onclose = null;
  }
}

export function nativeWindow(cdp) { return cdp?.nativeWindow; }
export const cursorSource = (thread, project) => findCursorSource(windows.values(), thread, project);
export const devinSource = (thread, preferred, project, options) =>
  findDevinSource(windows.values(), refreshSessionCatalog, thread, preferred, project, options);
export const nativeWindowAt = url => windows.get(url);
function liveReadWindow(url, app, pageId) {
  const source = nativeWindowAt(url);
  if (!pageId || !source || source.cdp.ws?.readyState !== WebSocket.OPEN) return;
  const id = value => value?.startsWith(app + ':') ? value.slice(app.length + 1) : value;
  const matches = win => win?.app === app && id(win.pageId || win.id) === id(pageId);
  if (source.win) {
    if (source.win.ws === url && matches(source.win)) return source;
  } else if ((!source.app || source.app === app) && targets.some(win => win.editorWs === url && matches(win))) {
    // A Codex workbench and its chat webview have different CDP targets.
    return source;
  }
}

export async function withNativeWindowRead(url, app, pageId, read) {
  cdpRead.getStore()?.throwIfAborted();
  const source = liveReadWindow(url, app, pageId);
  if (source) return read(source.cdp);
  const cdp = new Cdp(url);
  try {
    await cdp.connect();
    return await read(cdp);
  } finally { cdp.close(); }
}

export class NativeWindow {
  constructor(url) {
    this.cdp = new Cdp(url);
    this.clients = new Set();
    this.listeners = new Set();
    this.focus = new Set();
    this.revision = 0;
    this.updatedAt = 0;
    this.catalogAt = 0;
    this.queue = Promise.resolve();
    this.itemCache = new Map();
    this.previews = new Map();
    this.runStates = new Map();
    this.conversations = new Map();
    this.contexts = new Map();
    this.foregroundLeases = new Set();
    this.backgroundReads = new Map();
    this.cdp.on('Runtime.executionContextCreated', ({ context }) => this.contexts.set(context.id, context));
    this.cdp.on('Runtime.executionContextDestroyed', ({ executionContextId }) => this.contexts.delete(executionContextId));
    this.cdp.onclose = error => this.close(error);
    this.cdp.on('Runtime.executionContextsCleared', () => {
      this.contexts.clear();
      this.nativeApi = null;
      this.compatibilityRead = this.compatibilitySnapshot = null;
      this.devinCatalog = null;
      for (const view of this.conversations.values())
        for (const listener of [...view.listeners, ...view.management]) listener(new Error('原生页面已重载，需要核对后台会话与轮次'));
      if (!this.win) return;
      this.stopWatch?.();
      this.observer?.close();
      this.watching = null;
      this.invalidate();
      this.start(this.win).catch(() => {});
    });
  }
  connect() {
    const connecting = this.connecting ||= cdpRead.run(null, () => this.cdp.connect()).catch(error => {
      this.close();
      throw error;
    });
    return connecting.then(() => {
      const app = this.app || this.win?.app;
      const policy = desktopWindows[app];
      const ready = Promise.resolve().then(() => policy?.connect?.call(this));
      if (this.win && policy && !this.compatibilityRead) {
        const probe = this.compatibilityRead = cdpRead.run(null, () => ready.then(
          () => observeDesktopCompatibility(this, app),
          error => observeDesktopCompatibility(this, app, error),
        ));
        void probe.then(snapshot => {
          if (this.compatibilityRead === probe) this.compatibilitySnapshot = snapshot;
        }).catch(() => {});
      }
      return ready;
    });
  }
  async start(win) {
    this.win = win;
    if (this.roots === undefined && !this.rootsRead) {
      const editor = new NativeCdp(win.editorWs || win.ws);
      this.rootsRead = cdpRead.run(null, async () => {
        await editor.connect();
        this.roots = await editorRoots(editor, win.app);
        this.rootsError = null;
      }).catch(error => { this.rootsError = error.message; }).finally(() => {
        editor.close();
        this.rootsRead = null;
        publishCatalog(win.app);
      });
    }
    if (this.watching) return this.watching;
    this.watching = cdpRead.run(null, async () => {
      await this.connect();
      this.deferBackgroundRead('startup-catalog', async () => {
        await desktopWindows[win.app]?.beforeCatalog?.(this);
        await refreshSessionCatalog(this, false, true);
      }, null).catch(error => { if (windows.get(this.cdp.wsUrl) === this) publishCatalog(win.app, error); });
      const observer = this.observer = new NativeCdp(this.cdp.wsUrl);
      this.stopWatch = await watchChat(observer, () => {
        this.revision++;
        this.readInBackground().catch(() => {});
      });
      this.readInBackground().catch(() => {});
    }).catch(error => { this.watching = null; this.observer?.close(); throw error; });
    return this.watching;
  }
  subscribe(changed, context = null, owner = null) {
    if (context) {
      const view = this.conversationView(context);
      const listeners = owner === 'fusion-control' ? view.management : view.listeners;
      listeners.add(changed);
      if (!view.watching) {
        const observer = view.observer = new NativeCdp(this.cdp.wsUrl);
        view.watching = cdpRead.run(null, () => watchChat(observer, () => {
          if (!view.listeners.size && !view.management.size) return;
          view.revision++;
          withOperation(null, () => { for (const listener of view.management) listener(); });
          if (view.listeners.size) {
            this.readConversation(context).catch(() => {});
          }
        }, context)).then(stop => { view.stop = stop; }, error => {
          withOperation(null, () => { for (const listener of [...view.listeners, ...view.management]) listener(error); });
        });
      }
      return () => {
        listeners.delete(changed);
        if (!view.listeners.size && !view.management.size) {
          const watching = view.watching;
          watching?.then(() => { view.stop?.(); view.observer?.close(); });
          this.conversations.delete(JSON.stringify([context.host, context.threadId]));
        }
      };
    }
    this.listeners.add(changed);
    return () => this.listeners.delete(changed);
  }
  async preview(threadId, state = {}) {
    let entry = this.previews.get(threadId);
    if (entry?.flight) return entry.flight;
    if (entry?.at && Date.now() - entry.at < 3500) return entry.value;
    if (!entry) {
      this.previews.set(threadId, entry = {});
      if (this.previews.size > 12) this.previews.delete(this.previews.keys().next().value);
    }
    entry.flight = (async () => {
      await this.connect();
      const previous = !state.busy && state.lastUsed > 0 && entry.lastUsed === state.lastUsed ? entry.value : null;
      const value = await this.cdp.evaluate(helpersCall(`nativeSessionInfo(${JSON.stringify(this.win.app)}, ${JSON.stringify(threadId)}, 'preview', ${JSON.stringify(previous || null)})`), { timeout: 15000 });
      if (value.status) rememberSessionStatuses([{ ...value.status, app: this.win.app, threadId }]);
      const chat = this.snapshot?.chat;
      if (chat?.thread === threadId) {
        value.model = chat.model || value.model;
        value.effort = chat.effort || value.effort;
      }
      const tasks = this.snapshot?.states?.find(row => row.thread === threadId)?.tasks;
      if (!value.tasks && tasks?.total > 0) value.tasks = tasks;
      entry.value = value;
      entry.lastUsed = state.lastUsed;
      entry.at = Date.now();
      return value;
    })().finally(() => { entry.flight = null; });
    return entry.flight;
  }
  get foregroundReads() { return this.foregroundLeases.size; }
  beginForegroundRead(signal) {
    if (signal?.aborted) return () => {};
    const release = () => {
      if (!this.foregroundLeases.delete(release)) return;
      signal?.removeEventListener('abort', release);
      if (this.foregroundReads || !this.backgroundReads.size || this.backgroundFlush) return;
      // A newer foreground read may have overtaken the previous scheduled flush.
      // Give deferred work the next actual idle boundary in that case.
      if (this.backgroundFlushMissed) return this.flushBackgroundReads();
      this.backgroundFlush = setImmediate(() => {
        this.backgroundFlush = null;
        if (this.foregroundReads) this.backgroundFlushMissed = true;
        else this.flushBackgroundReads();
      });
    };
    this.foregroundLeases.add(release);
    signal?.addEventListener('abort', release, { once: true });
    return release;
  }
  async deferBackgroundRead(key, action, signal = cdpRead.getStore()) {
    signal?.throwIfAborted();
    if (windows.get(this.cdp.wsUrl) !== this) return;
    const previous = this.backgroundReads.get(key);
    if (previous) return awaitCdpRead(previous.promise);
    if (!this.foregroundReads) return cdpRead.run(signal, action);
    const job = {};
    const execute = bindOperation(action);
    const cleanup = () => {
      this.backgroundReads.delete(key);
      signal?.removeEventListener('abort', cancel);
    };
    const cancel = () => job.cancel(signal.reason);
    job.promise = new Promise((resolve, reject) => {
      job.cancel = error => { cleanup(); reject(error); };
      job.run = () => {
        cleanup();
        try { resolve(cdpRead.run(signal, execute)); }
        catch (error) { reject(error); }
      };
    });
    this.backgroundReads.set(key, job);
    signal?.addEventListener('abort', cancel, { once: true });
    return job.promise;
  }
  startBackgroundRead(key) {
    this.backgroundReads.get(key)?.run();
  }
  flushBackgroundReads() {
    this.backgroundFlushMissed = false;
    for (const key of this.backgroundReads.keys()) {
      if (this.foregroundReads) break;
      this.startBackgroundRead(key);
    }
  }
  readInBackground() {
    // Leave live transcript subscribers, running turns and receipt tracking
    // independent of first-screen priority.
    if (this.listeners.size || this.snapshot?.chat?.busy || this.snapshot?.states?.some(state => state.busy))
      return this.read();
    return this.deferBackgroundRead('snapshot', () => this.read(), null);
  }
  invalidate() {
    this.revision++;
    this.updatedAt = 0;
    if (this.reading) {
      const reason = this.reading.superseded = new Error('原生窗口内容已切换');
      this.reading.controller.abort(reason);
    }
    this.reading = null;
  }
  setThread(thread) {
    if (this.thread === thread) return;
    this.thread = thread;
    this.invalidate();
  }
  overviewStates(threadId) {
    const rows = this.snapshot?.states || [];
    const states = new Map((threadId ? rows.filter(row => row.thread === threadId) : rows).map(row => [row.thread, row]));
    if (this.win && desktopWindows[this.win.app]?.enrichConversation) for (const view of this.conversations.values()) {
      const state = view.snapshot?.state;
      if (!state?.thread || threadId && threadId !== state.thread || view.at < this.updatedAt && states.has(state.thread)) continue;
      states.set(state.thread, { ...states.get(state.thread), ...state, observedAt: view.at });
    }
    const runs = threadId ? (this.runStates.has(threadId) ? [[threadId, this.runStates.get(threadId)]] : []) : this.runStates;
    for (const [thread, run] of runs) if (!states.get(thread)?.run) {
      const observed = states.get(thread), known = run.status !== 'running';
      if (!known && observed?.statusKnown === true && observed.busy === false && !observed.waiting) {
        this.runStates.delete(thread);
        continue;
      }
      states.set(thread, { ...observed, thread, busy: !!observed?.busy,
        run: known ? run : { ...run, status: 'unknown' }, statusKnown: known });
    }
    return [...states.values()];
  }
  conversationView(context) {
    const key = JSON.stringify([context.host, context.threadId]);
    if (!this.conversations.has(key)) this.conversations.set(key, { revision: 0, at: 0, listeners: new Set(), management: new Set() });
    return this.conversations.get(key);
  }
  forgetSession(id) {
    this.devinCatalog?.delete(id);
    this.previews.delete(id);
    this.runStates.delete(id);
    this.itemCache.delete(id);
    for (const [key, view] of this.conversations) if (JSON.parse(key)[1] === id) {
      view.revision++;
      view.snapshot = null;
      view.key = null;
      if (!view.listeners.size && !view.management.size) this.conversations.delete(key);
    }
  }
  async readConversation(context, fresh = false) {
    const view = this.conversationView(context);
    if (view.reading) return awaitCdpRead(view.reading);
    if (!fresh && view.snapshot && view.readRevision === view.revision) return view.snapshot;
    const revision = view.revision;
    view.reading = cdpRead.run(null, async () => {
      await this.connect();
      const policy = desktopWindows[context.app];
      const chat = await this.cdp.evaluate(helpersCall(`extract(false, [], ${policy?.ownerExpression ? 120 : 0})`, context));
      await policy?.enrichConversation?.(this, context, chat);
      const { chat: published, state } = conversationChatSnapshot(chat);
      const result = { chat: published, state }, key = JSON.stringify(result), changed = view.key !== key;
      if (state) rememberSessionStatuses([{ ...state, app: context.app, threadId: state.thread }]);
      view.snapshot = result; view.key = key; view.readRevision = revision; view.at = Date.now();
      if (changed) withOperation(null, () => { for (const listener of view.listeners) listener(); });
      return result;
    }).catch(error => {
      withOperation(null, () => { for (const listener of view.listeners) listener(error); });
      throw error;
    }).finally(() => {
      view.reading = null;
      if (view.listeners.size && revision !== view.revision) this.readConversation(context).catch(() => {});
      if (!view.listeners.size && !view.management.size && this.conversations.get(JSON.stringify([context.host, context.threadId])) === view)
        this.conversations.delete(JSON.stringify([context.host, context.threadId]));
    });
    return awaitCdpRead(view.reading);
  }
  async read(fresh = false) {
    const signal = cdpRead.getStore();
    for (;;) {
      signal?.throwIfAborted();
      if (!this.reading && !fresh && this.snapshot && this.readRevision === this.revision
          && Date.now() - this.updatedAt < this.interval()) return this.snapshot;
      const read = this.reading || this.startSnapshotRead(fresh);
      try {
        const result = await awaitCdpRead(read.promise);
        if (read.revision === this.revision) return result;
      } catch (error) {
        signal?.throwIfAborted();
        if (error !== read.superseded) throw error;
        // Other viewers can still be reading the current binding. Join the
        // replacement snapshot without converting their reads into navigation errors.
      }
    }
  }
  startSnapshotRead(fresh) {
    const revision = this.revision, controller = new AbortController();
    const read = { controller, revision };
    const app = this.win?.app, policy = desktopWindows[app];
    read.promise = cdpRead.run(controller.signal, async () => {
      await this.connect();
      const result = await this.cdp.evaluate(`(async () => {
        const h = ${PAGE_SRC};
        const chat = await h.extract(false, [], ${policy?.ownerExpression ? 120 : 0}, ${policy?.readProjectless === true});
        const activeTab = h.activeChatTab(), states = h.agentStates(${JSON.stringify(app)});
        ${policy?.enrichStates || ''}
        return { chat, activeTab, states, surface: h.devinSurface(), ${policy?.ownerExpression || ''} };
      })()`);
      controller.signal.throwIfAborted();
      policy?.observe?.(this, result, revision);
      rememberSessionStatuses((result.states || []).map(state => ({ ...state, app, threadId: state.thread })));
      for (const state of result.states || []) if (state.run && state.run.status !== 'unknown') this.runStates.set(state.thread, state.run);
      if (fresh && !this.catalogDeferred) {
        // Resolve and publish the real first-screen read before scheduling the
        // next native catalog evaluation on the same renderer.
        this.catalogDeferred = setImmediate(() => {
          this.catalogDeferred = null;
          if (windows.get(this.cdp.wsUrl) === this && this.win?.app === app)
            this.readCatalog().catch(error => publishCatalog(app, error));
        });
        this.catalogDeferred.unref?.();
      } else if (!fresh && !this.catalogDeferred) this.readCatalog().catch(error => publishCatalog(app, error));
      const key = JSON.stringify(result);
      const changed = key !== this.snapshotKey;
      const previousStates = this.snapshot?.states;
      this.snapshotKey = key;
      this.snapshot = result;
      this.thread = result.chat?.thread;
      this.readError = null;
      this.readRevision = revision;
      this.updatedAt = Date.now();
      if (changed) {
        const previousByThread = new Map((previousStates || []).map(state => [state.thread, state]));
        for (const state of result.states || []) {
          const previous = previousByThread.get(state.thread);
          const waitingChanged = state.waiting && state.waiting !== previous?.waiting;
          const ended = !state.busy && !state.waiting && (previous?.busy || previous?.waiting
            || ['completed', 'error', 'stopped'].includes(state.run?.status)
              && (state.run.id !== previous?.run?.id || state.run.status !== previous?.run?.status));
          if (isDesktopTaskApp(app)) {
            if (waitingChanged || ended) signalNativeTaskChange(app, state.thread, this.win.pageId || this.win.id);
          } else {
            if (ended) signalDispatchTerminal(app, state.thread);
            if (waitingChanged || ended) signalNativeTaskChange(app, state.thread);
          }
        }
      }
      if (changed) withOperation(null, () => { for (const notify of this.listeners) notify(); });
      if (changed && policy?.notifyRelated) withOperation(null, () => policy.notifyRelated(this, windows.values(), result));
      return result;
    }).catch(error => {
      if (!controller.signal.aborted && this.readError !== error.message) {
        this.readError = error.message;
        withOperation(null, () => { for (const notify of this.listeners) notify(error); });
      }
      throw error;
    }).finally(() => {
      if (this.reading === read) {
        this.reading = null;
        if (!controller.signal.aborted && revision !== this.revision) {
          this.readInBackground().catch(() => {});
        }
      }
    });
    this.reading = read;
    return read;
  }
  readCatalog() {
    if (this.foregroundReads) return this.deferBackgroundRead('window-catalog', () => this.readCatalog(), null);
    // Native catalog reads can take hundreds of milliseconds on a busy renderer.
    // Chat snapshots do not imply a changed catalog: coalesce the frequent
    // observer-triggered reads while direct user catalog requests stay fresh.
    if (desktopWindows[this.win?.app] && this.catalogAt && this.catalog) {
      const age = Date.now() - this.catalogAt;
      if (age < 900) {
        // A native event received during this window still needs a refresh
        // after the coalescing period, even if no further events arrive.
        if (!this.catalogTimer) {
          this.catalogTimer = setTimeout(() => {
            this.catalogTimer = null;
            this.readCatalog().catch(error => publishCatalog(this.win.app, error));
          }, Math.max(1, 900 - age));
          this.catalogTimer.unref?.();
        }
        return this.catalogReading || Promise.resolve(this.catalog);
      }
    }
    if (this.catalogTimer) { clearTimeout(this.catalogTimer); this.catalogTimer = null; }
    if (this.catalogReading) { this.catalogAgain = true; return this.catalogReading; }
    const app = this.win.app;
    this.catalogReading = cdpRead.run(null, async () => {
      await this.connect();
      const catalog = await this.cdp.evaluate(helpersCall(desktopWindows[app].catalogExpression)).catch(error => {
          throw new Error(`${this.win.id} 窗口会话列表：${error.message}`, { cause: error });
        });
      if (catalog === null) return;
      // A workbench can reuse the same CDP target after opening a project.
      // Its initial roots are no longer evidence of window ownership.
      let changedRoots = false, rootsError;
      if (desktopWindows[app].liveRoots) {
        try {
          const roots = await editorRoots(this.cdp, app);
          changedRoots = JSON.stringify(roots) !== JSON.stringify(this.roots);
          this.roots = roots; this.rootsError = null;
        } catch (error) {
          changedRoots = this.roots !== undefined;
          this.roots = undefined; this.rootsError = error.message; rootsError = error;
        }
      }
      for (const row of catalog) if (!row.host && row.workspace) row.workspace = localFilePath(row.workspace);
      this.catalog = catalog;
      this.catalogAt = Date.now();
      const key = JSON.stringify(catalog.map(row => [row.id, row.title, row.workspace, row.host, row.current, row.running]));
      const changed = this.catalogKey != null && this.catalogKey !== key;
      this.catalogKey = key;
      if (changedRoots || rootsError) publishCatalog(app, rootsError);
      await refreshSessionCatalog(this, changed, true);
    }).finally(() => {
      this.catalogReading = null;
      if (this.catalogAgain) { this.catalogAgain = false; this.readCatalog().catch(error => publishCatalog(app, error)); }
    });
    return this.catalogReading;
  }
  interval() { return this.listeners.size || this.snapshot?.states?.some(s => s.busy) ? 1800 : 15000; }
  run(action) {
    const result = this.queue.then(() => { cdpRead.getStore()?.throwIfAborted(); this.invalidate(); return action(); });
    this.queue = result.catch(() => {});
    return result;
  }
  close(error = new Error('原生窗口已关闭')) {
    if (windows.get(this.cdp.wsUrl) !== this) return;
    windows.delete(this.cdp.wsUrl);
    const count = targets.length;
    targets = targets.filter(target => target.ws !== this.cdp.wsUrl);
    if (targets.length !== count && this.win?.app) publishCatalog(this.win.app);
    this.reading?.controller.abort(error);
    if (this.catalogDeferred) clearImmediate(this.catalogDeferred);
    this.catalogDeferred = null;
    clearTimeout(this.catalogTimer);
    this.catalogTimer = null;
    clearImmediate(this.backgroundFlush);
    this.backgroundFlush = null;
    for (const job of this.backgroundReads.values()) job.cancel(error);
    for (const release of this.foregroundLeases) release();
    this.stopWatch?.();
    this.observer?.close();
    const clients = [...this.clients];
    this.clients.clear();
    for (const client of clients) client.onclose?.(error);
    this.listeners.clear();
    this.runStates.clear();
    for (const view of this.conversations.values()) { view.stop?.(); view.observer?.close(); }
    this.conversations.clear();
    this.cdp.close();
  }
}

export function startNativeWindows(listWindows) {
  discover = listWindows;
  const scan = async () => {
    if (discovering) return;
    discovering = (async () => {
      const previous = targets;
      targets = (await discover()).filter(win => win.ws && win.app !== 'fusion');
      updateProjectWindowTargets(targets);
      for (const win of targets) {
        let source = windows.get(win.ws);
        if (!source) windows.set(win.ws, source = new NativeWindow(win.ws));
        source.start(win).catch(() => {});
      }
      for (const app of desktopAgentIds) {
        const signature = rows => JSON.stringify(rows.filter(window => window.app === app).map(window => window.ws).sort());
        if (signature(previous) !== signature(targets)) publishCatalog(app);
      }
    })().catch(() => {}).finally(() => { discovering = null; discoveryAt = Date.now(); });
    return discovering;
  };
  scan();
  return setInterval(() => {
    if (Date.now() - discoveryAt >= 5000) scan();
    for (const source of windows.values()) {
      if (source.win && Date.now() - source.updatedAt >= source.interval()) source.readInBackground().catch(() => {});
    }
  }, 1000).unref();
}
