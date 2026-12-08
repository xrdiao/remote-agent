import path from 'node:path';
import fs from 'node:fs/promises';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { openConfiguredExecutionCore } from '../../server/core/lifecycle.mjs';
import { computerId } from '../../lib/auth.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { AGENT_LIFECYCLES } from '../../server/agents/registry.mjs';
import { codexBackend } from '../../server/drivers/codex/app-server/index.mjs';
import { openCodeDriver } from '../../server/drivers/opencode/index.mjs';
import { claudeDriver } from '../../server/drivers/claude/index.mjs';

const [bin, device, app, project, model, effort, scenario = 'complete'] = process.argv.slice(2);
const root = process.env.RA_MCP_TEST_ROOT;
if (!root || root !== process.env.HOME || !path.isAbsolute(project) || project === root ||
    !project.startsWith(root + path.sep)) throw Error('isolated test workspace required');
const data = path.join(root, '.agent-remote');
const origin = scenario === 'mcp' && process.env.RA_MCP_PUBLIC_URL;
const bearer = scenario === 'mcp' && process.env.RA_MCP_ISOLATED_BEARER;
if (scenario === 'mcp' && (!bearer || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin || '')))
  throw Error('isolated MCP URL and access required');
const auth = origin && (await import('../../server/integrations/ra-mcp/authorization.mjs')).createMcpAuthorization(origin);
const runtime = await openConfiguredExecutionCore(data, {
  core_impl: 'rust', binary: bin,
  authorizeDispatch: authority => authority.device_id === device && (auth
    ? auth.canDispatch({ device: authority.device_id, client: authority.principal_id })
    : authority.principal_id === 'native-rust-isolation'),
});
let httpServer;
async function mcpSmoke() {
  const [{ createMcpHttpServer }, { createRustMcpTaskPort }] = await Promise.all([
    import('../../server/integrations/ra-mcp/http-server.mjs'), import('../../server/core/mcp.mjs'),
  ]);
  const mcp = createMcpHttpServer(origin, { auth, diagnostics: false,
    taskPort: createRustMcpTaskPort(runtime, computerId) });
  httpServer = http.createServer((req, res) => mcp.handle(req, res, new URL(req.url, origin)));
  httpServer.listen(Number(new URL(origin).port), '127.0.0.1');
  await once(httpServer, 'listening');
  let id = 0;
  async function call(name, action, params) {
    const res = await fetch(origin + '/mcp', {
      method: 'POST', headers: { authorization: 'Bearer ' + bearer,
        accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ id: ++id, jsonrpc: '2.0', method: 'tools/call',
        params: { name, arguments: { action, params } } }),
    });
    if (!res.ok) throw Error('MCP HTTP failure ' + res.status);
    const body = await res.json();
    const result = toolPayload(body.result || {});
    if (!result || body.result.isError) {
      const fields = ['error','state','operation_id','task_id','retry','waiting_reason'];
      const status = Object.fromEntries(fields.filter(key => result?.[key] !== undefined).map(key => [key, result[key]]));
      throw Error('MCP action failed ' + action + ': ' + JSON.stringify(status));
    }
    return result;
  }
  const request = { app, project_path: project, session_policy: 'new',
    prompt: 'Reply only RA_CORE_RUST_NATIVE_MCP. No tool use or file changes.', client_request_id: 'real-rust-mcp-' + app,
    ...(model && { model }), ...(effort && { effort }) };
  const start = performance.now();
  const first = await call('ra_control', 'submit_task', request);
  const ack_ms = performance.now() - start;
  if (first.state !== 'ACKNOWLEDGED') throw Error('native MCP ACK missing');
  const replay = await call('ra_control', 'submit_task', request);
  const receipt = await call('ra_read', 'operation_status', { action: 'submit_task', client_request_id: request.client_request_id });
  if (first.operation_id !== receipt.operation_id || first.task_id !== receipt.task_id || replay.operation_id !== first.operation_id)
    throw Error('MCP replay failed to recover the original operation');
  const until = Date.now() + 50000;
  let task;
  while (Date.now() < until) {
    task = await call('ra_read', 'get_task', { task_id: first.task_id, detail: true });
    if (['COMPLETED','FAILED','CANCELLED','UNKNOWN'].includes(task.state)) break;
    await delay(200);
  }
  if (task?.state !== 'COMPLETED' || !task.native_message_id) throw Error('MCP native terminal result missing');
  const output = await call('ra_read', 'read_task_output', { task_id: first.task_id });
  const list = await call('ra_read', 'list_tasks', { project_path: project, state: 'COMPLETED' });
  if (!String(output.output).includes('RA_CORE_RUST_NATIVE_MCP') || !list.tasks.some(row => row.task_id === first.task_id))
    throw Error('MCP output or list did not contain the original task');
  return { app, scenario, ack_ms, operation_id: first.operation_id, task_id: first.task_id,
    terminal: task.state, native_message_id: task.native_message_id, replay_same_operation: true };
}

try {
  if (scenario === 'mcp') {
    console.log(JSON.stringify(await mcpSmoke(), null, 2));
  } else {
    const call = (method, parameters) => runtime.request(method, { authority: {
      principal_id: 'native-rust-isolation', device_id: device, computer_id: computerId(), action: method,
      authorization_ref: 'paired-isolated-owner', workspace_scope: project,
    }, ...parameters });
    const prompt = {
      complete: 'Reply only RA_CORE_RUST_NATIVE. No tool use or file changes.',
      reuse: 'Reply only RA_CORE_RUST_REUSE_SEED. No tool use or file changes.',
      automatic: 'Reply only RA_CORE_RUST_REUSE_SEED. No tool use or file changes.',
      restart: 'Run the read-only command sleep 3 and then reply exactly RA_CORE_RUST_RESTART. Do not modify files.',
      approval: 'Request native approval to run ls -1 in the current directory, then report the listing. Do not modify files.',
      cancel: 'Start the read-only command sleep 45 and wait before replying. Do not modify files.',
    }[scenario];
    if (!prompt) throw Error('invalid smoke scenario');
    const request = { app, project_path: project, prompt, client_request_id: 'rust-native-' + app + '-' + scenario,
      session_policy: 'new', ...(model && { model }), ...(effort && { effort }),
      ...(scenario === 'approval' && { approval_mode: 'ask', exclusive_approval: true }) };
    const started = performance.now();
    const first = await call('submit_task', request);
    const ackMs = performance.now() - started;
    const replay = await call('submit_task', request);
    if (first.operation?.operation_id !== replay.operation?.operation_id ||
        first.task?.task_id !== replay.task?.task_id) throw Error('stable request replay changed identity');
    let restartMs;
    if (scenario === 'restart') {
      if (first.task.state !== 'ACTIVE' || !first.task.native_ref?.native_message_id) throw Error('native message must be acknowledged before restart');
      const boot = (await runtime.request('hello')).boot_generation;
      const childList = await fs.readFile('/proc/self/task/' + process.pid + '/children', 'utf8');
      const processes = childList.trim().split(/\s+/).filter(Boolean);
      const names = await Promise.all(processes.map(pid => fs.readFile('/proc/' + pid + '/comm', 'utf8').catch(() => '')));
      const rust = processes.filter((_, i) => names[i].trim() === path.basename(bin));
      if (rust.length !== 1) throw Error('expected exactly one supervised Rust process');
      const stopped = performance.now();
      process.kill(Number(rust[0]), 'SIGKILL');
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const hello = await runtime.request('hello').catch(() => null);
        if (hello?.boot_generation && hello.boot_generation !== boot) { restartMs = performance.now() - stopped; break; }
        await delay(40);
      }
      if (restartMs === undefined) throw Error('supervised Rust process did not recover');
      const recovered = await call('submit_task', request);
      if (recovered.operation.operation_id !== first.operation.operation_id ||
          recovered.task.native_ref?.native_message_id !== first.task.native_ref.native_message_id)
        throw Error('restart did not recover original native message');
    }
    const end = Date.now() + 55000;
    let task = replay.task;
    const controls = new Map();
    const waitingStates = ['ACTIVE', 'DISPATCHING', 'WAITING_INTERACTION'];
    while (Date.now() < end && waitingStates.includes(task.state)) {
      task = (await call('get_task', { task_id: task.task_id })).task;
      let action, control;
      if (scenario === 'approval' && task.state === 'WAITING_INTERACTION' && task.pending?.id) {
        action = 'approve_task';
        control = { native_request_id: task.pending.id, kind: task.pending.kind, decision: 'once' };
      } else if (scenario === 'cancel' && task.legacy?.state === 'RUNNING') {
        action = 'cancel_task';
        control = {};
      }
      const identity = control?.native_request_id || action;
      if (identity && !controls.has(identity)) {
        const args = { task_id: task.task_id, client_request_id: request.client_request_id + '-' + identity, ...control };
        const firstControl = await call(action, args);
        const repeated = await call(action, args);
        if (firstControl.operation.operation_id !== repeated.operation.operation_id) throw Error('control replay changed identity');
        controls.set(identity, { state: firstControl.operation.state, id: firstControl.operation.operation_id });
      }
      if (waitingStates.includes(task.state)) await delay(220);
    }
    let continuation;
    if (['reuse','automatic'].includes(scenario) && task.state === 'SUCCEEDED') {
      const route = scenario === 'reuse' ? { continue_task_id: task.task_id }
        : { app, project_path: project, ...(model && { model }), ...(effort && { effort }) };
      const control = { ...route, session_policy: 'reuse',
        prompt: 'Reply only RA_CORE_RUST_REUSED. Do not modify files.', client_request_id: request.client_request_id + '-second' };
      const submitted = await call('submit_task', control);
      const repeat = await call('submit_task', control);
      const until = Date.now() + 45000;
      let row = submitted.task;
      while (Date.now() < until && waitingStates.includes(row.state)) {
        row = (await call('get_task', { task_id: row.task_id })).task;
        if (waitingStates.includes(row.state)) await delay(220);
      }
      continuation = { state: row.state, task_id: row.task_id, native_ref: row.native_ref,
        replay_same_operation: submitted.operation.operation_id === repeat.operation.operation_id };
      if (row.state !== 'SUCCEEDED' || !row.native_ref?.native_message_id ||
          row.native_ref.thread_id !== task.native_ref?.thread_id ||
          row.native_ref.native_message_id === task.native_ref?.native_message_id ||
          !continuation.replay_same_operation) process.exitCode = 1;
    }
    console.log(JSON.stringify({ app, scenario, ack_ms: ackMs, operation_id: first.operation.operation_id,
      task_id: task.task_id, initial: first.task.state, terminal: task.state,
      native_ref: task.native_ref, replay_same_operation: true, controls: Object.fromEntries(controls), continuation, restart_ms: restartMs }, null, 2));
    if (task.state !== (scenario === 'cancel' ? 'CANCELLED' : 'SUCCEEDED') || !task.native_ref?.native_message_id ||
        ['approval', 'cancel'].includes(scenario) && controls.size === 0) process.exitCode = 1;
  }
} finally {
  if (httpServer) await new Promise(resolve => httpServer.close(resolve));
  await runtime.close();
  codexBackend.close();
  openCodeDriver.runtime.close();
  claudeDriver.runtime.close();
  for (const lifecycle of AGENT_LIFECYCLES) lifecycle.close?.();
}
