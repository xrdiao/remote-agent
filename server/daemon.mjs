import { agentCatalogScript } from './agents/definitions.mjs';
import { agentAppearanceCss } from './agents/appearance.mjs';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG, PORT, HOST, TUNNEL, PUBLISH_REPO, ALLOWED_ORIGINS, loadConfig } from './config.mjs';
import { DATA_DIR, computerId, listDevices, saveState, saveConfig, normalizeAppUrl } from '../lib/auth.mjs';
import { startWatcher, deliver } from '../lib/notify.mjs';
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

import { AGENT_REGISTRY } from './apps/index.mjs';
import { AGENT_LIFECYCLES } from './agents/registry.mjs';
import { fusionRuntime } from './fusion/runner.mjs';
import { attachFusionPresenter } from './fusion/presenter.mjs';
import { terminalService } from './terminal-service.mjs';
import { initializeUploads } from '../lib/uploads.mjs';
import { watchDispatchOccupancy } from './core/driver.mjs';
import { startTaskDiagnosticRetention } from './agent/task-diagnostics.mjs';
import { createRustHubAuthority, createRustMcpTaskPort } from './core/mcp.mjs';
import { listenForWorkWakeups } from './integrations/ra-mcp/work-wakeup.mjs';
import { SessionRecovery } from './ws/recovery.mjs';
import { allowsSelfAdaptation, openRustExecutionCore, selfAdaptationConfig, startSelfAdaptation } from './core/lifecycle.mjs';
import { commandPath, commandHttp, currentPairedCommand, createCommandDispatch } from './command.mjs';
import { createMcpAuthorization } from './integrations/ra-mcp/authorization.mjs';

const recovery = new SessionRecovery();
const stopDriverLifecycles = [];
let core, hubAdapter, pairedHub, pairedHubInstance;
const remoteMcpUrl = process.env.RD_MCP_PUBLIC_URL || process.env.RA_MCP_PUBLIC_URL || CONFIG.mcp?.publicUrl;
let taskPort;
const hubAuthority = createRustHubAuthority({verify:(authority,fresh,onUnavailable)=>
  pairedHubInstance?.authorizeGrant(authority.hub_grant,{fresh,onUnavailable})??false});
let adaptation;
try { adaptation = selfAdaptationConfig(CONFIG.selfAdaptation); }
catch (error) { console.warn('[ra-feedback] invalid maintainer configuration', error.code || error.message); }
let stopSelfAdaptation;
const rustAuth = remoteMcpUrl ? createMcpAuthorization(remoteMcpUrl) : null;
const authorizeDispatch = (authority,_action,fresh=false,onUnavailable) => authority.authorization_ref === 'ra-self-adaptation'
  ? allowsSelfAdaptation(adaptation, authority, currentPairedCommand) : authority.authorization_ref === 'mcp-oauth'
  ? rustAuth?.canDispatch({ device: authority.device_id, client: authority.principal_id }) === true
  : authority.authorization_ref === 'paired-pwa' ? currentPairedCommand(authority) : hubAuthority.permits(authority,fresh,onUnavailable);
const hubUrl = process.env.RA_HUB_ADAPTER_URL || '';
const getPairedHub = () => pairedHub ??= import('./hub/adapter.mjs')
  .then(({ createPairedHubAdapter }) => pairedHubInstance = createPairedHubAdapter({
    defaultUrl: hubUrl, getReceiptTickets, taskPort, onPaired: () => hubAdapter?.close(),
    feedbackMaintainer: Boolean(adaptation),
    mobileUrl: () => {
      const address = server.address();
      if (!address?.port) return '';
      const host = address.address === '::' ? '::1' : address.address === '0.0.0.0' ? '127.0.0.1' : address.address;
      return 'http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + address.port;
    },
  }));
let remoteMcp, workWakeupSocket;
const overviewEntries = [{ id: 'pwa', name: 'PWA' }];
const getAgentPeer = () => pairedHubInstance;
const getRemoteMcp = () => remoteMcp ??= import('./integrations/ra-mcp/server.mjs')
  .then(({ createRemoteMcpServer, configuredMcpPhones }) => {
    const mcp = createRemoteMcpServer(remoteMcpUrl, {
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


const command = createCommandDispatch({ options: () => ({ taskPort }) });
let stopPwaTaskEvents;
const stopDispatchOccupancy = watchDispatchOccupancy();
const stopTaskDiagnostics = startTaskDiagnosticRetention();

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.once(signal, async () => {
  stopDispatchOccupancy();
  stopPwaTaskEvents?.();
  stopSelfAdaptation?.();
  fusionRuntime.stopReconciliation();
  stopTaskDiagnostics();
  workWakeupSocket?.close();
  hubAdapter?.close();
  pairedHubInstance?.close();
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
  if (url.pathname === commandPath) {
    if (!originAllowed(req)) return json(req, res, 403, { error: 'bad origin' });
    return commandHttp(req, res, { auth: rustAuth, dispatch: command,
      oauthDispatch: async (...args) => (await getRemoteMcp()).command(...args) });
  }
  if (url.pathname.startsWith('/api/')) return handleApi(req, res, url.pathname, core.workspace, getPairedHub, overviewConnection, getReceiptTickets, taskPort);
  if (req.method === 'GET' && serveApp(res, url.pathname === '/' ? 'index.html' : url.pathname)) return;
  res.writeHead(404, SECURITY_HEADERS).end('not found');
}));
const sockets = attachWss(server, recovery, command);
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

const lanIps = () => Object.values(os.networkInterfaces()).flat()
  .filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);

core = await openRustExecutionCore(DATA_DIR, {
  computerId: computerId(), sessions: device => recovery.activeSessions(device),
  agents: AGENT_REGISTRY,
  binary: process.env.RA_RUST_CORE_BIN || CONFIG.rust_core_binary,
  capacity: CONFIG.dispatchConcurrency ?? 3, fusionWorkerCapacity: CONFIG.fusionWorkerConcurrency ?? 3,
  enabledDrivers: process.env.RA_DRIVERS ?? CONFIG.enabled_drivers,
  authorizeDispatch,
});
taskPort = createRustMcpTaskPort(core, computerId, hubAuthority);
stopSelfAdaptation = startSelfAdaptation(core, adaptation, computerId, currentPairedCommand);
server.listen(PORT, HOST, async () => {
  const recent = new Set();
  stopPwaTaskEvents = subscribeTaskEvents({
    wants: () => false,
    observes: () => false,
    publish(event) {
      if (event.source === 'gate' && event.name === 'gate.requires_human' && event.operator) {
        const msg = event.channel_result;
        void deliver({ kind:'waiting', title:'RD · 需要答复', body:msg, win:event.app }, event.operator)
          .catch(() => console.warn('[ra-gate] notification unavailable'));
        for (const socket of sockets.clients) if (socket.pairedDeviceId === event.operator && socket.readyState === 1)
          socket.send(JSON.stringify({ t:'status', ok:true, gate_id:event.occurrence, msg }));
        return;
      }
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
  attachFusionPresenter();
  const dispatchReady = remoteMcpUrl ? getRemoteMcp().catch(() => console.error('[ra-mcp] startup unavailable')) : undefined;
  fusionRuntime.initialize({ adapterRegistry: AGENT_REGISTRY, dispatchReady, authorizeDispatch, getAgentPeer });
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
  console.log(`RallyDeck 已启动，端口 ${PORT}`);
  console.log(`数据目录：${DATA_DIR}`);
  console.log(`已配对 ${listDevices().length} 台设备。添加新设备：npm run pair`);
  detectAppUrl();
  if (dispatchReady) await dispatchReady;
  const watchers = AGENT_LIFECYCLES.flatMap(({ watch }) => watch ? [watch] : []);
  startWatcher({
    listWindows: () => watchers.flatMap(watch => watch.listWindows().map(window => ({
      ...window, readStates: () => watch.readStates(),
    }))),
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
