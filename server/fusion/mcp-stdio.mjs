import { request } from 'node:http';
import { createInterface } from 'node:readline';

// HTTP over the private Unix socket shares the Relay's MCP implementation and
// remains reachable when the native process has its own loopback interface.
const socketPath = process.env.RA_FUSION_MCP_SOCKET;
const token = process.env.RA_FUSION_MCP_TOKEN;
if (!socketPath || !/^[a-f0-9]{48}$/.test(token || '')) process.exit(1);

const pending = new Map();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => {
  let frame;
  try { frame = JSON.parse(line); } catch { lines.close(); return; }
  const { id } = frame;
  const send = result => { if (id !== undefined) process.stdout.write(result + '\n'); };
  const failed = () => send(JSON.stringify({ jsonrpc: '2.0', id,
    error: { code: -32603, message: 'Local Fusion MCP channel unavailable' } }));
  const call = request({ socketPath, path: '/' + token, method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(line) } }, async response => {
    try {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      if (response.statusCode === 200) send(Buffer.concat(chunks).toString('utf8'));
      else if (response.statusCode !== 202) failed();
    } catch { failed(); }
  });
  if (id !== undefined) pending.set(id, call);
  call.once('close', () => { if (pending.get(id) === call) pending.delete(id); });
  call.once('error', failed);
  call.end(line);
});
lines.on('close', () => { for (const call of pending.values()) call.destroy(); process.stdin.pause(); });
