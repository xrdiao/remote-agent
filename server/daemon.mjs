import { agentCatalogScript, isWindowAgent } from './agents/definitions.mjs';
import { agentAppearanceCss } from './agents/appearance.mjs';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG, PORT, HOST, TUNNEL, PUBLISH_REPO, ALLOWED_ORIGINS, loadConfig } from './config.mjs';
import { DATA_DIR, computerId, listDevices, saveState, saveConfig, normalizeAppUrl } from '../lib/auth.mjs';
import { startWatcher } from '../lib/notify.mjs';
import { listWindows } from './windows.mjs';
import { handleApi } from './http/api.mjs';
import { relayHttp } from './http/relay.mjs';
import { SECURITY_HEADERS, serveApp, json, corsHeaders, originAllowed } from './http/static.mjs';
import { attachWss, deviceLatencyMs } from './ws.mjs';
import { subscribeTaskEvents, taskEventId } from './core/driver.mjs';
import { sessionLibrarySnapshot } from '../lib/session-library.mjs';
import { preloadVoice } from './voice/service.mjs';
import { offerFirstPairing } from './util.mjs';
import { run } from './publish/pages.mjs';
import { startTunnel } from './publish/tunnel.mjs';
import { startProjectWindowCleanup } from './project-windows.mjs';
import { NativeCdp, nativeWindow, nativeTargets, startNativeWindows } from './native-windows.mjs';

import { AGENT_REGISTRY } from './apps/index.mjs';
import { AGENT_LIFECYCLES } from './agents/registry.mjs';
import { fusionRuntime } from './fusion/runner.mjs';
import { attachFusionPresenter } from './fusion/presenter.mjs';
import { terminalService } from './terminal-service.mjs';
import { initializeUploads } from '../lib/uploads.mjs';
import { stopPeerJobs } from './peer/jobs.mjs';
import { watchDispatchOccupancy } from './core/driver.mjs';
import { startTaskDiagnosticRetention } from './agent/task-diagnostics.mjs';
import { createRustHubAuthority, createRustMcpTaskPort } from './core/mcp.mjs';
import { listenForWorkWakeups } from './integrations/ra-mcp/work-wakeup.mjs';
import { SessionRecovery } from './ws/recovery.mjs';
import { openRustExecutionCore } from './core/lifecycle.mjs';
import { createMcpAuthorization } from './integrations/ra-mcp/authorization.mjs';

const recovery = new SessionRecovery();
const stopDriverLifecycles = [];
let core, chatgptBridge, hubAdapter, pairedHub, pairedHubInstance;
const remoteMcpUrl = process.env.RA_MCP_PUBLIC_URL || CONFIG.mcp?.publicUrl;
let taskPort;
const hubAuthority = createRustHubAuthority();
const rustAuth = remoteMcpUrl ? createMcpAuthorization(remoteMcpUrl) : null;
const hubUrl = process.env.RA_HUB_ADAPTER_URL || '';
const getPairedHub = () => pairedHub ??= import('./hub/adapter.mjs')
  .then(({ createPairedHubAdapter }) => pairedHubInstance = createPairedHubAdapter({
    defaultUrl: hubUrl, getReceiptTickets, taskPort, onPaired: () => hubAdapter?.close(),
    mobileUrl: () => {
      const address = server.address();
      if (!address?.port) return '';
      const host = address.address === '::' ? '::1' : address.address === '0.0.0.0' ? '127.0.0.1' : address.address;
      return 'http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + address.port;
    },
  }));
let remoteMcp, workWakeupSocket;
const overviewEntries = [{ id: 'pwa', name: 'PWA' }];
const getRemoteMcp = () => remoteMcp ??= Promise.all([import('./integrations/ra-mcp/server.mjs'), import('./peer/agent.mjs')])
  .then(([{ createRemoteMcpServer, configuredMcpPhones }, { agentPeerTransport }]) => {
    const mcp = createRemoteMcpServer(remoteMcpUrl, {
      getPairedHub: () => agentPeerTransport(pairedHubInstance),
      phoneEnabled: configuredMcpPhones(CONFIG),
      ...(rustAuth && { auth: rustAuth, taskPort, taskEventPort: core.events }),
    });
    for (const lifecycle of AGENT_LIFECYCLES) lifecycle.authorizeQueue?.(mcp.auth.canDispatch);
    if (mcp.manualWakeup) void listenForWorkWakeups(DATA_DIR, mcp.manualWakeup)
      .then(socket => { workWakeupSocket = socket; })
      .catch(() => console.error('[ra-mcp] local Work wakeup socket unavailable'));
    overviewEntries.push({ id: 'mcp', name: 'MCP' });
    return mcp;
  });

const getReceiptTickets = async () => remoteMcpUrl ? (await getRemoteMcp()).auth.receiptTickets : undefined;


let stopPwaTaskEvents;
const stopDispatchOccupancy = watchDispatchOccupancy();
const stopTaskDiagnostics = startTaskDiagnosticRetention();

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.once(signal, async () => {
  stopDispatchOccupancy();
  stopPwaTaskEvents?.();
  fusionRuntime.stopReconciliation();
  stopTaskDiagnostics();
  workWakeupSocket?.close();
  hubAdapter?.close();
  pairedHubInstance?.close();
  try { chatgptBridge?.close(); } catch (error) { console.error('[chatgpt] bridge cleanup failed'); }
  try { stopPeerJobs(); } catch (error) { console.error('[peer]', error.message); }
  terminalService.dispose();
  for (const stop of stopDriverLifecycles) stop?.();
  for (const lifecycle of AGENT_LIFECYCLES) lifecycle.close?.();
  try { await core?.close(); }
  finally { process.exit(code); }
});

const server = http.createServer(relayHttp(async (req, res, url) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(originAllowed(req) ? 204 : 403, corsHeaders(req));
    return res.end();
  }
  // The same app also runs from GitHub Pages; there url.json holds the encrypted relay address instead.
  if (remoteMcpUrl && (url.pathname === '/mcp' || url.pathname.startsWith('/oauth/')
      || url.pathname.startsWith('/.well-known/oauth-') || url.pathname === '/.well-known/openid-configuration')) {
    try {
      return (await getRemoteMcp()).handle(req, res, url);
    }
    catch (error) { console.error('[ra-mcp] unavailable: ' + error.message);
      return json(req, res, 503, { error: 'ra_mcp_unavailable' }); }
  }
  if (req.method === 'GET' && url.pathname === '/js/agent-catalog.js') {
    res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(agentCatalogScript(process.env.RA_DRIVERS ?? CONFIG.enabled_drivers));
  }
  if (req.method === 'GET' && url.pathname === '/css/driver-appearance.css' && /^\d+$/.test(url.searchParams.get('v') || '')) {
    res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(agentAppearanceCss(url.searchParams.get('v')));
  }
  if (url.pathname === '/url.json') return json(req, res, 200, { self: true });
  if (url.pathname.startsWith('/api/')) return handleApi(req, res, url.pathname, core.workspace, getPairedHub, overviewConnection, getReceiptTickets, taskPort);
  if (req.method === 'GET' && serveApp(res, url.pathname === '/' ? 'index.html' : url.pathname)) return;
  res.writeHead(404, SECURITY_HEADERS).end('not found');
}));
const sockets = attachWss(server, recovery);
const overviewConnection = deviceId => ({ entries: overviewEntries, latencyMs: deviceLatencyMs(sockets, deviceId) });

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
const orphanUploads = initializeUploads(path.join(DATA_DIR, 'uploads'), listDevices().map(device => device.id));
if (orphanUploads.length) console.log(`未登记的旧上传目录已保留，待确认回收：${orphanUploads.join('，')}`);

// Pages on a user site with a custom domain serves project sites from that domain too.
// Ask gh for the real address once, persist it, and allow its origin. Best effort only.
export async function detectAppUrl() {
  if (!PUBLISH_REPO || normalizeAppUrl(loadConfig().appUrl)) return;
  try {
    const u = normalizeAppUrl(await run('gh', ['api', `repos/${PUBLISH_REPO}/pages`, '--jq', '.html_url']));
    if (!u || new URL(u).origin === `https://${PUBLISH_REPO.split('/')[0].toLowerCase()}.github.io`) return;
    const cfg = loadConfig();
    cfg.appUrl = u;
    saveConfig(cfg);
    ALLOWED_ORIGINS.add(new URL(u).origin);
    console.log(`检测到自定义域名，手机 App 固定地址：${u}`);
  } catch {}
}

// Notifications follow native conversation identities.
let qaNativeDiscoverySignature = '';
async function watchTargets() {
  const report = process.env.RA_MCP_TEST_ROOT ? [] : null;
  const wins = await listWindows(report);
  if (report) {
    const diagnostic = JSON.stringify(report.map(({app,windows,address,error,timeout}) => ({app,windows,address,error,timeout})));
    if (diagnostic !== qaNativeDiscoverySignature) {
      qaNativeDiscoverySignature = diagnostic;
      console.log('[ra-native-qa] ' + diagnostic);
    }
  }
  const out = wins.filter(win => isWindowAgent(win.app));
  for (const { adapter } of Object.values(AGENT_REGISTRY)) if (adapter.watchTargets)
    out.push(...await adapter.watchTargets());
  return out;
}

const lanIps = () => Object.values(os.networkInterfaces()).flat()
  .filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);

core = await openRustExecutionCore(DATA_DIR, {
  computerId: computerId(), sessions: device => recovery.activeSessions(device),
  agents: AGENT_REGISTRY,
  binary: process.env.RA_RUST_CORE_BIN || CONFIG.rust_core_binary,
  capacity: CONFIG.dispatchConcurrency ?? 3, enabledDrivers: process.env.RA_DRIVERS ?? CONFIG.enabled_drivers,
  authorizeDispatch: authority => authority.authorization_ref === 'mcp-oauth'
      ? rustAuth?.canDispatch({ device: authority.device_id, client: authority.principal_id }) === true
      : hubAuthority.permits(authority),
});
taskPort = createRustMcpTaskPort(core, computerId, hubAuthority);
server.listen(PORT, HOST, async () => {
  const recent = new Set();
  stopPwaTaskEvents = subscribeTaskEvents({
    wants: () => false,
    observes: () => false,
    publish(event) {
      if (event.source !== 'mcp' || !event.deliveries) return;
      const eventId = taskEventId(event);
      if (recent.has(eventId)) return;
      recent.add(eventId);
      if (recent.size > 4096) recent.delete(recent.values().next().value);
      const message = JSON.stringify({ t: 'sessionLibrary', ...sessionLibrarySnapshot(),
        task_event: { event_id: eventId, task_id: event.taskId, app: event.app, name: event.name, state: event.state } });
      for (const connection of sockets.clients) {
        if (connection.pairedDeviceId === event.owner && connection.readyState === 1) connection.send(message);
      }
    },
  });
  startNativeWindows(watchTargets);
  attachFusionPresenter();
  const dispatchReady = remoteMcpUrl ? getRemoteMcp().catch(() => console.error('[ra-mcp] startup unavailable')) : undefined;
  fusionRuntime.initialize({ adapterRegistry: AGENT_REGISTRY, dispatchReady });
  for (const lifecycle of AGENT_LIFECYCLES) stopDriverLifecycles.push(lifecycle.start?.());
  if (fs.existsSync(path.join(DATA_DIR, 'hub-adapter', 'binding.json'))) {
    getPairedHub().catch(() => console.error('[hub-adapter] startup rejected'));
  } else if (hubUrl.startsWith('ws://')) {
    import('./integrations/ra-mcp/hub-adapter.mjs').then(({ startHubAdapter }) => {
      hubAdapter = startHubAdapter(hubUrl, {
        getAuthorization: async () => remoteMcpUrl ? (await getRemoteMcp()).auth : null, taskPort,
      });
    }).catch(() => console.error('[hub-adapter] startup rejected'));
  }
  // Optional, local-only integration. An owner-approved policy is required.
  // Normal RA startup exposes no additional service or tools by default.
  if (process.env.RA_CHATGPT_CONFIG) {
    try {
      const { startChatgptBridge } = await import('./integrations/chatgpt/bridge.mjs');
      chatgptBridge = await startChatgptBridge(process.env.RA_CHATGPT_CONFIG);
      console.log('[chatgpt] private Unix socket bridge ready');
    } catch (error) { console.error('[chatgpt] bridge disabled: ' + (error.code || 'policy_or_startup_error')); }
  }
  console.log(`Remote Agent 已启动，端口 ${PORT}`);
  console.log(`数据目录：${DATA_DIR}`);
  console.log(`已配对 ${listDevices().length} 台设备。添加新设备：npm run pair`);
  detectAppUrl();
  startProjectWindowCleanup();
  if (dispatchReady) await dispatchReady;
  const watchers = AGENT_LIFECYCLES.flatMap(({ watch }) => watch ? [watch] : []);
  startWatcher({
    listWindows: () => [...nativeTargets(), ...watchers.flatMap(watch => watch.listWindows())],
    openCdp: async address => {
      const watch = watchers.find(entry => entry.matches(address));
      if (watch) return { watch, close() {} };
      const cdp = new NativeCdp(address);
      await cdp.connect();
      return cdp;
    },
    readStates: async cdp => cdp.watch ? cdp.watch.readStates() : (await nativeWindow(cdp).read()).states,
  });
  try {
    const wins = await listWindows();
    for (const app of new Set(wins.map(win => win.app))) await AGENT_REGISTRY[app]?.adapter.connectRuntime?.();
    console.log(`已连上 ${wins.length} 个窗口：${wins.map(w => `${w.app}:${w.title}`).join(' | ')}`);
  } catch (e) {
    console.log(`!! ${e.message}`);
  }
  preloadVoice();
  const addresses = HOST === '0.0.0.0' || HOST === '::' ? lanIps() : [HOST];
  const urls = addresses.map(host => `http://${host.includes(':') ? '[' + host + ']' : host}:${PORT}/`);
  const [localUrl = ''] = urls;
  for (const url of urls) console.log(`  本地入口：${url}`);
  if (TUNNEL) {
    saveState({ localUrl });
    console.log('正在建立 Cloudflare 公网隧道…');
    startTunnel();
  } else if (localUrl) {
    saveState({ localUrl, ...(!PUBLISH_REPO ? { relayUrl: localUrl } : {}) });
    offerFirstPairing();
  }
});
