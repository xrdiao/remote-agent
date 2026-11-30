import { request as httpRequest } from 'node:http';
import { Agent, request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity, connect as tlsConnect } from 'node:tls';
import { once } from 'node:events';

export class EgressError extends Error {
  constructor(code) { super(code); this.egressCode = code; }
}

export function parseEgressProxy(value) {
  let url;
  try {
    url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.pathname !== '/'
        || url.search || url.hash) throw new Error();
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const user = decodeURIComponent(url.username), password = decodeURIComponent(url.password);
    return { protocol: url.protocol, host, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
      auth: user || password ? 'Basic ' + Buffer.from(user + ':' + password).toString('base64') : '' };
  } catch { throw new EgressError('proxy_unsupported'); }
}

function proxyConnect(proxy, address, port, signal) {
  const authority = (isIP(address) === 6 ? '[' + address + ']' : address) + ':' + port;
  return new Promise((resolve, reject) => {
    const transport = proxy.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = transport({ hostname: proxy.host, port: proxy.port, method: 'CONNECT', path: authority,
      agent: false, signal, maxHeaderSize: 8192, rejectUnauthorized: true,
      headers: { host: authority, ...(proxy.auth ? { 'proxy-authorization': proxy.auth } : {}) },
    });
    req.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200 || head.length || signal.aborted) {
        socket.destroy();
        reject(signal.aborted ? signal.reason : new EgressError(response.statusCode === 407 ? 'proxy_auth_failed' : 'proxy_connect_rejected'));
      } else {
        // Install a listener for the handoff from the HTTP parser to TLS.
        socket.on('error', ignoreSocketError);
        resolve(socket);
      }
    });
    req.once('error', error => reject(signal.aborted ? signal.reason : new EgressError(
      /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/.test(error.code || '') ? 'proxy_tls_failed' : 'proxy_connection_failed')));
    req.end();
  });
}

const ignoreSocketError = () => {};

export async function openEgressSocket(route, target, address, signal, connected) {
  const port = Number(target.port || 443), host = target.hostname.replace(/^\[|\]$/g, '');
  const socket = route.proxy ? await proxyConnect(route.proxy, address, port, signal) : undefined;
  let tls;
  try {
    signal.throwIfAborted();
    if (socket) connected?.('tcp');
    tls = tlsConnect({ ...(socket ? { socket } : { host: address, port }),
      servername: isIP(host) ? undefined : host, rejectUnauthorized: true,
      checkServerIdentity: (_name, cert) => checkServerIdentity(host, cert),
    });
    tls.on('error', ignoreSocketError);
    if (!socket && connected) tls.once('connect', () => connected('tcp'));
    await once(tls, 'secureConnect', { signal });
    signal.throwIfAborted();
    connected?.('tls');
    return tls;
  } catch (error) {
    tls?.destroy();
    socket?.destroy();
    throw error;
  }
}

export function egressAgent(socket) {
  const agent = new Agent({ keepAlive: false, maxSockets: 1 });
  agent.createConnection = () => socket;
  return agent;
}
