import fs from 'node:fs';
import { createCommandDispatch } from '../../command.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from '../../../lib/auth.mjs';
import { toolPayload, publicNames, publicResult, wireToolName, publicTool } from '../../../lib/mcp-tool-result.mjs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { createMcpAuthorization } from './authorization.mjs';
import { catalogForTools, relayToolDefinitions, dispatchCompact, hasControl, mcpGuidance } from './compact.mjs';
import { DISCOVERY_META, observeMcpServerBuild } from './protocol.mjs';

const HEADERS = {'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'};

// Temporary opt-in diagnostics, activated only by a local, time-bounded marker.
// Do not log arbitrary client-supplied strings, URLs, headers, payloads, IDs or error messages.
const TRACE_ROUTES = new Set(['/mcp','/oauth/register','/oauth/authorize','/oauth/consent','/oauth/status','/oauth/token',
  '/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server','/.well-known/openid-configuration']);
const TRACE_METHODS = new Set(['initialize','notifications/initialized','tools/list','tools/call','ping',
  'resources/list','prompts/list','resources/templates/list','events/list','events/subscribe','events/unsubscribe',
  'events/status','events/pull','events/ack']);
const TRACE_VERSIONS = new Set(['2025-11-25','2025-06-18','2025-03-26','2024-11-05','2024-10-07']);
const TRACE_ERRORS = new Set([-32700,-32600,-32601,-32602,-32603,-32000,-32001,-32002]);
const versionKind = v => TRACE_VERSIONS.has(v)?v:v?'other':'missing';
const mediaKind = v => {
  const s=typeof v==='string'?v.toLowerCase():'';
  const j=s.includes('application/json'), e=s.includes('text/event-stream');
  return j&&e?'json+sse':j?'json':e?'sse':s.includes('application/x-www-form-urlencoded')?'form':s?'other':'missing';
};
function connectionDiagnostics() {
  let until=0;
  try {
    const marker=path.join(DATA_DIR,'ra-mcp-connection-diagnostic.json');
    if(fs.statSync(marker).size<=128){
      const t=JSON.parse(fs.readFileSync(marker,'utf8')).until;
      if(Number.isSafeInteger(t)&&t>Date.now()&&t<=Date.now()+15*60000)until=t;
    }
  } catch {}
  let remaining=180, seq=0;
  return (req,res,url) => {
    if(!until||Date.now()>=until||remaining<=0||!TRACE_ROUTES.has(url.pathname))return null;
    // The name, agent hint, and clientInfo are never copied from requests.
    const t={seq:++seq,route:url.pathname,httpMethod:['GET','POST','DELETE','OPTIONS'].includes(req.method)?req.method:'other',
      client:'unknown',auth:'not_checked',scope:'none',accept:mediaKind(req.headers.accept),
      contentType:mediaKind(req.headers['content-type']),version:versionKind(req.headers['mcp-protocol-version']),
      sessionHeader:Boolean(req.headers['mcp-session-id']),authorizationHeader:Boolean(req.headers.authorization),
      agentHint:/google|gemini/i.test(typeof req.headers['user-agent']==='string'?req.headers['user-agent']:'')?'google_hint':'unknown',
      rpc:[],rpcErrors:[],toolError:false,transportError:false};
    const start=Date.now();
    let reported=false;
    const finish=closed=>{
      if(reported)return;
      reported=true;
      if(t.client==='chatgpt'||Date.now()>=until||remaining<=0)return;
      remaining--;
      try { console.log('[ra-mcp-connection-trace] '+JSON.stringify({...t,httpStatus:res.headersSent?res.statusCode:null,
        responseType:mediaKind(res.getHeader('content-type')),closedBeforeFinish:closed,elapsedMs:Date.now()-start})); } catch {}
    };
    res.once('finish',()=>finish(false));
    res.once('close',()=>finish(!res.writableFinished));
    return t;
  };
}
const WORK_MARKER = path.join(DATA_DIR, 'ra-mcp-work-events-trace');
const WORK_WINDOW_MS = 5 * 60_000;
const WORK_STAGES = new Set([
  'http_received', 'http_finished', 'http_closed', 'rpc_received', 'rpc_id_ambiguous', 'rpc_response',
  'verification_started', 'verification_failed', 'verification_passed', 'proof_reused',
  'authorization_lost', 'persistence_failed', 'persisted', 'lookup_started', 'dns_result', 'address_rejected', 'proxy_dns_failed',
  'egress_selected', 'egress_preconnect_failed',
  'post_started', 'callback_tcp_connected', 'callback_proxy_connect', 'callback_tls_connected', 'callback_http', 'callback_response_end',
  'response_aborted', 'response_too_large', 'callback_deadline', 'callback_timeout', 'callback_aborted',
  'callback_tls_error', 'callback_connection_error', 'challenge_mismatch', 'challenge_matched',
]);
const CALLBACK_STAGES = new Set(['dns', 'tcp', 'tls', 'proxy_connect', 'target_tls', 'headers', 'body', 'complete']);
const DNS_SOURCES = new Set(['literal', 'system', 'proxy_doh']);
const EGRESS_FIELDS = {
  egress_source: new Set(['explicit', 'environment', 'desktop', 'direct']),
  egress_policy: new Set(['explicit_direct', 'explicit_route', 'webhook_bypass', 'environment_bypass',
    'desktop_after_wildcard', 'automatic']),
  egress_selection: new Set(['reference', 'cached', 'pinned']),
  egress_fallback: new Set(['proxy_dns_probe_failed', 'proxy_unavailable']),
};

function workEventsDiagnostics() {
  if (typeof process.getuid !== 'function') return { begin: () => null, close() {} };
  const uid = process.getuid();
  let observed, window;
  const refresh = () => {
    let stat;
    try { stat = fs.lstatSync(WORK_MARKER, { throwIfNoEntry: false }); } catch { /* Disable on unreadable marker. */ }
    if (!stat?.isFile() || stat.uid !== uid || stat.nlink !== 1 || stat.size !== 0 || (stat.mode & 0o7777) !== 0o600) {
      window = undefined;
      return;
    }
    const key = `${stat.dev}:${stat.ino}:${stat.mtimeMs}`;
    if (key === observed) return;
    observed = key;
    const now = Date.now(), until = stat.mtimeMs + WORK_WINDOW_MS;
    window = stat.mtimeMs <= now && now < until
      ? { until, deadline: performance.now() + (until - now), remaining: 180 } : undefined;
  };
  refresh();
  const poll = setInterval(refresh, 1000).unref();

  const begin = (req, res) => {
    const current = window;
    if (!current || req.method !== 'POST') return;
    const activeAt = time => window === current && current.remaining > 0
      && time < current.until && performance.now() < current.deadline;
    if (!activeAt(Date.now())) return;
    const correlationId = randomUUID();
    const log = (id, method, challengeStage, httpResult, rpcResult, details) => {
      const now = Date.now();
      if (!activeAt(now) || !WORK_STAGES.has(challengeStage)) return;
      current.remaining--;
      const row = { at: new Date(now).toISOString(), method,
        http_result: Number.isInteger(httpResult) && httpResult >= 100 && httpResult <= 599 ? httpResult : null,
        rpc_result: rpcResult === 'ok' || Number.isInteger(rpcResult) ? rpcResult : null,
        challenge_stage: challengeStage, correlation_id: id };
      if (details) {
        if (details.family === 4 || details.family === 6) row.family = details.family;
        for (const key of ['ipv4_count', 'ipv6_count', 'elapsed_ms'])
          if (Number.isSafeInteger(details[key]) && details[key] >= 0) row[key] = details[key];
        if (CALLBACK_STAGES.has(details.transport_stage)) row.transport_stage = details.transport_stage;
        if (DNS_SOURCES.has(details.dns_source)) row.dns_source = details.dns_source;
        if (challengeStage === 'egress_selected' || challengeStage === 'egress_preconnect_failed') {
          for (const [key, allowed] of Object.entries(EGRESS_FIELDS))
            if (allowed.has(details[key])) row[key] = details[key];
        }
      }
      try {
        console.log('[ra-mcp-work-events-trace] ' + JSON.stringify(row));
      } catch { /* Diagnostic output must not affect the request. */ }
    };
    const http = (stage, status) => log(correlationId, 'POST', stage, status);
    const finalize = stage => http(stage, res.headersSent ? res.statusCode : null);
    http('http_received');
    res.once('finish', () => finalize('http_finished'));
    res.once('close', () => { if (!res.writableFinished) finalize('http_closed'); });

    // SDK request IDs are used only inside this HTTP request, including for mixed batches.
    const traces = new Map();
    let sequence = 0;
    return {
      receive(message) {
        if (!activeAt(Date.now()) || !('method' in message && 'id' in message)) return;
        let note;
        if (message.method === 'events/subscribe') {
          const id = `${correlationId}.${++sequence}`;
          note = (stage, status, result, details) => log(id, 'events/subscribe', stage, status, result, details);
          note('rpc_received');
        }
        if (traces.has(message.id)) {
          traces.get(message.id)?.('rpc_id_ambiguous');
          note?.('rpc_id_ambiguous');
          note = undefined;
        }
        traces.set(message.id, note);
      },
      respond(message) {
        if ('result' in message || 'error' in message)
          traces.get(message.id)?.('rpc_response', null, message.error?.code ?? 'ok');
      },
      forRequest: id => traces.get(id),
    };
  };
  return { begin, close() { clearInterval(poll); window = undefined; } };
}
function observeTransport(transport,t,workTrace) {
  if(!t&&!workTrace)return;
  const incoming=transport.onmessage;
  transport.onmessage=(message,extra)=>{
    workTrace?.receive(message);
    if(t)try{
      const m=message?.method;
      if(t.rpc.length<8&&typeof m==='string'){
        const item={method:TRACE_METHODS.has(m)?m:'other'};
        if(m==='initialize')item.version=versionKind(message.params?.protocolVersion);
        t.rpc.push(item);
      }
    }catch{}
    return incoming?.(message,extra);
  };
  const send=transport.send.bind(transport);
  transport.send=(message,options)=>{
    workTrace?.respond(message);
    if(t)try{
      if(message?.error&&t.rpcErrors.length<8)t.rpcErrors.push(TRACE_ERRORS.has(message.error.code)?message.error.code:'other');
      if(message?.result?.isError===true)t.toolError=true;
      if(Array.isArray(message?.result?.tools))t.toolCount=message.result.tools.length;
    }catch{}
    return send(message,options);
  };
}
export function createMcpHttpServer(publicUrl, { auth = createMcpAuthorization(publicUrl),
  events, phoneEnabled = false, definitions = relayToolDefinitions(Boolean(events?.callTool), phoneEnabled),
  dispatch = dispatchCompact, diagnostics = true, getPairedHub, taskPort } = {}) {
  const beginTrace=diagnostics ? connectionDiagnostics() : () => null;
  const workDiagnostics=workEventsDiagnostics();
  const catalog = catalogForTools(definitions);
  const instructions = publicNames(mcpGuidance(definitions));
  const advertised = definitions.map(publicTool);
  const receiptTickets = auth.receiptTickets && { ...auth.receiptTickets, originTransferTransport: getPairedHub };
  const invoke = (access, name, args, context) => {
    const { authorized, signal } = context;
    return dispatch(access, name, args, {
      ...context, describedTools: definitions, receiptTickets, taskPort, pairedHub: getPairedHub?.(),
      eventCall: events?.callTool && ((action, params) => events.callTool(action, params, access,
        () => authorized() && !signal.aborted, signal)),
    });
  };
  const command = createCommandDispatch({ dispatch: invoke, definitions });
  const build = observeMcpServerBuild();
  async function handle(req,res,url) {
    const trace=beginTrace(req,res,url);
    // QA trace only: method/path/status; never log tokens, cookies, OAuth codes, or query strings.
    if (diagnostics && process.env.RA_MCP_TRACE === '1') res.once('finish', () =>
      console.log('[ra-mcp-qa]', req.method, url.pathname, res.statusCode));
    if(url.pathname!=='/mcp')return auth.handle(req,res,url,trace);
    const workTrace=workDiagnostics.begin(req,res);
    if(req.headers.host!==new URL(publicUrl).host){
      res.writeHead(421,HEADERS).end('invalid_host');return;
    }
    const access=auth.token(req);
    if(trace){
      trace.auth=access?'valid':req.headers.authorization?'invalid':'missing';
      trace.client=access?auth.clientKind(access.client):'unknown';
      trace.scope=access?.scope.split(/\s+/).includes('ra:control')?'control':access?'read':'none';
    }
    if(!['POST','GET','DELETE'].includes(req.method)){
      res.writeHead(405,HEADERS).end();return;
    }
    // Preserve anonymous POST tool discovery, but challenge unauthenticated GET SSE connections.
    if (!access && req.method === 'GET') return auth.challenge(res);
    const serverBuild = await build;
    if (res.destroyed) return;
    const version = serverBuild.sha256
      ? serverBuild.package_version + '+sha256.' + serverBuild.sha256.slice(0, 12) : serverBuild.package_version;
    const discovery = { ...catalog, server_build: serverBuild, tool_list_changed_notifications: false,
      transport: 'stateless_streamable_http', server_event_methods: Boolean(events) };
    // This transport has no durable channel for tool-list change notifications.
    const sdk=new Server({name:'rallydeck',title:'RallyDeck',version},
      {capabilities:{tools:{},...(events ? {events:{}} : {})},instructions});
    const canWrite=hasControl(access?.scope);
    sdk.setRequestHandler(ListToolsRequestSchema,async()=>({
      tools:advertised.filter(tool=>!access||canWrite||tool.annotations.readOnlyHint),
      _meta:{[DISCOVERY_META]:discovery},
    }));
    const oauthRequired=(scope,error='invalid_token')=>{
      const needsControl = error === 'insufficient_scope';
      const description = needsControl ? 'RallyDeck control scope required' : 'Authorize or reconnect RallyDeck in your MCP client';
      return {
        content:[{type:'text',text:JSON.stringify(needsControl
          ? {error, required_scope:scope, hint:'Read-only connection. Ask the owner to grant control.'}
          : {error:'authentication_required', required_scope:scope, next_action:'reauthorize',
            hint:'Complete pending authorization or reconnect RallyDeck in your MCP client. Keep the original request ID.'})}],
        isError:true,
        _meta:{'mcp/www_authenticate':[
          'Bearer resource_metadata="'+auth.issuer+'/.well-known/oauth-protected-resource", error="'+error+
          '", error_description="'+description+'", scope="'+scope+'"'
        ]}
      };
    };
    const cancellation = new AbortController();
    res.once('close', () => cancellation.abort());
    const verifyToken = () => {
      if (!access) return false;
      const current = auth.token(req);
      return current?.device.id === access.device.id && current.client === access.client && current.scope === access.scope;
    };
    const authorized = () => !cancellation.signal.aborted && verifyToken();
    const authorizeBackground = () => canWrite && (auth.canDispatch
      ? auth.canDispatch({ device: access.device.id, client: access.client }) : verifyToken());
    if (events) for (const method of ['events/list','events/subscribe','events/unsubscribe','events/status','events/pull','events/ack']) {
      sdk.setRequestHandler(z.object({ method: z.literal(method), params: z.unknown().optional() }),
        (message, context) => events.handle(method, message.params, access, () => authorized() && !context.signal.aborted,
          workTrace?.forRequest(context.requestId), method === 'events/pull'
            ? AbortSignal.any([cancellation.signal, context.signal]) : undefined));
    }
    sdk.setRequestHandler(CallToolRequestSchema,async (message, context)=>{
      const {name: requested,arguments:args={}}=message.params;
      const name = wireToolName(requested);
      const required=name==='ra_read'?'ra:read':'ra:control';
      if(!access)return oauthRequired(required);
      if(name==='ra_control'&&!canWrite)return oauthRequired(required,'insufficient_scope');
      const signal = AbortSignal.any([cancellation.signal, context.signal]);
      const raw = await invoke(access, name, args, { signal, authorized, authorizeBackground });
      const result = requested === name ? raw : publicResult(raw, args.action === 'describe');
      // JSON action outcomes carry recovery information even when the action was rejected.
      // Reserve the transport error flag for failures without a usable outcome and OAuth challenges.
      const outcome = result.isError && !result._meta?.['mcp/www_authenticate'] && typeof toolPayload(result)?.error === 'string'
        ? { ...result, isError: false } : result;
      if (name === 'ra_read' && args.action === 'describe')
        return { ...outcome, _meta: { ...outcome._meta, [DISCOVERY_META]: discovery } };
      return outcome;
    });
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
    try {
      await sdk.connect(transport);
      observeTransport(transport,trace,workTrace);
      await transport.handleRequest(req,res);
    }catch(error){
      if(trace)trace.transportError=true;
      if(!res.headersSent){res.writeHead(500,HEADERS).end('mcp_unavailable');}
    }finally {
      if(res.writableFinished)await sdk.close().catch(()=>{});
      else res.once('close',()=>sdk.close().catch(()=>{}));
    }
  }
  return {handle,command,auth:{ ...auth, receiptTickets },manualWakeup:events?.manualWakeup,close() { workDiagnostics.close(); events?.close(); }};
}
