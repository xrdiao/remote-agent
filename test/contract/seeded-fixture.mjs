import { createNativeFixture } from './native-fixture.mjs';
import { seedLegacy } from './legacy-fixture.mjs';
import { seedExistingLedger } from './sqlite-fixture.mjs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync } from 'node:crypto';

export async function createFixture(external, { extended = false, fixtureHome, historicalUnknown = false } = {}) {
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, RA_MCP_TEST_ROOT: process.env.RA_MCP_TEST_ROOT };
  const parentRoot = process.env.RA_CONTRACT_PARENT_TEMP;
  const root = fixtureHome ?? await fs.mkdtemp(path.join(parentRoot || tmpdir(), 'ra-core-contract-'));
  const data = path.join(root, '.agent-remote'), project = path.join(root, 'project');
  Object.assign(process.env, { HOME: root, USERPROFILE: root, RA_MCP_TEST_ROOT: root });
  await fs.mkdir(project);
  const { addDevice, computerId, saveConfig } = await import('../../lib/auth.mjs');
  const { closeTaskDiagnostics } = await import('../../server/agent/task-diagnostics.mjs');
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { device } = addDevice('Core contract owner', { publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') });
  const computer = computerId();
  saveConfig({ dispatchConcurrency: 2 });
  const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
  const tasks = { queued: id(1), other: id(2), unknown: id(3), archived: id(4), driver: id(5), terminal: id(6) };
  const operations = { uncertain: id(10), driver: id(11), terminal: id(12) };
  if (extended) {
    Object.assign(tasks, { live: id(7), approval: id(8), crash: id(9) });
    Object.assign(operations, { live: id(13), approval: id(14), crash: id(15) });
  }
  const at = Date.now();
  const touched = new Map(), rows = new Map();
  async function seed(relative, data) {
    const file = path.join(root, '.agent-remote', relative);
    const bytes = JSON.stringify(data);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, bytes, { mode: 0o600, flag: 'wx' });
    rows.set(relative, data);
    touched.set(file, createHash('sha256').update(bytes).digest('hex'));
  }
  const task = (taskId, state, fields = {}) => ({ task_id: taskId, device: device.id, project,
    project_scope: project, app: 'opencode', prompt: 'fixture', state, created: at, updated: at, ...fields });
  for (const key of ['queued', 'other']) await seed('ra-mcp-tasks-v1/' + tasks[key] + '.json', task(tasks[key], 'QUEUED'));
  await seed('ra-mcp-tasks-v1/' + tasks.unknown + '.json', task(tasks.unknown, 'UNKNOWN', { operation_id: operations.uncertain }));
  if (historicalUnknown) {
    tasks.historicalUnknown = id(20);
    const old = at - 2 * 86400000;
    await seed('ra-mcp-tasks-v1/' + tasks.historicalUnknown + '.json',
      task(tasks.historicalUnknown, 'UNKNOWN', { created: old, updated: old }));
  }
  await seed('ra-mcp-tasks-v1/archive-unknown-v1/' + tasks.archived + '.json',
    task(tasks.archived, 'UNKNOWN', { operation_id: operations.uncertain, native_message_id: 'archived-native-message' }));
  await seed('ra-mcp-tasks-v1/' + tasks.driver + '.json',
    task(tasks.driver, 'QUEUED', { operation_id: operations.driver }));
  await seed('ra-mcp-tasks-v1/' + tasks.terminal + '.json', task(tasks.terminal, 'COMPLETED', { operation_id: operations.terminal,
    outbound_events: [{ owner: device.id, source: 'mcp', taskId: tasks.terminal, name: 'task.completed',
      app: 'opencode', state: 'completed', at, occurrence: 'contract-fixture', deliveries: {} }] }));
  if (extended) await seed('ra-mcp-tasks-v1/' + tasks.crash + '.json',
    task(tasks.crash, 'QUEUED', { operation_id: operations.crash }));
  for (const [name, operationId] of Object.entries(operations).filter(([key]) => !['live', 'approval'].includes(key))) await seed('ra-mcp-operations/' + operationId + '.json',
    { id: operationId, device: device.id, hash: 'a'.repeat(64), name: 'submit_task', state: ['driver', 'crash'].includes(name) ? 'RECEIVED' : name === 'terminal' ? 'COMPLETED' : 'UNKNOWN',
      task_id: tasks[name] || tasks.unknown, ...(['driver', 'crash'].includes(name) && { dispatch_attempt_id: 'original-attempt' }), at });
  const native = extended && await createNativeFixture({ seed, task, data, device, project, operations, tasks, at });
  const legacy = extended && await seedLegacy({ seed, data, device, computer, project, operations, tasks, at });
  if (legacy) touched.set(legacy.file, legacy.digest);
  const crashJournal = path.join(root, 'crash-native-receipt.json');
  const crash = extended && { operationId: operations.crash, journal: crashJournal };
  seedExistingLedger(data, ledger => {
    for (const [relative, row] of rows) {
      if (relative.startsWith('ra-mcp-tasks-v1/')) ledger.task(row, relative.includes('/archive-unknown-v1/'));
      if (relative.startsWith('ra-mcp-operations/')) ledger.operation(row);
      if (relative.startsWith('ra-mcp-request-ids-v2/')) ledger.binding(path.basename(relative), row);
    }
    if (legacy) {
      ledger.fusion(legacy.run);
      ledger.peer(legacy.peer);
      ledger.activation(legacy.activationRow);
      ledger.workspaceOperation(legacy.operationRow);
    }
  });
  let api;
  async function boot() {
    api = await external({ root, data, native, crash });
  }
  await boot();
  return {
    tasks, operations, data, project, legacy, native,
    async importSnapshot() {
      const { loadRustFusionSnapshot } = await import('../../server/core/fusion-store.mjs');
      const { owners } = await loadRustFusionSnapshot(api);
      const { loadRustPeerJobs } = await import('../../server/core/peer-ledger.mjs');
      const peer = await loadRustPeerJobs(api);
      const { RustWorkspaceJournal } = await import('../../server/core/rust-workspace.mjs');
      const grants = new RustWorkspaceJournal(api);
      const activations = await grants.activations(device.id, legacy.origin);
      const work = await grants.work(device.id, legacy.origin, legacy.work);
      return { fusion: owners[device.id], peer: peer[legacy.peer.grant + ':' + legacy.peer.id], activations, work };
    },
    call(method, params = {}, principal = 'mcp', authorizationRef = 'fixture') {
      if (method === 'hello') return api.request(method, { supported_versions: [1], ...params });
      return api.request(method, { authority: { principal_id: principal, device_id: device.id, computer_id: computer,
        authorization_ref: authorizationRef, action: method }, ...params });
    },
    async crashAfterNativeAcceptance() {
      const action = 'driver_execute', attempt = {
        operation_id: operations.crash, task_id: tasks.crash, attempt_id: 'original-attempt',
        authority: { principal_id: 'driver', device_id: device.id, computer_id: computer, authorization_ref: 'fixture', action },
      };
      await api.crashAfterNativeAcceptance(attempt);
      await api.close();
      await boot();
      const recovered = await api.request(action, attempt);
      return { recovered, durable: JSON.parse(await fs.readFile(crashJournal, 'utf8')) };
    },
    extraRss() { return api.extraRss?.() || 0; },
    async restart(options) {
      await api.close(options);
      await boot();
    },
    async legacyUnchanged() {
      for (const [file, digest] of touched) {
        if (createHash('sha256').update(await fs.readFile(file)).digest('hex') !== digest)
          throw Error('legacy source changed: ' + path.relative(data, file));
      }
      return true;
    },
    async close() {
      await api.close();
      closeTaskDiagnostics();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (!parentRoot && !fixtureHome) await fs.rm(root, { recursive: true, force: true });
    },
  };
}
