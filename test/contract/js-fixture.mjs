import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync } from 'node:crypto';

export async function createFixture(external) {
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, RA_MCP_TEST_ROOT: process.env.RA_MCP_TEST_ROOT };
  const root = await fs.mkdtemp(path.join(tmpdir(), 'ra-core-contract-'));
  const data = path.join(root, '.agent-remote'), project = path.join(root, 'project');
  Object.assign(process.env, { HOME: root, USERPROFILE: root, RA_MCP_TEST_ROOT: root });
  await fs.mkdir(project);
  const { addDevice, computerId, saveConfig } = await import('../../lib/auth.mjs');
  const { openExecutionCore } = await import('../../server/core/lifecycle.mjs');
  const { createCoreInterface } = await import('../../server/core/index.mjs');
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { device } = addDevice('Core contract owner', { publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') });
  const computer = computerId();
  saveConfig({ dispatchConcurrency: 2 });
  const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
  const tasks = { queued: id(1), other: id(2), unknown: id(3), archived: id(4), driver: id(5), terminal: id(6) };
  const operations = { uncertain: id(10), driver: id(11), terminal: id(12) };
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
  for (const [name, operationId] of Object.entries(operations)) await seed('ra-mcp-operations/' + operationId + '.json',
    { id: operationId, device: device.id, hash: 'a'.repeat(64), name: 'submit_task', state: name === 'driver' ? 'RECEIVED' : name === 'terminal' ? 'COMPLETED' : 'UNKNOWN',
      task_id: tasks[name] || tasks.unknown, ...(name === 'driver' && { dispatch_attempt_id: 'original-attempt' }), at });
  let service, api, executions = 0;
  const reports = [];
  async function boot(implementation = external) {
    service = openExecutionCore(data);
    if (implementation) {
      service.close();
      service = null;
      api = await implementation({ root, data });
      return;
    }
    api = createCoreInterface({
      authorize(authority) {
        if (authority.device_id !== device.id || authority.computer_id !== computer || authority.authorization_ref !== 'fixture') return;
        return { scope: 'ra:read ra:control', role: authority.principal_id === 'driver' ? 'driver' : 'entrypoint' };
      },
      drivers: {
        verify: (row, params) => row.id === operations.driver && params.attempt_id === 'original-attempt',
        execute: () => ({ state: 'ACCEPTED', native_message_id: 'fixture-message', executions: ++executions }),
        observe: () => ({ state: 'ACCEPTED', native_message_id: 'fixture-message', executions }),
        report: (_row, observation) => reports.push(observation.observation_id),
      },
    });
  }
  await boot();
  return {
    tasks, operations, project,
    call(method, params = {}, principal = 'mcp') {
      if (method === 'hello') return api.request(method, { supported_versions: [1], ...params });
      return api.request(method, { authority: { principal_id: principal, device_id: device.id, computer_id: computer,
        authorization_ref: 'fixture', action: method }, ...params });
    },
    extraRss() { return api.extraRss?.() || 0; },
    async restart({ useJs = false } = {}) {
      await api.close();
      service?.close();
      await boot(useJs ? null : external);
    },
    async legacyUnchanged() {
      for (const [file, digest] of touched) {
        if (createHash('sha256').update(await fs.readFile(file)).digest('hex') !== digest) return false;
      }
      return true;
    },
    async close() {
      await api.close(); service?.close();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}
