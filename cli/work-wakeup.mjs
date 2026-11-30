import net from 'node:net';
import { DATA_DIR } from '../lib/auth.mjs';
import { workWakeupSocket } from '../server/integrations/ra-mcp/work-wakeup.mjs';

const [pid, action, ...args] = process.argv.slice(2);
const request = action === 'wake' && args.length === 3
  ? { action, subscription_id: args[0], project_path: args[1], request_id: args[2] }
  : action === 'status' && args.length === 1 ? { action, request_id: args[0] } : null;
if (!/^[1-9]\d{0,9}$/.test(pid || '') || !request) {
  console.error('用法 node cli/work-wakeup.mjs <relay-pid> wake <subscription-id> <project-path> <request-id>');
  console.error('或 node cli/work-wakeup.mjs <relay-pid> status <request-id>');
  process.exitCode = 2;
} else {
  let output = '';
  const socket = net.createConnection(workWakeupSocket(DATA_DIR, pid), () => socket.write(JSON.stringify(request) + '\n'));
  socket.setEncoding('utf8');
  socket.setTimeout(5000, () => socket.destroy());
  socket.on('data', chunk => { output += chunk; });
  socket.on('error', () => {});
  socket.on('close', () => {
    let result;
    try { result = JSON.parse(output); } catch { result = { error: 'work_wakeup_local_endpoint_unavailable' }; }
    console.log(JSON.stringify(result, null, 2));
    if (result.error) process.exitCode = 1;
  });
}
