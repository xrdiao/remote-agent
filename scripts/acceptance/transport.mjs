import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export function unpack(packet) {
  const text = packet?.content?.find(item => item.type === 'text')?.text;
  const row = packet?.structuredContent || (text && JSON.parse(text));
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error('invalid_mcp_response');
  return packet.isError ? { ...row, mcp_error: true } : row;
}

export async function writeJson(file, value) {
  const temporary = file + '.tmp';
  await fs.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await fs.rename(temporary, file);
}

export async function openTransport(options) {
  if (options.bridge) {
    // The operator may broker requests through an already paired connector.
    // This directory carries no credentials and allows one outstanding request.
    const bridge = path.resolve(options.bridge);
    await fs.mkdir(bridge, { mode: 0o700 });
    let sequence = 0;
    return {
      async call(tool, action, params, timeout) {
        const id = String(++sequence).padStart(5, '0');
        await writeJson(path.join(bridge, id + '.request.json'), { id, target: options.target, tool, action, params });
        const response = path.join(bridge, id + '.response.json');
        const end = Date.now() + timeout;
        while (Date.now() < end) {
          try {
            const row = JSON.parse(await fs.readFile(response, 'utf8'));
            if (row.id !== id) throw Error('bridge_response_id_mismatch');
            if (row.error) throw Error('paired_connector_call_failed');
            return unpack(row.packet);
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
          await delay(125);
        }
        throw Error('bridge_response_timeout');
      },
      async close() {},
    };
  }

  const endpoint = new URL(options.target);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname);
  if ((endpoint.protocol !== 'https:' && !(local && endpoint.protocol === 'http:'))
      || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw Error('invalid_mcp_endpoint');
  if (endpoint.pathname === '/') endpoint.pathname = '/mcp';
  const token = options['token-file'] ? (await fs.readFile(options['token-file'], 'utf8')).trim()
    : process.env.RA_MCP_ACCESS_TOKEN;
  if (!token || /\s/.test(token)) throw Error('missing_or_invalid_mcp_token');
  const client = new Client({ name: 'ra-native-acceptance', version: '1' });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
  });
  try { await client.connect(transport, { timeout: options.timeoutMs }); }
  catch (error) { await client.close().catch(() => {}); throw error; }
  return {
    async call(tool, action, params, timeout) {
      return unpack(await client.callTool({ name: tool, arguments: { action, params } }, undefined, { timeout }));
    },
    close: () => client.close(),
  };
}
