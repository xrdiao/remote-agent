import { seedExistingLedger } from '../contract/sqlite-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { device, home, id, launch, portOnLoopback, seed } from './fixtures/kernel-daemon.mjs';

for (const selection of ['', 'opencode']) {
  test('configured drivers agree across the relay, PWA and Rust capacity: ' + (selection || 'none'), async t => {
    const root = fs.mkdtempSync(path.join(home, 'driver-catalog-'));
    const task_id = id(90), at = Date.now();
    const legacy = path.join(root, '.agent-remote', 'ra-mcp-tasks-v1', task_id + '.json');
    const bytes = seed(legacy, { task_id, app: 'codex', device, project: root, project_scope: root,
      prompt: 'isolated historical fixture', state: 'UNKNOWN', created: at, updated: at });
    seedExistingLedger(path.dirname(path.dirname(legacy)), store => store.task(JSON.parse(bytes)));
    const server = launch(t, await portOnLoopback(), { root, enabledDrivers: selection });
    await server.ready();
    const catalog = await server.http('/js/agent-catalog.js');
    assert.equal(catalog.code, 200);
    const names = runInNewContext(catalog.body + '\nJSON.stringify(publicAgentCatalog.filter(row => row.role === "executor").map(row => row.app))');
    const expected = selection ? [selection] : [];
    assert.deepEqual(JSON.parse(names), expected);
    const historicalBrand = runInNewContext(catalog.body + '\nknownAgentCatalog.find(row => row.app === "codex")?.name');
    assert.equal(historicalBrand, 'Codex');

    const historical = await server.mcp('get_task', { task_id });
    assert.equal(historical.task_id, task_id);
    assert.equal(historical.state, 'UNKNOWN');
    const denied = await server.mcp('submit_task', { app: 'codex', project_path: root, prompt: 'isolated readback',
      client_request_id: 'disabled-driver-rejection' }, 'ra_control');
    assert.equal(denied.error, 'invalid_app');
    const list = await server.mcp('list_tasks');
    assert.deepEqual(list.tasks.map(task => task.task_id), [task_id]);
    assert.equal(list.capacity, undefined);
    const slots = await server.mcp('list_tasks', { include_capacity: true });
    assert.deepEqual(slots.capacity.map(seat => seat.app), expected);
    assert.equal(fs.readFileSync(legacy, 'utf8'), bytes);
  });
}
