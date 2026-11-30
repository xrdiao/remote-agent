import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { egressAgent, openEgressSocket } from './egress-connect.mjs';
import { webhookEgress } from './egress.mjs';
import { resolveProxyDns } from './proxy-dns.mjs';

const reserved = new BlockList(), unicast6 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) reserved.addSubnet(address, prefix);
unicast6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]])
  reserved.addSubnet(address, prefix, 'ipv6');

export function isPublicWebhookAddress(address) {
  const family = isIP(address);
  return family === 4 ? !reserved.check(address)
    : family === 6 && !address.includes('%') && unicast6.check(address, 'ipv6') && !reserved.check(address, 'ipv6');
}

export function callbackUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/.test(value)
      || !/^https:\/\/[^/?#@]+(?=[/?#]|$)/i.test(value) || value.includes('#')) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    return url;
  } catch { return null; }
}

export function webhookSecret(value) {
  if (typeof value !== 'string' || !/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/.test(value)) return null;
  const key = Buffer.from(value.slice(6), 'base64'), canonical = key.toString('base64');
  return key.length >= 24 && key.length <= 64
    && [canonical, canonical.replace(/=+$/, '')].includes(value.slice(6)) ? key : null;
}

export class CallbackError extends Error {
  constructor(reason, transient = false, unknown = false) {
    super(reason); this.reason = reason; this.transient = transient; this.unknown = unknown;
  }
}

function resolveWithDeadline(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function canRetryEgressConnection(error) {
  return error.name === 'TimeoutError' || ['proxy_connection_failed', 'proxy_connect_rejected', 'proxy_auth_failed'].includes(error.egressCode)
    || ['ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENETDOWN'].includes(error.code);
}

export async function postWebhook({ url, body, headers, verify, signal, authorized, note, requiredRoute },
  { resolveHost = lookup, resolveProxy = resolveProxyDns, connect = request, open = openEgressSocket,
    egress = connect === request ? webhookEgress : null } = {}) {
  const target = callbackUrl(url);
  if (!target) throw new CallbackError('challenge_failed');
  const deadline = AbortSignal.timeout(8000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const host = target.hostname.replace(/^\[|\]$/g, '');
  let phase = 'dns', selectedFamily, selectedAddress;
  let route, socket, agent, submitted = false, receivedHeaders = false;
  const start = note ? performance.now() : 0;
  const trace = note && ((stage, status, counts) => note(stage, status, undefined, {
    ...counts, family: selectedFamily, transport_stage: phase, elapsed_ms: Math.round(performance.now() - start),
  }));
  const onDeadline = trace && (() => trace('callback_deadline'));
  if (onDeadline) deadline.addEventListener('abort', onDeadline, { once: true });
  const hostFamily = isIP(host);
  const literal = hostFamily ? [{ address: host, family: hostFamily }] : [];
  const checkAuthorization = () => {
    stop.throwIfAborted();
    if (authorized()) return;
    note?.('authorization_lost');
    throw new CallbackError('challenge_failed');
  };
  const resolveTarget = async () => {
    const dns_source = hostFamily ? 'literal' : route?.proxy ? 'proxy_doh' : 'system';
    if (!hostFamily) trace?.('lookup_started', undefined, { dns_source });
    const addresses = hostFamily ? literal : route?.proxy
      ? await resolveWithDeadline(resolveProxy(route, host, stop, isPublicWebhookAddress), stop)
      : await resolveWithDeadline(resolveHost(host, { all: true, verbatim: true }), stop);
    if (trace) {
      let ipv4_count = 0, ipv6_count = 0;
      for (const { family } of addresses) {
        if (family === 4) ipv4_count++;
        if (family === 6) ipv6_count++;
      }
      trace('dns_result', undefined, { ipv4_count, ipv6_count, dns_source });
    }
    if (!addresses.length || addresses.some(({ address, family }) => family !== isIP(address) || !isPublicWebhookAddress(address))) {
      note?.('address_rejected');
      throw new CallbackError('challenge_failed');
    }
    return addresses;
  };
  try {
    if (hostFamily && !isPublicWebhookAddress(host)) {
      note?.('address_rejected');
      throw new CallbackError('challenge_failed');
    }
    checkAuthorization();
    const excluded = new Set();
    const chooseRoute = addresses =>
      resolveWithDeadline(egress.choose(target, addresses, stop, isPublicWebhookAddress, requiredRoute, excluded), stop);
    do {
      phase = 'dns';
      selectedFamily = undefined;
      if (egress) route = await chooseRoute(literal);
      const traceRoute = () => {
        if (route) trace?.('egress_selected', undefined, {
          egress_source: route.source, egress_policy: route.policyReason, egress_selection: route.selection,
          egress_fallback: route.proxyFallback,
        });
      };
      traceRoute();
      checkAuthorization();
      let addresses = await resolveTarget();
      if (!hostFamily && route?.addressBypass) {
        const previous = route.ref;
        route = await chooseRoute(addresses);
        if (route.ref !== previous) {
          traceRoute();
          checkAuthorization();
          addresses = await resolveTarget();
          if ((await chooseRoute(addresses)).ref !== route.ref)
            throw new CallbackError('challenge_failed');
        }
      }
      [{ address: selectedAddress, family: selectedFamily }] = addresses;
      checkAuthorization();
      phase = route?.proxy ? 'proxy_connect' : 'tcp';
      if (!route) break;
      try {
        const connectSignal = route.canFallback ? AbortSignal.any([stop, AbortSignal.timeout(2800)]) : stop;
        socket = await open(route, target, selectedAddress, connectSignal, trace && (stage => {
          phase = stage === 'tcp' ? 'target_tls' : 'headers';
          trace(stage === 'tcp' ? (route.proxy ? 'callback_proxy_connect' : 'callback_tcp_connected') : 'callback_tls_connected');
        }));
      } catch (error) {
        if (!route.canFallback || stop.aborted || !canRetryEgressConnection(error)) throw error;
        trace?.('egress_preconnect_failed', undefined, {
          egress_source: route.source, egress_policy: route.policyReason, egress_selection: route.selection,
        });
        egress.failed(route, error);
        excluded.add(route.ref);
        route = undefined;
      }
    } while (!socket);
    if (socket) agent = egressAgent(socket);
    checkAuthorization();
    return await new Promise((resolve, reject) => {
      const req = connect(target, { method: 'POST', headers: { ...headers, connection: 'close' },
        agent: agent || false, family: selectedFamily, signal: stop, maxHeaderSize: 8192,
        rejectUnauthorized: true,
        lookup: (_host, options, done) => options.all
          ? done(null, [{ address: selectedAddress, family: selectedFamily }]) : done(null, selectedAddress, selectedFamily),
      }, response => {
        const status = response.statusCode;
        receivedHeaders = true;
        egress?.reached(route);
        phase = 'body';
        trace?.('callback_http', status);
        if (!verify || status < 200 || status >= 300) {
          resolve({ status, routeRef: route?.ref });
          response.destroy();
          return;
        }
        let size = 0;
        const chunks = [];
        response.on('data', chunk => {
          size += chunk.length;
          if (size <= 4096) chunks.push(chunk);
          else {
            note?.('response_too_large');
            response.destroy(new CallbackError('challenge_failed'));
          }
        });
        response.on('error', reject);
        response.on('aborted', () => {
          trace?.('response_aborted');
          reject(new CallbackError('connection_refused', false, !!route));
        });
        response.on('end', () => {
          phase = 'complete';
          trace?.('callback_response_end', status);
          resolve({ status, body: Buffer.concat(chunks),
            confirmRoute: route && (id => egress.confirmed(route, id)) });
        });
      });
      if (trace && !route) req.once('socket', socket => {
        socket.once('connect', () => {
          phase = 'tls';
          trace('callback_tcp_connected');
        });
        socket.once('secureConnect', () => {
          phase = 'headers';
          trace('callback_tls_connected');
        });
      });
      req.on('error', reject);
      // Once end() is invoked the peer may have accepted the POST, even if the reply is lost.
      submitted = true;
      trace?.('post_started');
      req.end(body);
    });
  } catch (error) {
    const unknown = !!route && submitted && !receivedHeaders;
    if (error.egressCode === 'proxy_dns_address_rejected') {
      note?.('address_rejected');
      throw new CallbackError('challenge_failed');
    }
    if (route && !receivedHeaders && !(error instanceof CallbackError) && !signal?.aborted)
      egress.failed(route, unknown ? undefined : error);
    if (error instanceof CallbackError) throw error;
    if (deadline.aborted || error.code === 'ETIMEDOUT') {
      trace?.('callback_timeout');
      throw new CallbackError('timeout', !unknown, unknown);
    }
    if (signal?.aborted) {
      trace?.('callback_aborted');
      throw new CallbackError('challenge_failed');
    }
    if (phase === 'dns' && (route?.proxy || error.egressCode === 'proxy_dns_probe_failed'))
      trace?.('proxy_dns_failed', undefined, { dns_source: 'proxy_doh' });
    if (/CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(error.code || '')) {
      trace?.('callback_tls_error');
      throw new CallbackError('tls_error');
    }
    trace?.('callback_connection_error');
    throw new CallbackError('connection_refused', !unknown, unknown);
  } finally {
    if (onDeadline) deadline.removeEventListener('abort', onDeadline);
    agent?.destroy();
    socket?.destroy();
  }
}

function signedRequest(subscription, id, payload, secrets) {
  const body = Buffer.from(JSON.stringify(payload));
  if (body.length > 256 * 1024) throw new CallbackError('http_4xx');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signatures = secrets.map(secret => 'v1,' + createHmac('sha256', webhookSecret(secret))
    .update(id + '.' + timestamp + '.').update(body).digest('base64'));
  return { url: subscription.url, body, headers: {
    'content-type': 'application/json', 'content-length': body.length,
    'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': signatures.join(' '),
    'X-MCP-Subscription-Id': subscription.id,
  } };
}

export function createWebhookDelivery(post = postWebhook) {
  return {
    async verify(subscription, authorized, note) {
      const challenge = randomUUID();
      const proof = signedRequest(subscription, 'msg_verification_' + randomUUID(),
        { type: 'verification', challenge }, [subscription.secret]);
      const response = await post({ ...proof, verify: true, authorized, note });
      if (response.status >= 500) throw new CallbackError('http_5xx');
      if (response.status >= 400) throw new CallbackError('http_4xx');
      if (!(response.status >= 200 && response.status < 300)) throw new CallbackError('challenge_failed');
      let reply;
      try { reply = JSON.parse(response.body).challenge; } catch { /* Invalid verification body. */ }
      const expected = Buffer.from(challenge);
      if (typeof reply !== 'string' || Buffer.byteLength(reply) !== expected.length
          || !timingSafeEqual(Buffer.from(reply), expected)) {
        note?.('challenge_mismatch');
        throw new CallbackError('challenge_failed');
      }
      response.confirmRoute?.(subscription.id);
      note?.('challenge_matched');
    },
    send(subscription, event, signal, authorized, requiredRoute) {
      const secrets = [subscription.secret];
      if (subscription.oldSecret && subscription.rotateUntil > Date.now()) secrets.push(subscription.oldSecret);
      return post({ ...signedRequest(subscription, event.eventId, event, secrets), signal, authorized, requiredRoute });
    },
  };
}
