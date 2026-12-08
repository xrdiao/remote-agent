import { localFilePath } from '../../../lib/platform.mjs';
const OPENCODE_URL = (process.env.OPENCODE_URL || 'http://127.0.0.1:4096').replace(/\/$/, '');
import crypto from 'node:crypto';
import { openCodeApiCompatibility } from './compatibility.mjs';

let lastMessageTime = 0, messageSequence = 0;
export function createMessageID() {
  const now = Date.now();
  messageSequence = now === lastMessageTime ? messageSequence + 1 : 1;
  lastMessageTime = now;
  // OpenCode 1.15.5 orders messages by its 48-bit timestamp/counter prefix.
  const prefix = BigInt.asUintN(48, BigInt(now) * 0x1000n + BigInt(messageSequence));
  return 'msg_' + prefix.toString(16).padStart(12, '0') + crypto.randomBytes(7).toString('hex');
}

export function openCodeSessionMissing(error) {
  if (error?.status !== 404) return false;
  try { return JSON.parse(error.nativeBody)?.name === 'NotFoundError'; }
  catch { return false; }
}

export class OpenCodeClient {
  constructor(url = OPENCODE_URL) {
    this.url = url;
    this.resetCompatibility();
  }

  resetCompatibility() { this.compatibilityProbe = openCodeApiCompatibility(); }

  async health(signal) {
    const status = await this.request('/global/health', { signal });
    if (status?.healthy !== true) throw new Error('OpenCode 原生接口未就绪或协议不匹配');
    return status;
  }

  async request(route, { directory, query = {}, method = 'GET', body, signal, response = false, lenientJson = false } = {}) {
    const url = new URL(this.url + route);
    if (directory != null) directory = localFilePath(directory);
    for (const [key, value] of Object.entries({ directory, ...query }))
      if (value != null) url.searchParams.set(key, value);
    const probe = this.compatibilityProbe;
    const result = await fetch(url, { method, signal,
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    if (!result.ok) {
      probe.observe(method, route, undefined, result.status);
      const nativeBody = await result.text();
      throw Object.assign(new Error(`OpenCode ${result.status}: ${nativeBody}`), { status: result.status, nativeBody });
    }
    if (response) {
      probe.observe(method, route, result, undefined, true);
      return result;
    }
    if (result.status === 204) {
      probe.observe(method, route, null);
      return null;
    }
    let data;
    try {
      if (lenientJson) {
        const content = await result.text();
        data = content ? JSON.parse(content) : null;
      } else data = await result.json();
    } catch (error) {
      probe.observe(method, route, undefined);
      if (lenientJson && error instanceof SyntaxError) return null;
      throw error;
    }
    probe.observe(method, route, data);
    return data;
  }

  async sessions(signal) {
    const rows = [];
    const probe = this.compatibilityProbe;
    let cursor;
    do {
      const result = await this.request('/experimental/session', { query: { limit: 100, cursor }, signal, response: true });
      const page = await result.json();
      probe.observe('GET', '/experimental/session', page);
      rows.push(...page);
      cursor = result.headers.get('x-next-cursor');
    } while (cursor);
    return rows;
  }

  async messages(id, directory, before, signal) {
    const probe = this.compatibilityProbe;
    const route = `/session/${id}/message`;
    const result = await this.request(route, { directory, query: { limit: 80, before }, signal, response: true });
    const rows = await result.json();
    probe.observe('GET', route, rows);
    return { rows, before: result.headers.get('x-next-cursor') };
  }
}

export async function* readEvents(response) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let separator;
    while ((separator = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, separator.index);
      buffer = buffer.slice(separator.index + separator[0].length);
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (data) yield JSON.parse(data);
    }
  }
}
