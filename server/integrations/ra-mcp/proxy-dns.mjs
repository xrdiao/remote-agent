import { request } from 'node:https';
import { isIP } from 'node:net';
import { EgressError, egressAgent, openEgressSocket } from './egress-connect.mjs';

const RESOLVER = new URL('https://cloudflare-dns.com/dns-query');
const RESOLVER_IP = '1.1.1.1';
const MAX_BYTES = 16 * 1024;
const MAX_CNAME_HOPS = 8;
const MAX_CACHE_TTL = 60_000;
const CACHE_LIMIT = 128;
const A = 1, CNAME = 5, AAAA = 28;

async function queryDoh(route, name, type, signal) {
  const url = new URL(RESOLVER);
  url.search = new URLSearchParams({ name, type });
  const socket = await openEgressSocket(route, url, RESOLVER_IP, signal);
  const agent = egressAgent(socket);
  try {
    return await new Promise((resolve, reject) => {
      const req = request(url, { method: 'GET', agent, signal, maxHeaderSize: 8192,
        headers: { accept: 'application/dns-json', connection: 'close' },
      }, response => {
        if (response.statusCode !== 200
            || response.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/dns-json') {
          response.destroy();
          reject(new EgressError('proxy_dns_http_failed'));
          return;
        }
        const chunks = [];
        let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size <= MAX_BYTES) chunks.push(chunk);
          else response.destroy(new EgressError('proxy_dns_invalid'));
        });
        response.once('error', reject);
        response.once('aborted', () => reject(new EgressError('proxy_dns_http_failed')));
        response.once('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks))); }
          catch { reject(new EgressError('proxy_dns_invalid')); }
        });
      });
      req.once('error', reject);
      req.end();
    });
  } finally {
    agent.destroy();
    socket.destroy();
  }
}

function dnsName(value) {
  const name = typeof value === 'string' ? value.replace(/\.$/, '').toLowerCase() : '';
  if (name.length > 253 || !name.includes('.') || isIP(name)
      || !name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
    throw new EgressError('proxy_dns_invalid');
  if (/(^|\.)(localhost|local|internal|home\.arpa)$/.test(name))
    throw new EgressError('proxy_dns_address_rejected');
  return name;
}

function checkAddress(address, family, allowedAddress) {
  if (typeof address !== 'string' || address.includes('%') || isIP(address) !== family || !allowedAddress(address))
    throw new EgressError('proxy_dns_address_rejected');
}

async function readFamily(query, route, name, type, signal, allowedAddress, now) {
  const visited = new Set([name]);
  let expires = now() + MAX_CACHE_TTL;
  const family = type === A ? 4 : 6;
  while (true) {
    signal.throwIfAborted();
    const start = now();
    const reply = await query(route, name, type, signal);
    signal.throwIfAborted();
    if (reply?.Status !== 0 || reply.TC !== false || reply.CD === true
        || !Array.isArray(reply.Question) || reply.Question.length !== 1
        || reply.Question[0]?.type !== type || dnsName(reply.Question[0]?.name) !== name)
      throw new EgressError('proxy_dns_invalid');
    const answers = new Map();
    for (const section of ['Answer', 'Authority', 'Additional']) {
      if (reply[section] === undefined) continue;
      if (!Array.isArray(reply[section])) throw new EgressError('proxy_dns_invalid');
      for (const record of reply[section]) {
        if (!Number.isInteger(record?.type) || !Number.isInteger(record.TTL) || record.TTL < 0
            || record.TTL > 0x7fffffff || typeof record.data !== 'string')
          throw new EgressError('proxy_dns_invalid');
        if (record.type === A || record.type === AAAA)
          checkAddress(record.data, record.type === A ? 4 : 6, allowedAddress);
        if (section !== 'Answer') {
          // A negative response may carry an SOA. Its TTL bounds caching the address set.
          if (section === 'Authority' && record.type === 6)
            expires = Math.min(expires, start + record.TTL * 1000);
          continue;
        }
        const owner = dnsName(record.name);
        const list = answers.get(owner) || [];
        list.push({ type: record.type, data: record.type === CNAME ? dnsName(record.data) : record.data });
        answers.set(owner, list);
        expires = Math.min(expires, start + record.TTL * 1000);
      }
    }
    while (answers.has(name)) {
      const records = answers.get(name);
      answers.delete(name);
      if (records.every(record => record.type === type)) {
        if (answers.size) throw new EgressError('proxy_dns_invalid');
        return { addresses: records.map(({ data }) => ({ address: data, family })), expires };
      }
      if (records.length !== 1 || records[0].type !== CNAME)
        throw new EgressError('proxy_dns_invalid');
      name = records[0].data;
      if (visited.has(name) || visited.size > MAX_CNAME_HOPS) throw new EgressError('proxy_dns_invalid');
      visited.add(name);
    }
    if (answers.size) throw new EgressError('proxy_dns_invalid');
    if (!reply.Answer?.length) return { addresses: [], expires };
    // A response containing only aliases requires a query for the final name.
  }
}

export function createProxyDns({ query = queryDoh, now = () => performance.now() } = {}) {
  const cache = new Map();
  return async (route, host, signal, allowedAddress) => {
    if (!route.proxy) throw new EgressError('proxy_dns_invalid');
    signal.throwIfAborted();
    const name = dnsName(host);
    const key = route.ref && route.row?.generation ? JSON.stringify([route.ref, route.row.generation, name]) : null;
    const saved = key && cache.get(key);
    if (saved && saved.expires > now()) {
      for (const { address, family } of saved.addresses) checkAddress(address, family, allowedAddress);
      return saved.addresses;
    }
    if (saved) cache.delete(key);
    const peer = new AbortController();
    const stop = AbortSignal.any([signal, peer.signal]);
    try {
      const [v4, v6] = await Promise.all([A, AAAA].map(type =>
        readFamily(query, route, name, type, stop, allowedAddress, now)));
      stop.throwIfAborted();
      const addresses = [...new Map([...v4.addresses, ...v6.addresses].map(row => [row.address, Object.freeze(row)])).values()];
      if (!addresses.length) throw new EgressError('proxy_dns_empty');
      const expires = Math.min(v4.expires, v6.expires);
      if (key && expires > now()) {
        if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
        cache.set(key, { addresses: Object.freeze(addresses), expires });
      }
      return addresses;
    } finally { peer.abort(); }
  };
}

export const resolveProxyDns = createProxyDns();
