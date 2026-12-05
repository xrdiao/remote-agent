import http from 'node:http';
import { once } from 'node:events';
import WebSocket from 'ws';
import { issueLocalHubProof } from '../../lib/device-proof.mjs';
import { MOBILE_BLOCK, MOBILE_CHANNELS, MOBILE_SOCKET_SIZE, mobilePath, mobileSocketData,
  mobileRequestHeaders, mobileResponseHeaders } from './mobile-protocol.mjs';
import { validOperationId } from './protocol.mjs';

export function createMobileRelay({ localUrl, authorize, delegate, emit }) {
  const streams = new Map();
  const close = id => {
    const stream = streams.get(id);
    if (!stream) return;
    streams.delete(id);
    stream.abort.abort();
    stream.upstream?.destroy();
    stream.reply?.destroy();
    stream.socket?.terminate();
  };
  const send = (id, data) => {
    const stream = streams.get(id);
    if (stream && authorize(stream.admin)) emit({ channel: id, ...data });
    else close(id);
  };
  const openHttp = (id, stream, base, token, frame) => {
    const { method, path, digest } = frame;
    const proof = issueLocalHubProof(token, method + ' ' + path, digest);
    const headers = { ...mobileRequestHeaders(frame.headers), authorization: 'Bearer ' + token,
      'x-ra-proof': Buffer.from(JSON.stringify(proof)).toString('base64url') };
    const upstream = stream.upstream = http.request(base + path, { method, headers, signal: stream.abort.signal });
    stream.response = new Promise((resolve, reject) => {
      upstream.once('response', resolve);
      upstream.once('error', reject);
    });
    stream.response.catch(() => {});
    return {};
  };
  async function openSocket(id, stream, base, token, frame) {
    const { resume, selectiveOperations } = frame;
    const proof = issueLocalHubProof(token, 'WS /ws\n' + JSON.stringify([resume, selectiveOperations]));
    const socket = stream.socket = new WebSocket(base.replace(/^http:/, 'ws:') + '/ws', {
      maxPayload: MOBILE_SOCKET_SIZE, handshakeTimeout: 5000, followRedirects: false,
    });
    socket.on('error', () => {});
    socket.on('message', (raw, binary) => {
      if (binary || raw.length > MOBILE_SOCKET_SIZE) return close(id);
      send(id, { event: 'message', data: raw.toString() });
    });
    socket.once('close', code => {
      send(id, { event: 'close', code });
      close(id);
    });
    await once(socket, 'open', { signal: stream.abort.signal });
    socket.send(JSON.stringify({ t: 'auth', token, proof, resume, selectiveOperations }));
    return {};
  }
  async function invoke(frame) {
    const { channel, op, admin } = frame;
    if (!validOperationId(channel)) throw Error('invalid_mobile_channel');
    if (op === 'close') { close(channel); return {}; }
    if (!authorize(admin)) throw Error('hub_target_control_disabled');
    if (op === 'http_open' || op === 'socket_open') {
      if (streams.has(channel) || streams.size >= MOBILE_CHANNELS) throw Error('hub_proxy_busy');
      if (op === 'http_open' && (!mobilePath(frame.method, frame.path)
          || (frame.method === 'POST' ? !/^[A-Za-z0-9_-]{43}$/.test(frame.digest) : frame.digest !== undefined)))
        throw Error('hub_proxy_path_forbidden');
      if (op === 'socket_open' && (!(frame.resume === null || validOperationId(frame.resume))
          || typeof frame.selectiveOperations !== 'boolean')) throw Error('invalid_mobile_channel');
      const base = localUrl();
      if (!base) throw Error('hub_target_offline');
      const token = delegate(admin);
      const stream = { admin, abort: new AbortController() };
      streams.set(channel, stream);
      try {
        return op === 'http_open' ? openHttp(channel, stream, base, token, frame)
          : await openSocket(channel, stream, base, token, frame);
      } catch (error) { close(channel); throw error; }
    }
    const stream = streams.get(channel);
    if (!stream || stream.admin.id !== admin.id || stream.admin.public !== admin.public) throw Error('invalid_mobile_channel');
    if (op === 'socket_send' && stream.socket?.readyState === WebSocket.OPEN && mobileSocketData(frame.data)) {
      await new Promise((resolve, reject) => stream.socket.send(frame.data, error => error ? reject(error) : resolve()));
      return {};
    }
    if (op === 'http_write' && stream.upstream && !stream.upstream.writableEnded
        && typeof frame.data === 'string' && frame.data.length <= Math.ceil(MOBILE_BLOCK / 3) * 4) {
      const bytes = Buffer.from(frame.data, 'base64');
      if (bytes.length > MOBILE_BLOCK || bytes.toString('base64') !== frame.data) throw Error('invalid_mobile_chunk');
      await new Promise((resolve, reject) => stream.upstream.write(bytes, error => error ? reject(error) : resolve()));
      return {};
    }
    if (op === 'http_end' && stream.upstream && !stream.upstream.writableEnded) {
      stream.upstream.end();
      stream.reply = await stream.response;
      stream.iterator = stream.reply[Symbol.asyncIterator]();
      return { status: stream.reply.statusCode, headers: mobileResponseHeaders(stream.reply.headers) };
    }
    if (op === 'http_read' && stream.iterator) {
      if (!stream.rest?.length) {
        const { done, value } = await stream.iterator.next();
        if (done) return { done };
        stream.rest = value;
      }
      const bytes = stream.rest.subarray(0, MOBILE_BLOCK);
      stream.rest = stream.rest.subarray(bytes.length);
      return { data: bytes.toString('base64') };
    }
    throw Error('invalid_mobile_channel');
  }
  return {
    invoke,
    close() { for (const id of streams.keys()) close(id); },
    closeAdmin(id) { for (const [channel, stream] of streams) if (stream.admin.id === id) close(channel); },
  };
}
