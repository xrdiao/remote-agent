import { samePath } from '../../../lib/platform.mjs';
import { sessionId } from '../../../lib/session-library.mjs';
import { awaitCdpRead, cdpRead } from '../../cdp.mjs';
import { helpersCall } from '../../page/build.mjs';

function mergeDevinCatalogs(catalogs) {
  const ready = catalogs.filter(catalog => catalog.ready), rows = new Map(), removedAt = {};
  for (const catalog of ready) {
    for (const row of catalog.rows) {
      const previous = rows.get(row.id);
      if (!previous || row.at > previous.at || row.at === previous.at && row.archived) rows.set(row.id, row);
    }
    for (const [id, at] of Object.entries(catalog.removedAt || {})) removedAt[id] = Math.max(removedAt[id] || 0, at);
  }
  if (catalogs.length === ready.length && ready.every(catalog => catalog.cliReady)) {
    const at = Math.min(...ready.map(catalog => catalog.at));
    for (const id of ready[0].missing) if (ready.every(catalog => catalog.missing.includes(id))) removedAt[id] = Math.max(removedAt[id] || 0, at);
  }
  return { ready: ready.length > 0, complete: false, rows: [...rows.values()], removed: Object.keys(removedAt), removedAt };
}
export async function devinSource(windows, refreshSessionCatalog, thread, preferred = '', project = null, { legacyOwnerOnly = false, currentOnly = false } = {}) {
  const id = sessionId('devin', thread);
  const sources = [...windows].filter(source => source.win?.app === 'devin' && source.cdp.ws?.readyState === 1);
  const choose = candidates => candidates.find(source => source.snapshot?.chat?.thread === id)
    || candidates.find(source => source.thread === id)
    || candidates.find(source => source.win.id === preferred) || candidates[0];
  const candidates = () => sources.filter(source => {
    const row = source.devinCatalog?.get(id);
    return row?.workspace && !row.archived && (!project || samePath(row.workspace, project.root));
  });
  if (!sources.length) return;
  let registered = candidates();
  if (currentOnly) {
    const matches = registered.filter(source => source.snapshot?.chat?.thread === id && !source.snapshot.chat.readonly);
    if (matches.length === 1) return matches[0];
    return;
  }
  if (id.startsWith('acp/devin-cli/')) {
    if (!registered.length) {
      await awaitCdpRead(refreshSessionCatalog(choose(sources), true));
      registered = candidates();
    }
    const expression = helpersCall(`nativeSessionInfo('devin', ${JSON.stringify(id)}, 'connection')`);
    const connections = await Promise.all(registered.map(async source =>
      ({ source, state: await source.cdp.evaluate(expression) })));
    const owner = choose(connections.filter(row => row.state === 'success').map(row => row.source));
    if (owner || legacyOwnerOnly) return owner;
    return choose(connections.filter(row => row.state !== 'failed').map(row => row.source)) || choose(registered);
  }
  if (!legacyOwnerOnly) return choose(registered)
    || choose(sources.filter(source => source.thread === id || source.catalog?.some(row => row.id === id)));
}

function loadNativeApi() {
  if (!this.nativeApi) {
    const loading = cdpRead.run(null, async () => {
      await this.cdp.send('Runtime.enable');
      if (await this.cdp.evaluate(`(async () => {
        const map = () => [...document.querySelectorAll('script[type="importmap"]')].some(script => script.textContent.includes('@exa/chat-client'));
        const deadline = Date.now() + 8000;
        while (!map() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
        if (!map()) throw new Error('Devin 原生会话模块尚未就绪');
        const native = await import('@exa/chat-client');
        const sessionMethods = ['listedSessions', 'isKnownSession', 'getSessionRow', 'sessionProviderId', 'sessionTitle',
          'sessionCwdOf', 'sessionConfigOptions', 'deriveAgentStatus', 'subscribeSessionFeed'];
        const engineMethods = ['peekSession', 'hostFor'];
        const shared = sessionMethods.every(name => typeof native[name] === 'function')
          && engineMethods.every(name => typeof native.sharedAcpEngine?.[name] === 'function');
        const store = native.acpStore;
        const legacy = ['getState', 'subscribe', 'dispatch'].every(name => typeof store?.[name] === 'function')
          && Array.isArray(store.getState().acp?.sessions)
          && ['getAllMessages', 'loadSessionThunk', 'sendAgentRequestThunk', 'tryGetAcpSingleton']
            .every(name => typeof native[name] === 'function');
        if (!shared && !legacy) {
          return false;
        }
        window.__remoteAgentDevinNative = native;
        window.__remoteAgentDevinLegacy = !shared;
        return true;
      })()`) === false) throw Object.assign(new Error('当前 Devin 原生会话模块不支持 RA 所需的读取接口'),
        { code: 'native_compatibility_api_missing' });
    }).catch(error => {
      if (this.nativeApi === loading) this.nativeApi = null;
      throw error;
    });
    this.nativeApi = loading;
  }
  return this.nativeApi;
}
export const devinWindow = {
  connect: loadNativeApi,
  mergeCatalogs: (catalogs, deferred) => mergeDevinCatalogs([...catalogs, ...deferred.map(() => ({ ready: false }))]),
  async readCatalog(window, ids, read) {
    const result = await read(window, ids);
    if (result.ready) window.devinCatalog = new Map(result.rows.map(row => [row.id, { ...row, observedAt: result.at }]));
    return result;
  },
  catalogExpression: 'sessionPickerRows(true)',
};
