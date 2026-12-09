// Devin starts this fixed stdio entry for its private per-binding Fusion MCP channel.
import http from 'node:http';
import { createInterface } from 'node:readline';

const endpoint = new URL(process.env.RA_DEVIN_FUSION_ENDPOINT);
if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port
    || !/^\/[a-f0-9]{48}$/.test(endpoint.pathname)) throw Error('Invalid local Fusion endpoint');

const pending = new Map();
async function request(line) {
  const frame = JSON.parse(line), abort = new AbortController();
  if (frame.id !== undefined) pending.set(frame.id, abort);
  try {
    const response = await new Promise((resolve, reject) => {
      const req = http.request(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
        signal: abort.signal, agent: false }, async res => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          if (res.statusCode < 200 || res.statusCode >= 300) throw Error('Fusion MCP endpoint unavailable');
          resolve(Buffer.concat(chunks).toString('utf8'));
        } catch (error) { reject(error); }
      });
      req.once('error', reject);
      req.end(line);
    });
    if (frame.id === undefined) return;
    process.stdout.write(JSON.stringify(JSON.parse(response)) + '\n');
  } catch {
    if (!abort.signal.aborted && frame.id !== undefined) process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'Local Fusion MCP endpoint unavailable' },
    }) + '\n');
  } finally {
    if (pending.get(frame.id) === abort) pending.delete(frame.id);
  }
}
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => { void request(line).catch(() => lines.close()); });
lines.on('close', () => { for (const abort of pending.values()) abort.abort(); });
