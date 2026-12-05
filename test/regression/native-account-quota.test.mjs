import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { DATA_DIR } from '../../lib/auth.mjs';
import { readAgyQuota, saveAgyQuota } from '../../server/drivers/agy/quota.mjs';
import { createOpenCodeGoQuotaReader } from '../../server/drivers/opencode/quota.mjs';

assert(path.basename(homedir()).startsWith('.test-'));
await import('../../server/overview.mjs');
const { dispatchAgentControl } = await import('../../server/agent/control.mjs');
const fixtureTime = Date.parse('2026-12-05T08:00:00Z');
const originalSecret = 'fixture-key-not-an-account';
const reset = '2026-12-05T13:00:00Z';

test('Antigravity quota status line keeps only quota fields and both native transports expose the snapshot', async () => {
  const script = new URL('../../server/drivers/agy/quota.mjs', import.meta.url);
  const input = { quota: {
    'gemini-four': { remaining_fraction: 0, reset_in_seconds: 3600, other: 'hidden value' },
    'gemini-flash': { remaining_amount: 150 },
    hidden: { remaining_fraction: 0.5, disabled: true },
  }, session_id: 'synthetic ID', transcript_path: '/fixture/transcript', source: 'synthetic text' };
  const command = spawnSync(process.execPath, [fileURLToPath(script)], { input: JSON.stringify(input), encoding: 'utf8' });
  assert.ifError(command.error);
  assert.equal(command.status, 0, command.stderr);
  assert.equal(command.stdout, '');
  const file = path.join(DATA_DIR, 'agy-quota.json');
  const disk = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(disk).sort(), ['limits', 'observedAt']);
  assert.deepEqual(disk.limits.map(row => row.label), ['gemini-four', 'gemini-flash']);
  assert.equal(disk.limits[0].pct, 0);
  assert.equal(disk.limits[1].value, 150);
  assert.equal(JSON.stringify(disk).includes('synthetic ID'), false);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  for (const nativeTransport of ['', 'agy:desktop']) {
    const events = [], app = 'agy', windowId = nativeTransport ? 'desktop' : 'agy';
    const view = { app, nativeTransport, windowId, threadId: 'isolated', sel: 1, emit: frame => events.push(frame),
      selectionKey: () => [app, windowId, 'isolated'].join('|') };
    await dispatchAgentControl(view, { t: 'usage', sel: 'stale' });
    assert.deepEqual(events, []);
    await dispatchAgentControl(view, { t: 'usage', sel: view.selectionKey() });
    assert.equal(events[0].limits[0].pct, 0);
    assert.equal(events[0].limits[0].basis, 'remaining');
    assert.notEqual(events[0].limits[0].reset, '');
    assert.match(events[0].limits[0].detail, /CLI/);
    assert.equal(events[0].limits[1].value, '剩余 150');
  }
});

test('Antigravity quota distinguishes missing, unreported and expired snapshots, with reset evidence per bucket', async () => {
  const target = path.join(DATA_DIR, 'test-agy-quota.json');
  assert.equal((await readAgyQuota({ target, now: fixtureTime })).reason, 'agy_quota_hook_not_reported');
  await saveAgyQuota({ quota: { good: { remaining_fraction: 0.4, reset_in_seconds: 10 }, other: { remaining_fraction: 0.2 } } },
    { target, now: fixtureTime });
  const valid = await readAgyQuota({ target, now: fixtureTime });
  assert.deepEqual(valid.limits.map(m => m.pct), [40, 20]);
  assert.deepEqual((await readAgyQuota({ target, now: fixtureTime + 11_000 })).limits.map(m => m.label), ['other']);
  assert.equal((await readAgyQuota({ target, now: fixtureTime + 30 * 60_000 })).reason, 'agy_quota_snapshot_stale');
  await saveAgyQuota({ quota: { missing: { remaining_fraction: null }, disabled: { disabled: true, remaining_fraction: 0 } } },
    { target, now: fixtureTime + 15_000 });
  assert.equal((await readAgyQuota({ target, now: fixtureTime + 15_000 })).reason, 'agy_quota_not_reported');
});

test('OpenCode Go normalizes 5-hour, weekly and monthly limits and deduplicates account reads', async () => {
  const keyFile = path.join(DATA_DIR, 'test-go-quota.key'), calls = [];
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(keyFile, originalSecret, { mode: 0o600 });
  const quota = createOpenCodeGoQuotaReader({ keyFile, now: () => fixtureTime, request: async (url, init) => {
    calls.push({ url, init });
    return Response.json({ usage: {
      rolling: { status: 'ok', percent: 0, resetsAt: reset },
      weekly: { status: 'rate-limited', percent: 100, resetsAt: reset },
      monthly: { status: 'ok', percent: 12, resetsAt: reset },
    } });
  } });
  const [one, two] = await Promise.all([quota(), quota({ automatic: true })]);
  assert.deepEqual(one.limits, two.limits);
  assert.deepEqual(one.limits.map(m => m.pct), [0, 100, 12]);
  assert.ok(one.limits.every(m => m.basis === 'used' && m.reset.startsWith('重置 ')));
  assert.equal(one.limits[1].detail, '此档额度已用完');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://opencode.ai/inference/go/v1/usage');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + originalSecret);
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal((await quota({ automatic: true })).cached, true);
  assert.equal(calls.length, 1);
  await quota();
  assert.equal(calls.length, 2);
  await writeFile(keyFile, 'rotated-fixture-key');
  const rotated = await quota({ automatic: true });
  assert.equal(rotated.cached, undefined);
  assert.notEqual(calls.at(-1).init.headers.Authorization, calls[0].init.headers.Authorization);
  await rm(keyFile);
  assert.equal((await quota({ automatic: true })).reason, 'opencode_go_quota_not_configured');
  assert.equal(calls.length, 3);
});

test('OpenCode Go distinguishes unconfigured, unsubscribed, invalid authentication and transient failure', async () => {
  const keyFile = path.join(DATA_DIR, 'test-go-missing-quota.key');
  let calls = 0, response;
  const quota = createOpenCodeGoQuotaReader({ keyFile, request: async () => { calls++; return response; } });
  assert.equal((await quota()).reason, 'opencode_go_quota_not_configured');
  assert.equal(calls, 0);
  await writeFile(keyFile, originalSecret, { mode: 0o600 });
  response = Response.json({ error: { type: 'EntitlementError' } }, { status: 403 });
  assert.equal((await quota()).reason, 'opencode_go_subscription_required');
  response = new Response(null, { status: 403 });
  assert.equal((await quota()).reason, 'opencode_go_quota_forbidden');
  response = new Response(null, { status: 401 });
  assert.equal((await quota()).reason, 'opencode_go_key_rejected');
  response = new Response(null, { status: 503 });
  assert.equal((await quota()).reason, 'opencode_go_quota_unavailable');
  response = Response.json({ usage: { rolling: { percent: null }, weekly: { percent: 500 } } });
  assert.equal((await quota()).reason, 'opencode_go_quota_invalid');
  if (process.platform !== 'win32') {
    await chmod(keyFile, 0o644);
    assert.equal((await quota()).reason, 'opencode_go_quota_key_invalid');
    assert.equal(calls, 5);
  }
});

test('OpenCode PWA usage sends Go limits on the original selection and drops a late reply after switching', async t => {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(path.join(DATA_DIR, 'opencode-go-quota.key'), originalSecret, { mode: 0o600 });
  const events = [], a = Promise.withResolvers(), b = Promise.withResolvers();
  let request = a;
  let called = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => { called.resolve(); return request.promise; });
  const view = { app: 'opencode', sel: 1, threadId: 'isolated', windowId: 'path', emit: frame => events.push(frame),
    selectionKey() { return [this.app, this.windowId, this.threadId].join('|'); } };
  const firstSelection = view.selectionKey();
  const response = () => Response.json({ usage: { rolling: { percent: 25, resetsAt: reset } } });
  const first = dispatchAgentControl(view, { t: 'usage', sel: firstSelection, automatic: true });
  a.resolve(response());
  await first;
  assert.equal(events[0].sel, firstSelection);
  assert.equal(events[0].limits[0].pct, 25);
  // Reload the key to force a new request without a real OpenCode context refresh.
  await writeFile(path.join(DATA_DIR, 'opencode-go-quota.key'), 'rotated-route-fixture-key');
  request = b;
  called = Promise.withResolvers();
  const second = dispatchAgentControl(view, { t: 'usage', sel: firstSelection, automatic: true });
  await called.promise;
  view.sel++;
  view.threadId = 'isolated-next';
  b.resolve(response());
  await second;
  assert.equal(events.length, 1);
});
