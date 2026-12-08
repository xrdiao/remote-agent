import fs from 'node:fs';
import http from 'node:http';
import { openRustExecutionCore } from './core/lifecycle.mjs';
import { CONFIG, PORT } from './config.mjs';
import { DATA_DIR, needsTotp } from '../lib/auth.mjs';
import { authenticateRequest } from '../lib/device-proof.mjs';
import { approvalApi } from './http/approval.mjs';
import { pairedHubApi } from './http/paired-hub.mjs';
import { relayHttp } from './http/relay.mjs';
import { corsHeaders, json, originAllowed, SECURITY_HEADERS, verifyBufferedBody } from './http/static.mjs';
import { createPairedHubAdapter } from './hub/adapter.mjs';
import { createMcpHttpServer } from './integrations/ra-mcp/http-server.mjs';
import { createLinuxLiteDispatch, linuxLiteHubCapabilities, linuxLiteToolSurface } from './integrations/ra-mcp/linux-lite.mjs';
import { agentPeerTransport, receivePeerAgent } from './peer/agent.mjs';

if (process.platform !== 'linux') throw Error('RA Linux Lite requires Linux');
const publicUrl = process.env.RA_MCP_PUBLIC_URL || CONFIG.mcp?.publicUrl;
if (!publicUrl) throw Error('Configure RA_MCP_PUBLIC_URL or mcp.publicUrl for the Linux Lite OAuth issuer');
const core = await openRustExecutionCore(DATA_DIR, {
  enabledDrivers: [],
  binary: process.env.RA_RUST_CORE_BIN || CONFIG.rust_core_binary,
  authorizeDispatch: () => false,
});
const shutdown = new AbortController();
const dispatch = createLinuxLiteDispatch(shutdown.signal);
const mcp = createMcpHttpServer(publicUrl, {
  definitions: linuxLiteToolSurface,
  dispatch: dispatch.mcp,
  getPairedHub: () => agentPeerTransport(pairedHub),
});
const getReceiptTickets = () => mcp.auth.receiptTickets;
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
const pairedHub = createPairedHubAdapter({
  defaultUrl: process.env.RA_HUB_ADAPTER_URL,
  dispatch: dispatch.peer,
  getReceiptTickets,
  tools: linuxLiteHubCapabilities,
});

const server = http.createServer(relayHttp(async (req, res, url) => {
  const route = url.pathname;
  if (req.method === 'OPTIONS') return res.writeHead(originAllowed(req) ? 204 : 403, corsHeaders(req)).end();
  if (route === '/mcp' || route.startsWith('/oauth/') || route.startsWith('/.well-known/oauth-')
      || route === '/.well-known/openid-configuration') return mcp.handle(req, res, url);
  if (req.method === 'POST' && !originAllowed(req)) return json(req, res, 403, { error: 'bad origin' });
  if (route === '/url.json') return json(req, res, 200, { self: true });
  if (route.startsWith('/api/approval/')) return approvalApi(req, res, route);
  if (route === '/api/peer-agent') return receivePeerAgent(req, res, { dispatch: dispatch.peer, getReceiptTickets });
  if (route === '/api/hub' || route === '/api/hub/invoke') {
    const device = authenticateRequest(req);
    if (!device || needsTotp(device)) return json(req, res, 401, { error: 'device_not_authorized' });
    if (req.method === 'POST') {
      try { await verifyBufferedBody(req, 224 * 1024); }
      catch {
        if (!res.destroyed) return json(req, res, 400, { error: 'invalid_signed_request_body' });
        return;
      }
    }
    return pairedHubApi(req, res, route, device, () => pairedHub);
  }
  return res.writeHead(404, SECURITY_HEADERS).end('not found');
}));

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
  shutdown.abort();
  mcp.close();
  await core.close();
  pairedHub.close();
  server.close(() => { process.exitCode = signal === 'SIGINT' ? 130 : 143; });
  const timer = setTimeout(() => server.closeAllConnections(), 1500);
  timer.unref();
});
server.listen(PORT, process.env.HOST || '127.0.0.1', () => {
  console.log('[ra-linux-lite] MCP ready on port ' + server.address().port);
});
