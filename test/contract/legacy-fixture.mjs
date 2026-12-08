import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export async function seedLegacy({ seed, data, device, computer, project, operations, tasks, at }) {
  const { newFusionRun, fusionProject } = await import('../../server/fusion/state.mjs');
  const run = newFusionRun(device.id, fusionProject(project), { app: 'opencode', bindingId: '' });
  run.title = 'Legacy fusion acceptance';
  await seed('fusion.json', { version: 2, owners: { [device.id]: { current: run.id, runs: [run] } } });

  const peer = { grant: 'legacy-grant', id: 'legacy-job', phase: 'closed', threadId: 'legacy-peer-thread' };
  await seed('peer-native-requests.json', { [peer.grant + ':' + peer.id]: peer });

  const action = 'submit_task', request = 'legacy-imported-key';
  const key = createHash('sha256').update(JSON.stringify(['remote-agent-mcp-operation-v2', 'mcp', device.id, action, request])).digest('hex');
  await seed('ra-mcp-request-ids-v2/' + key, { id: operations.terminal, fingerprint: 'a'.repeat(64) });

  const origin = 'a'.repeat(64), activation = 'legacy-activation', work = at + '-legacy-work';
  const file = path.join(data, 'ra-core-v1.sqlite');
  const activationRow = [activation, device.id, origin, 'legacy-node', 'legacy-workspace', 'b'.repeat(64),
    '["read-file"]', at, at + 60_000, 3, 1, null];
  const operationRow = [device.id, origin, work, computer, 'opencode', 'legacy-thread', null, 'legacy-node', 'legacy-workspace',
    activation, 'read-file', 'c'.repeat(64), 'README', 1, 3, 'SUCCEEDED', at, at, at, null, 200, '{"size":19}'];
  const old = new DatabaseSync(file);
  try {
    old.exec(`PRAGMA application_id = 0x52414331; PRAGMA user_version = 1;
      CREATE TABLE metadata (key TEXT, value INTEGER);
      INSERT INTO metadata VALUES ('admission_floor', 0);
      CREATE TABLE activations (id, device, origin, node, workspace, binding_key, actions, verified_at, expires_at, max_uses, uses, revoked_at);
      CREATE TABLE operations (device, origin, id, computer, app, thread, project, node, workspace, activation, action, request_hash,
        artifact_path, use_number, use_limit, state, reserved_at, started_at, finished_at, error_code, peer_status, result);`);
    old.prepare('INSERT INTO activations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(...activationRow);
    old.prepare('INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(...operationRow);
  } finally { old.close(); }

  return { run, peer, origin, activation, work, file, request, activationRow, operationRow, task: tasks.terminal,
    digest: createHash('sha256').update(await fs.readFile(file)).digest('hex') };
}
