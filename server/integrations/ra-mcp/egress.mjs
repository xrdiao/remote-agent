import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import fs from 'node:fs';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DATA_DIR, readConfig } from '../../../lib/auth.mjs';
import { EgressError, egressAgent, openEgressSocket, parseEgressProxy } from './egress-connect.mjs';
import { resolveProxyDns } from './proxy-dns.mjs';

const exec = promisify(execFile);
const REFERENCE = new URL('https://www.cloudflare.com/');
const DIRECT = { source: 'direct' };
const STORED = path.join(DATA_DIR, 'ra-mcp-webhook-egress.json');
const REFRESH = path.join(DATA_DIR, 'ra-mcp-webhook-egress-refresh');
const CONFIG = path.join(DATA_DIR, 'config.json');
const MAX_FAILURES = 2;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const readText = filename => {
  try { return fs.readFileSync(filename, 'utf8'); } catch { return ''; }
};
const modified = filename => {
  const file = fs.lstatSync(filename, { throwIfNoEntry: false });
  return file?.isFile() ? [file.ino, file.mtimeMs] : null;
};
function networkStamp() {
  const devices = Object.entries(networkInterfaces()).map(([name, rows]) =>
    [name, rows?.map(row => [row.address, row.family, row.netmask])]);
  if (process.platform !== 'linux') return hash(devices);
  const v4 = readText('/proc/net/route').trim().split('\n').slice(1).map(line => {
    const [iface, destination, gateway, flags, , , metric, mask] = line.trim().split(/\s+/);
    return [iface, destination, gateway, flags, metric, mask];
  });
  const v6 = readText('/proc/net/ipv6_route').trim().split('\n').map(line => {
    const fields = line.trim().split(/\s+/);
    return [...fields.slice(0, 6), ...fields.slice(8)];
  });
  return hash([devices, v4, v6]);
}

function waitWithSignal(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function getSetting(section, key) {
  try {
    const { stdout } = await exec('/usr/bin/gsettings', ['get', 'org.gnome.system.proxy' + section, key],
      { timeout: 700, maxBuffer: 4096 });
    return stdout.trim().replace(/^'([^'\\]*)'$/, '$1');
  } catch { return ''; }
}

export async function readDesktopProxy() {
  if (process.platform !== 'linux') return null;
  const mode = await getSetting('', 'mode');
  if (mode !== 'manual') return mode === 'auto' ? { unsupported: true } : null;
  const [httpsHost, httpsPort, httpHost, httpPort, auth, ignore, socksHost, socksPort] = await Promise.all([
    getSetting('.https', 'host'), getSetting('.https', 'port'), getSetting('.http', 'host'), getSetting('.http', 'port'),
    getSetting('.http', 'use-authentication'), getSetting('', 'ignore-hosts'),
    getSetting('.socks', 'host'), getSetting('.socks', 'port'),
  ]);
  const ownHttps = httpsHost && /^[0-9]+$/.test(httpsPort) && Number(httpsPort) > 0;
  const [host, port] = ownHttps ? [httpsHost, httpsPort] : [httpHost, httpPort];
  if (!host || !/^[0-9]+$/.test(port) || Number(port) === 0)
    return socksHost && Number(socksPort) > 0 ? { unsupported: true } : null;
  const loopback = host === 'localhost' || host === '::1' || isIP(host) === 4 && host.startsWith('127.');
  if ((!ownHttps && auth === 'true') || !loopback)
    return { unsupported: true };
  return { value: 'http://' + (host === '::1' ? '[::1]' : host) + ':' + port,
    ignore: [...ignore.matchAll(/'([^'\\]*)'/g)].map(match => match[1]).join(',') };
}

function bypass(value, target, addresses) {
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const port = Number(target.port || 443);
  return (value || '').split(/[,\s]+/).some(raw => {
    if (raw === '*') return true;
    const cidr = /^(.+)\/(\d+)$/.exec(raw);
    if (cidr && isIP(cidr[1])) {
      const family = isIP(cidr[1]) === 6 ? 'ipv6' : 'ipv4', range = new BlockList();
      try { range.addSubnet(cidr[1], Number(cidr[2]), family); } catch { return false; }
      return addresses.some(({ address }) => range.check(address, family));
    }
    if (isIP(raw)) return host === raw.toLowerCase();
    const entry = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(raw.toLowerCase());
    if (!entry || entry[2] && Number(entry[2]) !== port) return false;
    const name = entry[1].replace(/^\[|\]$/g, '').replace(/^\*\./, '.');
    return name.startsWith('.') ? host === name.slice(1) || host.endsWith(name) : host === name;
  });
}

function parseCandidate(source, value) {
  try { return { source, proxy: parseEgressProxy(value) }; }
  catch (error) { return { source, failure: error.egressCode }; }
}

function hostPolicy() {
  let desktop, sampledAt = 0;
  return async (target, addresses, signal) => {
    const mcp = readConfig().mcp;
    const mode = process.env.RA_MCP_WEBHOOK_EGRESS ?? mcp?.webhookEgress ?? 'auto';
    const refresh = modified(REFRESH);
    const config = modified(CONFIG);
    const stamp = [networkStamp(), refresh, config];
    const direct = policyReason => ({ stamp, explicit: true, policyReason, candidates: [DIRECT] });
    if (mode === 'direct') return direct('explicit_direct');
    if (mode !== 'auto') return { stamp, explicit: true, policyReason: 'explicit_route',
      candidates: ['hub', 'cloud'].includes(mode) ? [{ source: 'explicit', failure: 'provider_unsupported' }]
        : [parseCandidate('explicit', mode)] };
    const webhookIgnore = process.env.RA_MCP_WEBHOOK_NO_PROXY ?? mcp?.webhookNoProxy ?? '';
    if (typeof webhookIgnore !== 'string') throw new EgressError('webhook_bypass_invalid');
    if (bypass(webhookIgnore, target, addresses)) return direct('webhook_bypass');
    const proxy = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.all_proxy || process.env.ALL_PROXY;
    const ignore = process.env.no_proxy ?? process.env.NO_PROXY;
    // Inherited isolation shape has no environment proxy to bypass. Preserve
    // target-specific exclusions and explicit Webhook-wide direct policy.
    const inheritedWildcard = !proxy && process.env.no_proxy?.trim() === '*'
      && process.env.NO_PROXY?.trim() === '*';
    if (!inheritedWildcard && bypass(ignore, target, addresses)) return direct('environment_bypass');
    const key = JSON.stringify(stamp);
    if (!desktop || desktop.stamp !== key || Date.now() - sampledAt >= 5000) {
      sampledAt = Date.now();
      desktop = { stamp: key, result: readDesktopProxy() };
    }
    const configured = await desktop.result;
    signal.throwIfAborted();
    const candidates = [];
    if (proxy) candidates.push(parseCandidate('environment', proxy));
    if (configured?.unsupported) candidates.push({ source: 'desktop', failure: 'proxy_unsupported' });
    if (configured?.value && !bypass(configured.ignore, target, addresses)) {
      const desktopRoute = parseCandidate('desktop', configured.value);
      if (!candidates.some(route => route.proxy && JSON.stringify(route.proxy) === JSON.stringify(desktopRoute.proxy)))
        candidates.push(desktopRoute);
    }
    candidates.push(DIRECT);
    const addressBypass = [webhookIgnore, ignore, configured?.ignore].some(value => value?.includes('/'));
    return { stamp, explicit: false, addressBypass,
      policyReason: inheritedWildcard ? 'desktop_after_wildcard' : 'automatic', candidates };
  };
}

export async function probeWebhookEgress(route, signal, allowedAddress,
  { reference = REFERENCE, resolve = lookup, resolveProxy = resolveProxyDns, open = openEgressSocket } = {}) {
  if (route.proxy) {
    try { await resolveProxy(route, reference.hostname, signal, allowedAddress); }
    catch (error) {
      signal.throwIfAborted();
      if (!error.egressCode?.startsWith('proxy_dns_')) throw error;
      throw new EgressError('proxy_dns_probe_failed');
    }
    return;
  }
  const addresses = await waitWithSignal(resolve(reference.hostname, { all: true, verbatim: true }), signal);
  signal.throwIfAborted();
  if (!addresses.length || addresses.some(row => row.family !== isIP(row.address) || !allowedAddress(row.address)))
    throw new EgressError('reference_address_rejected');
  const socket = await open(route, reference, addresses[0].address, signal);
  const agent = egressAgent(socket);
  try {
    await new Promise((resolve, reject) => {
      const req = request(reference, { method: 'HEAD', agent, signal, maxHeaderSize: 8192, headers: { connection: 'close' } }, res => {
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        res.destroy();
        if (ok) resolve();
        else reject(new EgressError('reference_http_failed'));
      });
      req.once('error', reject);
      req.end();
    });
  } finally { agent.destroy(); socket.destroy(); }
}

function savedState(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192 || (stat.mode & 0o777) !== 0o600
        || typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;
    const row = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!/^[a-f0-9]{64}$/.test(row.generation) || !Number.isInteger(row.failures) || !Array.isArray(row.confirmed)) return null;
    return row;
  } catch { return null; }
}

export function createWebhookEgress({ policy = hostPolicy(), probe = probeWebhookEgress, file = STORED } = {}) {
  let selected = savedState(file);
  const pending = new Map();
  const persist = row => {
    selected = row;
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(row), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, file);
    } catch { /* State is an optimization; preserve the RPC result. */ }
    finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
  };
  const outcome = error => !error ? 'request_unknown' : error.egressCode
    || (error.name === 'TimeoutError' ? 'timeout' : /CERT|TLS|SSL/.test(error.code || '') ? 'target_tls_failed' : 'connection_failed');
  async function choose(target, addresses, signal, allowedAddress, requiredRoute, excluded = new Set()) {
    const { stamp, explicit, addressBypass, policyReason = 'automatic', candidates } = await policy(target, addresses, signal);
    const identity = ({ source, proxy, failure }) =>
      [source, proxy && [proxy.protocol, proxy.host, proxy.port, !!proxy.auth], failure];
    const generation = hash([stamp, explicit, policyReason, candidates.map(identity), 'route-dns-v1']);
    const ref = route => hash(identity(route));
    const remaining = candidates.filter(route => !excluded.has(ref(route)));
    const get = source => remaining.find(route => route.source === source && !route.failure);
    const routed = (route, row, selection) => {
      const skippedProxy = row?.rejected?.find(entry => entry.source !== 'direct');
      return { ...route, ref: ref(route), row, policyReason, selection, addressBypass,
        proxyFallback: route.source === 'direct' && !explicit && !requiredRoute && (excluded.size || skippedProxy)
          ? (skippedProxy?.reason === 'proxy_dns_probe_failed' ? 'proxy_dns_probe_failed' : 'proxy_unavailable') : undefined,
        canFallback: !explicit && !requiredRoute && remaining.some(other => other !== route && !other.failure
          && !row?.rejected?.some(entry => entry.source === other.source)) };
    };
    if (requiredRoute) {
      const route = candidates.find(item => !item.failure && hash(identity(item)) === requiredRoute);
      if (!route) throw new EgressError('original_route_unavailable');
      return routed(route, selected?.generation === generation && selected.source === route.source ? selected : undefined, 'pinned');
    }
    const saved = selected?.generation === generation && selected.failures < MAX_FAILURES && get(selected.source);
    if (saved) return routed(saved, selected, 'cached');
    const pendingKey = generation + [...excluded].sort().join('.');
    let running = pending.get(pendingKey);
    if (!running) {
      running = (async () => {
        const rejected = [];
        for (const route of remaining) {
          signal.throwIfAborted();
          try {
            if (route.failure) throw new EgressError(route.failure);
            const budget = AbortSignal.any([signal, AbortSignal.timeout(2200)]);
            await probe(route, budget, allowedAddress);
            signal.throwIfAborted();
            const row = { generation, source: route.source, policyReason, checkedAt: Date.now(), failures: 0, rejected, confirmed: [] };
            persist(row);
            return routed(route, row, 'reference');
          } catch (error) {
            signal.throwIfAborted();
            rejected.push({ source: route.source, reason: outcome(error) });
          }
        }
        persist({ generation, source: null, policyReason, checkedAt: Date.now(), failures: MAX_FAILURES, rejected, confirmed: [] });
        throw new EgressError(rejected.find(entry => entry.reason === 'proxy_dns_probe_failed')?.reason
          || rejected.at(-1)?.reason || 'no_egress');
      })().finally(() => pending.delete(pendingKey));
      pending.set(pendingKey, running);
    }
    return waitWithSignal(running, signal);
  }
  return {
    choose,
    failed(route, error) {
      if (selected !== route?.row) return;
      selected.failures++;
      selected.lastFailure = outcome(error);
      persist(selected);
    },
    reached(route) {
      if (selected !== route?.row || !selected.failures) return;
      selected.failures = 0;
      delete selected.lastFailure;
      persist(selected);
    },
    confirmed(route, id) {
      if (selected !== route?.row || !/^sub_[a-f0-9]{64}$/.test(id) || selected.confirmed.includes(id)) return;
      selected.confirmed = [...selected.confirmed.slice(-31), id];
      persist(selected);
    },
  };
}

export const webhookEgress = createWebhookEgress();
