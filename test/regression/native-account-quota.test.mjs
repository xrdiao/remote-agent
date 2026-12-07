import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { DATA_DIR, computerId } from '../../lib/auth.mjs';
import { readAgyQuota, saveAgyQuota, readAgyAccountQuota } from '../../server/drivers/agy/quota.mjs';
import { createOpenCodeGoQuotaReader, nativeGoKey } from '../../server/drivers/opencode/quota.mjs';

import { publishSelectedQuota } from '../../server/agent/quota-view.mjs';
import { normalizeQuota, queryAccountQuota } from '../../server/agent/quota.mjs';
import { readClaudeQuota } from '../../server/drivers/claude/quota.mjs';
import { readGrokQuota } from '../../server/drivers/cursor/acp/quota.mjs';
import { readDevinAcpQuota } from '../../server/drivers/devin/quota.mjs';
import { openCode } from '../../server/drivers/opencode/state.mjs';

assert(path.basename(homedir()).startsWith('.test-'));
await import('../../server/overview.mjs');
const { dispatchAgentControl } = await import('../../server/agent/control.mjs');
const fixtureTime = Date.parse('2026-12-05T08:00:00Z');
const originalSecret = 'fixture-key-not-an-account';
const reset = '2026-12-05T13:00:00Z';

test('Antigravity Desktop can display a local CLI snapshot with explicit source and unverified identity', async () => {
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
  const events = [], app = 'agy', windowId = 'desktop', nativeTransport = 'agy:desktop';
  const view = { app, nativeTransport, windowId, threadId: 'isolated', sel: 1, emit: frame => events.push(frame),
    selectionKey: () => [app, windowId, 'isolated'].join('|') };
  await dispatchAgentControl(view, { t: 'usage', sel: 'stale' });
  assert.deepEqual(events, []);
  await dispatchAgentControl(view, { t: 'usage', sel: view.selectionKey() });
  const desktop = events.find(row => row.accountQuota).accountQuota;
  assert.deepEqual(desktop.buckets.map(row => row.label), ['gemini-four', 'gemini-flash']);
  assert.equal(desktop.state, 'available');
  assert.equal(desktop.source, 'agy-cli/statusline');
  assert.equal(desktop.account, null);
  assert.match(desktop.detail, /未核实账号/);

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
  t.mock.method(openCode, 'selection', id => ({ key: id === 'isolated' ? 'opencode-go/test-model' : 'other/test-model' }));
  let request = a;
  let called = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', () => { called.resolve(); return request.promise; });
  const view = { app: 'opencode', sel: 1, threadId: 'isolated', windowId: 'path', emit: frame => events.push(frame),
    selectionKey() { return [this.app, this.windowId, this.threadId].join('|'); } };
  const firstSelection = view.selectionKey();
  const response = () => Response.json({ usage: { rolling: { percent: 25, resetsAt: new Date(Date.now() + 60_000).toISOString() } } });
  const first = dispatchAgentControl(view, { t: 'usage', sel: firstSelection, automatic: true });
  a.resolve(response());
  await first;
  assert.equal(events.at(-1).sel, firstSelection);
  assert.equal(events.at(-1).limits[0].pct, 25);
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
  assert.equal(events.filter(row => row.accountQuota).length, 1);
});


test('protected Antigravity usage command projects only returned groups and preserves zero and disabled', async () => {
  let calls = 0;
  const read = () => readAgyAccountQuota({ executable: async () => ({ file: '/protected/agy' }),
    run: async (binary, args) => {
      assert.equal(binary, '/protected/agy');
      assert.deepEqual(args, ['--print', '/usage']);
      calls++;
      return { stdout: 'Gemini Models\tWeekly Limit Remaining\t0%\t\nGemini Models\tFive Hour Limit Remaining\tdisabled\t\n' };
    } });
  const [left, right] = await Promise.all([read(), read()]);
  assert.equal(calls, 1);
  assert.equal(left, right);
  assert.deepEqual(left.buckets.map(row => [row.model, row.state, row.pct, row.resetAt]),
    [['Gemini Models', 'available', 0, null], ['Gemini Models', 'disabled', null, null]]);
});

test('Claude starts a no-prompt metadata query with protected runtime and distinguishes empty windows, precise rates and extra usage', async () => {
  let closed = 0, reads = 0, lastPrompt;
  const runtime = async () => ({
    executable: { pathToClaudeCodeExecutable: '/protected/claude' },
    sdk: { query(params) {
      lastPrompt = params.prompt;
      assert.equal(params.options.pathToClaudeCodeExecutable, '/protected/claude');
      assert.equal(params.options.persistSession, false);
      return { accountInfo: async () => ({ email: 'fixture@example.test', subscriptionType: 'Claude Max', apiProvider: 'firstParty' }),
        async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(opts) {
          assert.deepEqual(opts, { skipBehaviors: true });
          const rate_limits = reads++ === 0 ? null : {
            five_hour: { utilization: 0, resets_at: null },
            seven_day: { utilization: 8, utilization_precise: 8.2345 },
            model_scoped: [{ display_name: 'Fixture model', utilization: 7.2 }],
            extra_usage: { is_enabled: false, used_credits: 0, monthly_limit: null, currency: 'USD' },
          };
          return { rate_limits, rate_limits_available: true, subscription_type: 'max' };
        },
        close() { closed++; } };
    } },
  });
  const empty = await readClaudeQuota({ runtime, automatic: true });
  assert.equal(empty.state, 'not_observed');
  assert.deepEqual(await lastPrompt.next(), { done: true, value: undefined });
  const value = await readClaudeQuota({ runtime, automatic: true });
  assert.equal(value.state, 'available');
  assert.deepEqual(value.buckets.map(row => [row.id, row.pct, row.resetAt]),
    [['five_hour', 0, null], ['seven_day', 8.2345, null], ['model:Fixture model', 7.2, null], ['extra_usage', null, null]]);
  assert.equal(value.buckets.at(-1).value, 0);
  assert.equal(value.buckets.at(-1).state, 'disabled');
  assert.equal(closed, 2);
  assert.doesNotMatch(JSON.stringify(value), /fixture@example/);
});

test('Claude falls back to a recent binding event when the SDK rejects account and usage requests', async () => {
  const event = { utilization: 0.2, rateLimitType: 'five_hour', observedAt: Date.now() };
  const runtime = async () => ({
    executable: { pathToClaudeCodeExecutable: '/protected/claude' },
    sdk: { query: () => ({
      async accountInfo() { throw Error('account unavailable'); },
      async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() { throw Error('usage unavailable'); },
      close() {},
    }) },
  });
  const quota = await readClaudeQuota({ event, runtime });
  assert.equal(quota.buckets[0].pct, 20);
  assert.equal(quota.source, 'claude-sdk/rate_limit_event');
  assert.equal(quota.accountScope, 'binding');
  assert.match(quota.detail, /未核实账号/);
  const expired = await readClaudeQuota({ event: { ...event, observedAt: event.observedAt - 31 * 60_000 }, runtime });
  assert.deepEqual(expired.buckets, []);
});

test('Grok quota coalesces concurrent reads and keeps one cache window between native refreshes', async () => {
  let signedIn = true, time = 1;
  const calls = [];
  const run = async (_, args) => {
    calls.push(args[0]);
    const stdout = args[0] === 'whoami'
      ? { isAuthenticated: signedIn, userInfo: { userId: 1 } }
      : { status: 'ok', plan: 'Fixture', period: 'monthly', usedPercent: 57.7838, resetsAt: null };
    return { stdout: JSON.stringify(stdout) };
  };
  const read = () => readGrokQuota({ executable: async () => ({ file: '/native/grok' }), run, now: () => time });
  const values = await Promise.all([read(), read()]);
  assert.equal(values[0].buckets[0].pct, 57.7838);
  assert.equal(values[0], values[1]);
  assert.equal((await read()).cached, true);
  assert.deepEqual(calls, ['whoami', 'usage']);
  time += 90_001;
  signedIn = false;
  const latest = await read();
  assert.equal(latest.reason, 'grok_quota_login_required');
  assert.deepEqual(latest.buckets, []);
});

test('Devin ACP cannot reuse Desktop data when the CLI and Desktop team differ', async () => {
  let matched = false;
  const opts = { executable: async () => ({ file: '/native/devin' }),
    execute: async () => ({ stdout: 'Logged in (via Devin).\nUser ID: 1\nTeam ID: 2\nPlan: Fixture Plan\n' }),
    desktops: () => [{ app: 'devin', ws: 'ws://test', id: 'test' }],
    readWindow: (_, __, ___, cb) => cb({ evaluate: async () => ({ identity: { userId: 1, teamId: matched ? 2 : 3, plan: 'Fixture Plan' },
      limits: [{ label: '每周额度', pct: 0, basis: 'remaining' }] }) }) };
  const mismatch = await readDevinAcpQuota(opts);
  assert.equal(mismatch.reason, 'devin_acp_quota_unverified');
  assert.deepEqual(mismatch.buckets, []);
  matched = true;
  assert.equal((await readDevinAcpQuota(opts)).buckets[0].pct, 0);
});

test('Devin can read one local desktop without an exact CLI identity and labels its source', async () => {
  const opts = { executable: async () => ({ file: '/native/devin' }),
    execute: async () => ({ stdout: 'Logged in (via Devin).\n' }),
    desktops: () => [{ app: 'devin', ws: 'ws://test', id: 'test' }],
    readWindow: (_, __, ___, cb) => cb({ evaluate: async () => ({ identity: { userId: 1 },
      limits: [{ label: '每周额度', pct: 7, basis: 'remaining' }] }) }) };
  const quota = await readDevinAcpQuota(opts);
  assert.equal(quota.buckets[0].pct, 7);
  assert.equal(quota.account, null);
  assert.match(quota.detail, /未完全核实/);
  assert.equal((await readDevinAcpQuota({ ...opts, desktops: () => [] })).reason, 'devin_desktop_quota_window_missing');
});

test('cache keeps newer observations, labels expired data and isolates account and provider', async () => {
  const now = () => time;
  let time = 100;
  const scope = { source: 'fixture', provider: 'first', account: 'account', entitlement: 'plan' };
  const bar = { label: '5 h', pct: 4 };
  const result = await queryAccountQuota(scope, () => ({ bars: [bar], quota: [], expiresAt: 150 }), { now });
  assert.equal(result.buckets[0].pct, 4);
  time = 110;
  const old = await queryAccountQuota(scope, () => ({ bars: [{ ...bar, pct: 1 }], observedAt: 90 }), { now });
  assert.equal(old.buckets[0].pct, 4);
  const bad = () => ({ state: 'failed' });
  assert.equal((await queryAccountQuota(scope, bad, { now })).lastGood, true);
  for (const scopeChange of [{ provider: 'other' }, { account: 'other' }])
    assert.deepEqual((await queryAccountQuota({ ...scope, ...scopeChange }, bad, { now })).buckets, []);
  time = 151;
  const stale = await queryAccountQuota(scope, bad, { now });
  assert.equal(stale.state, 'expired');
  assert.equal(stale.lastGood, true);
  assert.equal(stale.buckets[0].pct, 4);
  const invalid = normalizeQuota({ bars: [{ ...bar, pct: false }, { ...bar, pct: ' ' }] });
  assert.deepEqual(invalid.buckets, []);
});

test('OpenCode provider gate keeps unrelated native credentials out of Go requests', async () => {
  const directory = path.join(DATA_DIR, 'test-provider');
  await mkdir(path.join(directory, 'opencode'), { recursive: true });
  const key = 'native-go-fixture';
  await writeFile(path.join(directory, 'opencode', 'auth.json'), JSON.stringify({
    'opencode-go': { type: 'api', key }, opencode: { type: 'api', key: 'other-fixture' },
  }), { mode: 0o600 });
  const requests = [];
  const read = createOpenCodeGoQuotaReader({
    nativeKey: () => nativeGoKey({ XDG_DATA_HOME: directory }),
    request: async (_, init) => {
      requests.push(init.headers.Authorization);
      return Response.json({ usage: { rolling: { percent: 0 } } });
    },
  });
  assert.equal((await read({ provider: 'opencode', allowNative: true })).accountQuota.state, 'unsupported');
  assert.deepEqual(requests, []);
  assert.equal((await read({ provider: 'opencode-go', allowNative: true })).limits[0].pct, 0);
  assert.deepEqual(requests, ['Bearer ' + key]);
});


test('automatic usage reads deduplicate by live binding, even for uncached ConversationRef objects', async () => {
  const deferred = Promise.withResolvers(), seen = [];
  const view = { app: 'claude', windowId: 'claude', threadId: 'one', sel: 1, emit: frame => seen.push(frame),
    selectionKey() { return [this.app, this.windowId, this.threadId].join('|'); } };
  let calls = 0;
  const read = async () => { calls++; return deferred.promise; };
  const one = publishSelectedQuota(view, { automatic: true }, { read });
  const same = publishSelectedQuota(view, { automatic: true }, { read });
  assert.equal(calls, 1);
  view.sel++;
  view.threadId = 'two';
  const newThread = publishSelectedQuota(view, { automatic: true }, { read });
  assert.equal(calls, 2);
  deferred.resolve(normalizeQuota({ limits: [{ label: 'Quota', pct: 0 }] }));
  await Promise.all([one, same, newThread]);
  assert.deepEqual(seen.map(frame => frame.sel), ['claude|claude|two']);
});


test('Fusion quota routes project two worker bindings through one verified Go account read', async t => {
  const { FUSION_OWNER } = await import('../../server/fusion/owner.mjs');
  const { fusionProject, fusionState, newFusionRun } = await import('../../server/fusion/state.mjs');
  const { resolveRoute } = await import('../../server/routes.mjs');
  const key = 'quota-worker-fixture';
  await writeFile(path.join(DATA_DIR, 'opencode-go-quota.key'), key, { mode: 0o600 });
  const project = fusionProject(homedir());
  const run = newFusionRun('quota-worker-fixture-owner', project, { app: 'codex' });
  for (const id of ['quota-worker-a', 'quota-worker-b']) {
    run.agents.push({ id, bindingId: id, label: id });
    run.bindings.push({ id, role: 'worker', app: 'opencode', windowId: 'opencode', threadId: id, project });
    openCode.selections.set(id, { key: 'opencode-go/fixture-model' });
    t.after(() => openCode.selections.delete(id));
  }
  let queries = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, 'https://opencode.ai/inference/go/v1/usage');
    queries++;
    return Response.json({ usage: { rolling: { percent: 0 }, weekly: { percent: 77.42 } } });
  });
  fusionState.initialize();
  fusionState.create(run);
  const events = [];
  const view = { ...FUSION_OWNER, app: 'fusion', deviceId: run.deviceId, emit: frame => events.push(frame) };
  await resolveRoute(view, 'fusionQuota').fastRun(view, {
    t: 'fusionQuota', requestId: 'fixture-quota-request', computer: computerId(), runId: run.id,
  });
  assert.equal(events.length, 1);
  const [reply] = events;
  assert.deepEqual([reply.t, reply.scope, reply.requestId], ['usage', 'fusion', 'fixture-quota-request']);
  assert.equal(queries, 1);
  assert.deepEqual(reply.accounts.map(row => row.bindingId), ['quota-worker-a', 'quota-worker-b']);
  assert.equal(reply.accounts[0].accountQuota.account, reply.accounts[1].accountQuota.account);
  assert.equal(reply.accounts[0].accountQuota.buckets[0].pct, 0);
  assert.equal(reply.accounts[1].accountQuota.buckets[1].pct, 77.42);
  assert.doesNotMatch(JSON.stringify(reply), new RegExp(key));
});

test('Devin native statusbar supplies labeled weekly usage when the account service is absent', async () => {
  const text = await readFile(new URL('../../server/drivers/devin/page/composer.js', import.meta.url), 'utf8');
  const first = text.slice(0, text.indexOf('const DEVIN_MODES'));
  const doc = { getElementById: id => id === 'codeium.windsurf.settings.planInfo'
    ? { getAttribute: key => key === 'aria-label' ? 'Max, Weekly: 27% quota used' : null } : null };
  const quota = await vm.runInNewContext(first + 'readDevinUsage(false)', { doc, devinAccountServices: () => null });
  assert.equal(quota.source, 'devin-desktop/statusbar');
  assert.equal(quota.limits[0].basis, 'used');
  assert.equal(quota.limits[0].pct, 27);
  assert.equal(quota.plan, 'Max');
  assert.equal('identity' in quota, false);
});
