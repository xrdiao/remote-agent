import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { normalizeQuota, quotaUnavailable } from '../../../agent/quota.mjs';
import { grokExecutable } from './client.mjs';

const execute = promisify(execFile);
const scope = { source: 'grok-cli/usage', provider: 'grok-build', accountScope: 'machine' };

export function parseGrokQuota(payload) {
  if (payload?.status !== 'ok' || !Number.isFinite(payload.usedPercent) || payload.usedPercent < 0 || !payload.period)
    return quotaUnavailable('not_observed', 'grok_quota_unreported', 'Grok 未返回可用的订阅额度');
  const period = { daily: '每日额度', weekly: '每周额度', monthly: '每月额度' }[payload.period] || '订阅额度';
  const resetAt = typeof payload.resetsAt === 'string' ? Date.parse(payload.resetsAt) : null;
  const plan = typeof payload.plan === 'string' ? payload.plan : null;
  return { plan, entitlement: plan,
    limits: [{ id: payload.period, label: period, pct: payload.usedPercent, basis: 'used', resetAt }],
    ...(payload.partialFailure && { detail: 'Grok 只返回了部分额度数据' }) };
}

const cacheByRunner = new WeakMap();
const cacheWindow = 90_000;

export async function readGrokQuota({ executable = grokExecutable, run = execute, now = Date.now } = {}) {
  const unavailable = (state, reason, detail, refresh) =>
    normalizeQuota(quotaUnavailable(state, reason, detail), { ...scope, refresh, now: now() });
  let target;
  try { target = await executable(); }
  catch { return unavailable('not_configured', 'grok_quota_launcher', 'Grok CLI 启动器不可用'); }
  let entries = cacheByRunner.get(run);
  if (!entries) cacheByRunner.set(run, entries = new Map());
  const key = target.file;
  const entry = entries.get(key) ?? {};
  if (entry.pending) return entry.pending;
  if (entry.snapshot?.expiresAt > now()) return { ...entry.snapshot, cached: true };
  entries.set(key, entry);
  const call = async args => JSON.parse((await run(target.file, args, {
    cwd: homedir(), timeout: 12_000, windowsHide: true, maxBuffer: 96 * 1024,
  })).stdout);
  entry.pending = (async () => {
    const [identity, usage] = await Promise.allSettled([call(['whoami', '--format', 'json']), call(['usage', '--json'])]);
    if (identity.status === 'fulfilled' && identity.value?.isAuthenticated === false) {
      entry.snapshot = null;
      return unavailable('not_logged_in', 'grok_quota_login_required', 'Grok CLI 尚未登录');
    }
    if (usage.status === 'rejected') {
      const native = String(usage.reason?.stderr || '');
      return /unknown (?:command|option)|unrecognized (?:command|option)/i.test(native)
        ? unavailable('unsupported', 'grok_quota_command_unsupported', '当前 Grok CLI 版本未提供额度查询', false)
        : unavailable('failed', 'grok_quota_query_failed', 'Grok CLI 额度查询失败');
    }
    const id = identity.status === 'fulfilled' ? identity.value?.userInfo?.userId : null;
    const account = Number.isSafeInteger(id) || typeof id === 'string' && id
      ? createHash('sha256').update(String(id)).digest('hex') : null;
    const raw = parseGrokQuota(usage.value), observedAt = now();
    const snapshot = normalizeQuota({ ...raw, observedAt, expiresAt: observedAt + cacheWindow,
      ...(!account && { detail: [raw.detail, '本机 Grok CLI，未核实账号'].filter(Boolean).join(' · ') }) },
      { ...scope, account, accountScope: account ? 'machine' : 'binding', now: observedAt });
    entry.snapshot = snapshot.state === 'available' ? snapshot : null;
    return snapshot;
  })().finally(() => { entry.pending = null; });
  return entry.pending;
}
