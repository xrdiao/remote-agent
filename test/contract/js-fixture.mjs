import { createNativeFixture } from './native-fixture.mjs';
import { seedLegacy } from './legacy-fixture.mjs';
import fs from 'node:fs/promises';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync } from 'node:crypto';

export async function createFixture(external, { extended = false } = {}) {
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, RA_MCP_TEST_ROOT: process.env.RA_MCP_TEST_ROOT };
  const parentRoot = process.env.RA_CONTRACT_PARENT_TEMP;
  const root = await fs.mkdtemp(path.join(parentRoot || tmpdir(), 'ra-core-contract-'));
  const data = path.join(root, '.agent-remote'), project = path.join(root, 'project');
  Object.assign(process.env, { HOME: root, USERPROFILE: root, RA_MCP_TEST_ROOT: root });
  await fs.mkdir(project);
  const { addDevice, computerId, saveConfig } = await import('../../lib/auth.mjs');
  const { openExecutionCore } = await import('../../server/core/lifecycle.mjs');
  const { closeTaskDiagnostics } = await import('../../server/agent/task-diagnostics.mjs');
  const { createCoreInterface } = await import('../../server/core/index.mjs');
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
  const touched = new Map();
  async function seed(relative, data) {
    const file = path.join(root, '.agent-remote', relative);
    const bytes = JSON.stringify(data);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, bytes, { mode: 0o600, flag: 'wx' });
    touched.set(file, createHash('sha256').update(bytes).digest('hex'));
  }
  const task = (taskId, state, fields = {}) => ({ task_id: taskId, device: device.id, project,
    project_scope: project, app: 'opencode', prompt: 'fixture', state, created: at, updated: at, ...fields });
  for (const key of ['queued', 'other']) await seed('ra-mcp-tasks-v1/' + tasks[key] + '.json', task(tasks[key], 'QUEUED'));
  await seed('ra-mcp-tasks-v1/' + tasks.unknown + '.json', task(tasks.unknown, 'UNKNOWN', { operation_id: operations.uncertain }));
  await seed('ra-mcp-tasks-v1/archive-unknown-v1/' + tasks.archived + '.json',
    task(tasks.archived, 'UNKNOWN', { operation_id: operations.uncertain }));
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
  let service, api, workspace, restoreNative, executions = 0;
  const reports = [];
  async function boot(implementation = external) {
    service = openExecutionCore(data);
    if (implementation) {
      service.close();
      service = null;
      api = await implementation({ root, data, native, crash });
      return;
    }
    if (legacy) {
      restoreNative ||= await native.openJsDriver();
      const { currentCoreDatabase } = await import('../../server/core/database.mjs');
      const { RaCoreJournal } = await import('../../server/core/workspace-journal.mjs');
      workspace = new RaCoreJournal(currentCoreDatabase());
    }
    api = createCoreInterface({
      authorize(authority) {
        if (authority.device_id !== device.id || authority.computer_id !== computer || authority.authorization_ref !== 'fixture') return;
        return { scope: 'ra:read ra:control', role: authority.principal_id === 'driver' ? 'driver' : 'entrypoint' };
      },
      drivers: {
        verify: (row, params) => [operations.driver, operations.crash].includes(row.id) && params.attempt_id === 'original-attempt',
        execute: () => ({ state: 'ACCEPTED', native_message_id: 'fixture-message', executions: ++executions }),
        observe: async row => row.id === operations.crash ? JSON.parse(await fs.readFile(crashJournal, 'utf8'))
          : { state: 'ACCEPTED', native_message_id: 'fixture-message', executions },
        report: (_row, observation) => reports.push(observation.observation_id),
      },
    });
  }
  await boot();
  return {
    tasks, operations, project, legacy, native,
    async importSnapshot() {
      let fusion, peer, activations, work;
      if (service) {
        const { FusionStore } = await import('../../server/core/fusion-store.mjs');
        const { readPeerNativeJournal } = await import('../../server/core/peer-ledger.mjs');
        fusion = new FusionStore().load();
        peer = readPeerNativeJournal();
        activations = workspace.activations(device.id, legacy.origin);
        work = workspace.work(device.id, legacy.origin, legacy.work);
      } else {
        const { loadRustFusionSnapshot } = await import('../../server/core/fusion-store.mjs');
        ({ owners: fusion } = await loadRustFusionSnapshot(api));
        const { loadRustPeerJobs } = await import('../../server/core/peer-ledger.mjs');
        peer = await loadRustPeerJobs(api);
        const { RustWorkspaceJournal } = await import('../../server/core/rust-workspace.mjs');
        const grants = new RustWorkspaceJournal(api);
        activations = await grants.activations(device.id, legacy.origin);
        work = await grants.work(device.id, legacy.origin, legacy.work);
      }
      return { fusion: fusion[device.id], peer: peer[legacy.peer.grant + ':' + legacy.peer.id], activations, work };
    },
    call(method, params = {}, principal = 'mcp') {
      if (method === 'hello') return api.request(method, { supported_versions: [1], ...params });
      return api.request(method, { authority: { principal_id: principal, device_id: device.id, computer_id: computer,
        authorization_ref: 'fixture', action: method }, ...params });
    },
    async crashAfterNativeAcceptance() {
      const action = 'driver_execute', attempt = {
        operation_id: operations.crash, task_id: tasks.crash, attempt_id: 'original-attempt',
        authority: { principal_id: 'driver', device_id: device.id, computer_id: computer, authorization_ref: 'fixture', action },
      };
      if (external) {
        await api.crashAfterNativeAcceptance(attempt);
        await api.close();
      } else {
        await api.close();
        service.close();
        service = null;
        const child = fork(fileURLToPath(new URL('./crash-worker.mjs', import.meta.url)),
          [data, crashJournal, JSON.stringify(attempt)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
        const exited = once(child, 'exit');
        try {
          const message = await Promise.race([
            once(child, 'message', { signal: AbortSignal.timeout(5000) }).then(([value]) => value),
            exited.then(([code]) => { throw Error('crash fixture exited before native acceptance: ' + code); }),
          ]);
          if (message !== 'driver-accepted') throw Error('missing native acceptance');
        } finally { child.kill('SIGKILL'); }
        const [code, signal] = await exited;
        if (code !== null || signal !== 'SIGKILL') throw Error('expected actual SIGKILL');
      }
      await boot();
      const recovered = await api.request(action, attempt);
      return { recovered, durable: JSON.parse(await fs.readFile(crashJournal, 'utf8')) };
    },
    extraRss() { return api.extraRss?.() || 0; },
    async restart({ useJs = false } = {}) {
      await api.close();
      service?.close();
      await boot(useJs ? null : external);
    },
    async legacyUnchanged() {
      for (const [file, digest] of touched) {
        if (createHash('sha256').update(await fs.readFile(file)).digest('hex') !== digest)
          throw Error('legacy source changed: ' + path.relative(data, file));
      }
      return true;
    },
    async close() {
      await api.close(); service?.close(); restoreNative?.();
      closeTaskDiagnostics();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (!parentRoot) await fs.rm(root, { recursive: true, force: true });
    },
  };
}
