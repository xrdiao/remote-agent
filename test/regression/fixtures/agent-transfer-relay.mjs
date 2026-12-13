import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';

const home = homedir();
assert.equal(home, process.env.RA_TRANSFER_FIXTURE_HOME);
assert(path.basename(home).startsWith('relay-'));
assert.equal(process.env.RA_MCP_TEST_ROOT, path.join(home, 'workspace'));

const { addDevice, computerId, listDevices, removeDevice, DATA_DIR } = await import('../../../lib/auth.mjs');
const { createPairedHubAdapter, localHubBindingPath } = await import('../../../server/hub/adapter.mjs');
const { hubKeyPair } = await import('../../../server/hub/protocol.mjs');
const { agentTransferStatus, cancelAgentTransfer, prepareAgentTransfer, startAgentTransfer }
  = await import('../../../server/http/transfer/agent.mjs');

const lite = process.env.RA_TEST_LINUX_LITE === '1'
  ? await import('../../../server/integrations/ra-mcp/linux-lite.mjs') : null;
const profile = lite?.createLinuxLiteDispatch(new AbortController().signal);

const device = listDevices()[0] ?? addDevice('isolated transfer test', {
  publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
}).device;
const bindingPath = localHubBindingPath(DATA_DIR);
let adapter, receiptMcp, receiptDevice, gate, packetGate, dropSubmitResponse, dropOperation, control = true;
const getReceiptTickets = () => receiptMcp?.auth.receiptTickets;
const keys = fs.existsSync(bindingPath) ? JSON.parse(fs.readFileSync(bindingPath, 'utf8')) : hubKeyPair();
const authorized = () => control;
const send = WebSocket.prototype.send;
WebSocket.prototype.send = function (data, ...args) {
  if (packetGate && (typeof data === 'string' || Buffer.isBuffer(data))) {
    const frame = typeof data === 'string' && JSON.parse(data);
    if ((Buffer.isBuffer(data) || frame.type === 'result' && frame.data?.bytes) && ++packetGate.count === packetGate.block) {
      packetGate.release = () => send.call(this, data, ...args);
      process.send({ event: 'packet-gated', block: packetGate.block });
      return;
    }
  }
  if (dropSubmitResponse && typeof data === 'string') {
    const frame = JSON.parse(data);
    if (frame.type === 'result' && frame.result?.content?.[0]?.text) {
      const row = JSON.parse(frame.result.content[0].text);
      if (row.operation === 'submit_task' && (row.state === 'ACKNOWLEDGED' || dropSubmitResponse === 'queued' && row.state === 'QUEUED')) {
        dropSubmitResponse = false;
        process.send({ event: 'dropped-submit', operation_id: row.operation_id, task_id: row.task_id ?? row.result?.task_id });
        return;
      }
    }
  }
  if (dropOperation && typeof data === 'string') {
    const frame = JSON.parse(data);
    if (frame.type === 'result' && frame.result?.content?.[0]?.text) {
      const row = JSON.parse(frame.result.content[0].text);
      if ((row.operation ?? (row.version && typeof row.output === 'string' ? 'read_task_output' : '')) === dropOperation.action) {
        process.send({ event: 'dropped-operation', operation: dropOperation.action, operation_id: row.operation_id, state: row.state, error: row.error });
        if (--dropOperation.remaining === 0) dropOperation = undefined;
        return;
      }
    }
  }
  return send.call(this, data, ...args);
};
const pairedHub = {
  async readAgentTransfer(device, source, read, options) {
    if (gate && gate.offset === read.offset && gate.phase === read.agent) {
      let release;
      const opened = new Promise(resolve => { release = resolve; });
      gate.release = release;
      const abort = () => release();
      options?.signal?.addEventListener('abort', abort, { once: true });
      process.send({ event: 'gated', phase: read.agent, offset: read.offset });
      try { await opened; }
      finally { options?.signal?.removeEventListener('abort', abort); }
      options?.signal?.throwIfAborted();
    }
    return adapter.readAgentTransfer(device, source, read, options);
  },
};

let core, taskPort, startingCore;
function ensureCore() {
  if (lite) return;
  return startingCore ??= (async () => {
    const { openRustExecutionCore } = await import('../../../server/core/lifecycle.mjs');
    const { currentPairedCommand } = await import('../../../server/command.mjs');
    const { createRustHubAuthority, createRustMcpTaskPort } = await import('../../../server/core/mcp.mjs');
    const hub = createRustHubAuthority({ verify: (authority, fresh) => adapter?.authorizeGrant(authority.hub_grant, { fresh }) ?? false });
    core = await openRustExecutionCore(DATA_DIR, { binary: process.env.RA_RUST_CORE_BIN, transport: 'stdio',
      computerId: computerId(), sessions: () => [], agents: {},
      authorizeDispatch: (authority, _action, fresh) => authority.authorization_ref === 'mcp-oauth'
        ? receiptMcp?.auth.canDispatch({ device: authority.device_id, client: authority.principal_id }) === true
        : authority.authorization_ref === 'paired-pwa' ? currentPairedCommand(authority) : hub.permits(authority, fresh) });
    taskPort = createRustMcpTaskPort(core, computerId, hub);
  })();
}

const fusionWorkers = new Map();
const handlers = {
  async commandListen(publicKey) {
    await ensureCore();
    const { commandHttp, createCommandDispatch } = await import('../../../server/command.mjs');
    const { attachWss } = await import('../../../server/ws.mjs');
    const command = createCommandDispatch({ options: () => ({ taskPort }) });
    const paired = addDevice('isolated signed command client', { publicKey });
    const auth = { issuer: 'https://oauth.fixture.invalid', token: () => null };
    const server = createServer((req, res) => commandHttp(req, res, { auth, dispatch: command }));
    const wss = attachWss(server, undefined, command);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    server.once('close', () => wss.close());
    return { origin: 'http://127.0.0.1:' + server.address().port, token: paired.token, device: paired.device.id };
  },
  revokeCommandDevice(id) { removeDevice(id); },
  async unknownPwaSend({ device, pwa_id }) {
    await ensureCore();
    const { rustPwaSendJournal } = await import('../../../server/core/pwa-operations.mjs');
    const journal = rustPwaSendJournal(core);
    const { id } = await journal.reserve({ device, pwa_id, hash: 'isolated original PWA intent', app: 'opencode' });
    await journal.finish({ id, device });
    return id;
  },
  async receiptListen() {
    await ensureCore();
    const { commandHttp, createCommandDispatch } = await import('../../../server/command.mjs');
    const command = createCommandDispatch({ options: () => ({ taskPort, receiptTickets: receiptMcp.auth.receiptTickets }) });
    const server = createServer((req, res) => req.url === '/api/command'
      ? commandHttp(req, res, { auth: receiptMcp.auth, dispatch: command })
      : receiptMcp.handle(req, res, new URL(req.url, origin)));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    receiptDevice = addDevice('isolated direct OAuth controller', {
      publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    }).device;
    const client = randomBytes(24).toString('base64url');
    const token = randomBytes(32).toString('base64url');
    const exp = Date.now() + 3600000;
    const row = { client, device: receiptDevice.id, scope: 'ra:read ra:control', aud: origin + '/mcp', version: 2, exp };
    fs.writeFileSync(path.join(DATA_DIR, 'ra-mcp-oauth.json'), JSON.stringify({
      clients: [{ id: client, exp }], codes: [], tokens: [
        { ...row, kind: 'access', hash: createHash('sha256').update(token).digest('hex') },
        { ...row, kind: 'refresh', hash: randomBytes(32).toString('hex') },
      ],
    }), { mode: 0o600 });
    const { createMcpHttpServer } = await import('../../../server/integrations/ra-mcp/http-server.mjs');
    receiptMcp = createMcpHttpServer(origin, { getPairedHub: () => pairedHub, taskPort,
      ...(lite && { definitions: lite.linuxLiteToolSurface, dispatch: profile.mcp }) });
    return { origin, token, client };
  },
  async startFusionWorker({ target, workspace, client, paths, previous, access = 'write', mode = 'scoped', onDemand = false,
    app = 'opencode', model = app === 'opencode' ? 'mock/model' : undefined }) {
    const { FusionRunner } = await import('../../../server/fusion/runner.mjs');
    const { applyFusionControl } = await import('../../../server/fusion/control.mjs');
    const { fusionState, fusionProject, newFusionRun } = await import('../../../server/fusion/state.mjs');
    const { hubWorkerCommands, resolveHubWorkerTargets } = await import('../../../server/fusion/hub-worker.mjs');
    const { resolveFusionPeerGrants } = await import('../../../server/fusion/hub-worker-tools.mjs');
    let worker = fusionWorkers.get(previous);
    if (!worker) {
      const project = fusionProject(process.env.RA_MCP_TEST_ROOT);
      const main = { id: randomUUID(), role: 'main', app: 'codex', windowId: 'backend', threadId: randomUUID(), project };
      const externalAuthority = { authorization_ref: 'mcp-oauth', principal_id: client, device_id: receiptDevice.id };
      const authorizeDispatch = authority => receiptMcp?.auth.canDispatch({ client: authority.principal_id,
        device: authority.device_id }) === true;
      const workerTargets = onDemand ? undefined : await resolveHubWorkerTargets({ worker: { target, workspace, app, model, mode } },
        hubWorkerCommands({ deviceId: receiptDevice.id, externalAuthority }, adapter, authorizeDispatch));
      fusionState.initialize();
      const run = fusionState.create({ ...newFusionRun(receiptDevice.id, project, main), projectScoped: true,
        main: { app: main.app, windowId: main.windowId, bindingId: main.id }, bindings: [main], externalAuthority, workerTargets });
      const runner = new FusionRunner(run, { authorizeDispatch, getAgentPeer: () => adapter });
      runner.wake = () => {};
      const control = action => applyFusionControl(run, action, { threadId: main.threadId, turnId: main.threadId, requestId: randomUUID() });
      const { workId } = control({ action: 'create_work', title: 'Scoped worker', goal: 'Confirm native and file evidence' });
      const peerGrants = resolveFusionPeerGrants({ [target]: 'write' }, adapter, receiptDevice);
      runner.commit(next => {
        const work = next.works.find(row => row.id === workId);
        work.peerGrants = peerGrants;
        if (workerTargets) work.workerTargets = workerTargets;
      });
      worker = { runner, run, main, control, workId };
    }
    const { runner, control, workId } = worker;
    const taskId = previous ? worker.taskId : randomUUID();
    const native = { threadId: worker.main.threadId, turnId: worker.main.threadId, requestId: randomUUID() };
    const placement = onDemand ? { target, workspace, app, model, ...(mode !== 'scoped' && { mode }) } : 'worker';
    const { attemptId } = previous ? control({ action: 'continue_task', taskId, prompt: 'Continue the exact task', reason: 'Verify continuation' })
      : (await runner.control({ action: 'dispatch', workId,
        tasks: [{ id: taskId, target: placement, goal: 'Run the worker turn', scope: paths, access }] }, native)).tasks[0];
    fusionWorkers.set(attemptId, { ...worker, taskId, target });
    void runner.schedule(attemptId);
    runner.scheduler.drain();
    return { attemptId };
  },
  fusionWorker(attemptId) {
    const { run, runner } = fusionWorkers.get(attemptId);
    const row = run.attempts.find(value => value.id === attemptId);
    return { ...row, waiting: runner.agent.live.get(attemptId)?.remoteWaiting, effects: run.effects.filter(effect =>
      effect.data.attemptId === attemptId) };
  },
  async approveFusionWorker({ attemptId, requestId }) {
    const { run, runner } = fusionWorkers.get(attemptId);
    const { bindingId } = run.attempts.find(value => value.id === attemptId);
    await runner.agent.nativeAction(run, attemptId, { bindingId, id: requestId, kind: 'remotePermission', reply: 'once' }, randomUUID());
  },
  async answerFusionWorker({ attemptId, requestId, answers }) {
    const { run, runner } = fusionWorkers.get(attemptId);
    const { bindingId } = run.attempts.find(value => value.id === attemptId);
    await runner.agent.nativeAction(run, attemptId, { bindingId, id: requestId, kind: 'remoteQuestion', answers }, randomUUID());
  },
  async cancelFusionWorker(attemptId) {
    const { runner } = fusionWorkers.get(attemptId);
    await runner.stopAttempt(attemptId);
  },
  async reconcileFusionWorker(attemptId) {
    await fusionWorkers.get(attemptId).runner.reconcile();
  },
  async dispatchUnapprovedWork(attemptId) {
    const { runner, control } = fusionWorkers.get(attemptId);
    const { work_id: workId } = await runner.submitGoal({ prompt: 'A new goal', requestId: randomUUID() });
    return control({ action: 'dispatch', workId,
      tasks: [{ id: randomUUID(), target: 'worker', goal: 'Reuse a previous permission', scope: ['allowed.txt'] }] });
  },
  async readFusionWorkerReceipt(attemptId) {
    const { runner, run, target } = fusionWorkers.get(attemptId);
    return runner.agent.hubCommands(run)(target, 'operation_status',
      { action: 'submit_task', client_request_id: 'fusion-worker:' + attemptId });
  },
  async readFusionWorkerTask(attemptId) {
    const { runner, run, target } = fusionWorkers.get(attemptId);
    const { remoteTaskId } = run.attempts.find(row => row.id === attemptId);
    return runner.agent.hubCommands(run)(target, 'get_task', { task_id: remoteTaskId, detail: true });
  },
  async deliverFusionWorker({ attemptId, file, cwd, originalOperation }) {
    const { runner, run, main, workId, target } = fusionWorkers.get(attemptId);
    runner.commit(next => next.attempts.push({ id: randomUUID(), kind: 'main', status: 'running', app: main.app,
      bindingId: main.id, workId, native: { threadId: main.threadId, turnId: main.threadId } }));
    const control = action => runner.control({ ...action, workId },
      { threadId: main.threadId, turnId: main.threadId, requestId: randomUUID() });
    const peer = async (tool, action, params) => (await control({ action: 'peer',
      peer: { tool, arguments: { target, action, params } } })).peer;
    const receipt = await peer('ra_read', 'operation_status', { operation_id: originalOperation });
    assert.equal(receipt.operation_id, originalOperation, JSON.stringify(receipt));
    const read = await peer('ra_read', 'read_file', { path: file });
    assert.equal(read.text, 'approved native edit\n');
    const command = await peer('ra_control', 'run_command', { cwd, command: "printf 'verified\\n' > main-verified.txt",
      client_request_id: 'main-verifies-delivery' });
    assert.equal(command.state, 'SUCCEEDED', JSON.stringify(command));
    const result = await control({ action: 'deliver', summary: 'Verified the file through the target Core',
      conclusions: [{ attemptId, summary: read.sha256 }] });
    const { flushFusion } = await import('../../../server/fusion/state.mjs');
    await flushFusion(run);
    const { documents } = await core.request('document_snapshot', { collection: 'workbench-v2' });
    return { result, file: read, task: receipt.current_task?.task_id, command: command.operation_id,
      persisted: documents.find(row => row.id === run.id).works.find(row => row.id === workId).deliveries[0] };
  },
  async stagedCancelFixture() {
    await ensureCore();
    const database = new DatabaseSync(path.join(DATA_DIR, 'core.sqlite'));
    try {
      database.exec('PRAGMA busy_timeout=1000');
      const insert = database.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?)');
      const create = owner => {
        const task_id = randomUUID(), at = Date.now();
        const project = path.join(home, 'workspace');
        insert.run(task_id, owner.id, 'opencode', 'QUEUED', 0, JSON.stringify({
          task_id, device: owner.id, app: 'opencode', state: 'QUEUED', project,
          project_scope: project, prompt: 'Isolated staged cancellation task', created: at, updated: at,
        }));
        return task_id;
      };
      return { task: create(receiptDevice), sibling: create(receiptDevice), foreign: create(device) };
    } finally { database.close(); }
  },
  revokeReceiptOwner() { removeDevice(receiptDevice.id); },
  async connect({ issuer, hubKey, certificate }) {
    await ensureCore();
    if (!fs.existsSync(bindingPath)) {
      fs.mkdirSync(path.dirname(bindingPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(bindingPath, JSON.stringify({ ...keys, url: issuer.replace('https:', 'wss:') + '/adapter',
        deviceId: device.id, control: true, hubKey }), { mode: 0o600 });
    }
    adapter = createPairedHubAdapter({ tls: { ca: certificate }, getReceiptTickets, taskPort,
      ...(lite && { dispatch: profile.peer, tools: lite.linuxLiteHubCapabilities }) });
  },
  directory: () => adapter.describe(device),
  gatePacket(block) { packetGate = { block, count: 0 }; },
  releasePacket() {
    const blocked = packetGate;
    packetGate = undefined;
    blocked?.release?.();
  },
  gate(value) { gate = value; },
  dropSubmitResponse(state) { dropSubmitResponse = state ?? true; },
  dropOperationResponse({ action, count = 1 }) { dropOperation = { action, remaining: count }; },
  release({ disconnect = false, revoke = false } = {}) {
    if (disconnect) adapter.close();
    if (revoke) control = false;
    const pending = gate;
    gate = undefined;
    pending?.release?.();
  },
  allow() { control = true; },
  async transfer({ id, args }) {
    const prepared = args && await prepareAgentTransfer({ device, pairedHub, args, authorized });
    return startAgentTransfer({ device, pairedHub, id, prepared, authorized });
  },
  status: id => agentTransferStatus({ device, id }),
  cancel: id => cancelAgentTransfer({ device, id }),
  invoke: async envelope => JSON.parse((await adapter.invokePeer(device, envelope)).content[0].text),
};

process.on('message', async ({ seq, method, args }) => {
  try { process.send({ seq, value: await handlers[method](args) }); }
  catch (error) { process.send({ seq, error: error.message }); }
});
process.on('disconnect', async () => { adapter?.close(); await core?.close(); process.exit(0); });
process.send({ event: 'identity', id: computerId(), publicKey: keys.publicKey });
