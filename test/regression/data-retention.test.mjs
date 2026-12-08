import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { dayMs, sha256 } from '../../server/core/legacy-task-retention.mjs';
import { planRetention } from '../../scripts/data-retention.mjs';

const cli = fileURLToPath(new URL('../../scripts/data-retention.mjs', import.meta.url));
const run = () => fs.mkdtempSync(path.join(process.env.RA_MCP_TEST_ROOT, 'retention-'));
const now = Date.now();
const old = new Date(now - 120 * dayMs);
function fixture() {
  const root = run();
  const data = path.join(root, 'data'), shots = path.join(root, 'work', '_shots'), docsRoot = path.join(root, 'code');
  for (const d of [data, shots, docsRoot]) fs.mkdirSync(d, { recursive: true });
  const asset = path.join(shots, 'opencode-2080-32k-20261119', 'assets');
  fs.mkdirSync(asset, { recursive: true });
  return { root, data, shots, docsRoot, asset, now };
}

test('retention plan keeps referenced material and qualifies only verified, standalone downloads', async () => {
  const f = fixture();
  const lastRun = path.join(f.shots, 'pinned-run');
  fs.mkdirSync(lastRun);
  fs.writeFileSync(path.join(f.docsRoot, 'HANDOFF.md'), '证据在 _shots/pinned-run/report.md\n');
  const file = path.join(f.asset, 'test.gguf');
  fs.writeFileSync(file, 'recoverable fixture');
  fs.utimesSync(file, old, old);
  fs.writeFileSync(path.join(f.asset, 'SHA256SUMS'), sha256(fs.readFileSync(file)) + '  test.gguf\n');
  assert.equal((await planRetention(f)).downloads[0].decision, 'keep');
  const plan = await planRetention({ ...f, verify: true });
  assert.equal(plan.downloads[0].decision, 'delete_review');
  assert.equal(plan.shots.find(row => row.name === 'pinned-run').reason, 'documented_evidence');
  fs.linkSync(file, path.join(f.root, 'evidence.bin'));
  assert.equal((await planRetention({ ...f, verify: true })).downloads[0].reason, 'shared_file');
  assert(fs.existsSync(file));
});

test('dry-run leaves sources untouched and excludes cited old tasks from the archive plan', () => {
  const f = fixture();
  const tasks = path.join(f.data, 'ra-mcp-tasks-v1');
  fs.mkdirSync(tasks);
  const protectedId = randomUUID(), movable = randomUUID();
  const docs = path.join(f.docsRoot, 'HANDOFF.md');
  fs.writeFileSync(docs, 'Keep original task ' + protectedId);
  for (const id of [protectedId, movable]) fs.writeFileSync(path.join(tasks, id + '.json'),
    JSON.stringify({ task_id: id, state: 'UNKNOWN', device: 'fixture', prompt: 'sensitive fixture prompt',
      created: +old, updated: +old }));
  const before = fs.readdirSync(tasks).sort();
  const report = path.join(f.root, 'report');
  execFileSync(process.execPath, [cli, '--dry-run', '--data', f.data, '--shots', f.shots,
    '--docs-root', f.docsRoot, '--output', report]);
  const bytes = fs.readFileSync(path.join(report, 'plan.json'), 'utf8');
  const plan = JSON.parse(bytes);
  assert.equal(plan.tasks.pinned, 1);
  assert.deepEqual(plan.tasks.candidates.map(item => item.task_id), [movable]);
  assert(!bytes.includes('sensitive fixture prompt'));
  assert.deepEqual(fs.readdirSync(tasks).sort(), before);
  assert(!fs.existsSync(path.join(tasks, 'archive-unknown-v1')));
});

test('retention refuses to infer a machine-specific shot directory', () => {
  const f = fixture();
  assert.throws(() => execFileSync(process.execPath, [cli, '--dry-run', '--data', f.data, '--docs-root', f.docsRoot],
    { stdio: 'pipe' }), error => error.status === 1 && String(error.stderr).includes('explicit --shots is required'));
});
