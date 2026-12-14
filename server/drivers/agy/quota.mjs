import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { normalizeQuota, quotaUnavailable } from '../../agent/quota.mjs';
import { agyExecutable } from './launcher.mjs';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DATA_DIR } from '../../../lib/auth.mjs';

const file = path.join(DATA_DIR, 'agy-quota.json');
const maxAge = 30 * 60_000;
const refreshInterval = 60_000;
const validBucket = label => typeof label === 'string' && /^[a-zA-Z0-9._ -]{1,100}$/.test(label);
const missing = (reason, detail) => ({ quota: [], limits: [], missing: true, reason, detail });

function nativeLimits(quota, now) {
  return Object.entries(quota ?? {}).slice(0, 32).flatMap(([label, row]) => {
    if (!validBucket(label) || !row || row.disabled === true) return [];
    const fraction = row.remaining_fraction, amount = row.remaining_amount;
    const pct = Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction * 100 : null;
    const value = Number.isFinite(amount) && amount >= 0 ? amount : null;
    if (pct == null && value == null) return [];
    const reset = typeof row.reset_time === 'string' ? Date.parse(row.reset_time) : NaN;
    const seconds = row.reset_in_seconds;
    const resetAt = Number.isFinite(reset) ? reset
      : Number.isFinite(seconds) && seconds >= 0 ? now + seconds * 1000 : null;
    return [{ label, pct, value, resetAt }];
  });
}

export async function saveAgyQuota(payload, { target = file, now = Date.now() } = {}) {
  const limits = nativeLimits(payload?.quota, now);
  const previous = await readFile(target, 'utf8').then(JSON.parse).catch(() => null);
  if (previous?.observedAt <= now && now - previous.observedAt < refreshInterval
      && JSON.stringify(previous.limits) === JSON.stringify(limits)) return;
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const staging = target + '.' + randomUUID();
  try {
    await writeFile(staging, JSON.stringify({ observedAt: now, limits }), { flag: 'wx', mode: 0o600 });
    await rename(staging, target);
  } finally {
    await rm(staging, { force: true });
  }
}

// Statusline observations carry no account identity. Keep their timestamp and
// source when the active CLI query cannot provide quota.
export async function readAgyQuota({ target = file, now = Date.now() } = {}) {
  let snapshot;
  try { snapshot = JSON.parse(await readFile(target, 'utf8')); }
  catch (error) {
    return error.code === 'ENOENT'
      ? missing('agy_quota_hook_not_reported', '尚未收到 Antigravity CLI 状态栏额度，请配置采集命令并打开 CLI')
      : missing('agy_quota_snapshot_invalid', '无法读取 Antigravity CLI 额度快照');
  }
  if (!Array.isArray(snapshot?.limits) || !Number.isFinite(snapshot.observedAt) || snapshot.observedAt > now)
    return missing('agy_quota_snapshot_invalid', 'Antigravity CLI 返回的额度快照无效');
  if (now - snapshot.observedAt >= maxAge)
    return missing('agy_quota_snapshot_stale', 'Antigravity CLI 额度快照已过期，请在 CLI 用 /usage 刷新');
  if (!snapshot.limits.length)
    return missing('agy_quota_not_reported', 'Antigravity CLI 未上报可用额度，账号可能尚无该模型的额度');
  const limits = snapshot.limits.filter(row => row && validBucket(row.label)
    && (Number.isFinite(row.pct) && row.pct >= 0 && row.pct <= 100 || Number.isFinite(row.value) && row.value >= 0)
    && (!Number.isFinite(row.resetAt) || row.resetAt > now))
    .map(({ label, pct, value, resetAt }) => ({
      label, kind: 'limit', basis: 'remaining', pct,
      ...(value != null && { value: '剩余 ' + value }),
      reset: Number.isFinite(resetAt) ? '重置 ' + new Date(resetAt).toLocaleString('zh-CN') : '',
      detail: '本机 Antigravity CLI 最近上报的账号额度',
    }));
  if (!limits.length)
    return missing('agy_quota_snapshot_stale', 'Antigravity CLI 额度已到重置时间，请在 CLI 用 /usage 刷新');
  return { quota: [], limits, cached: true, updated: snapshot.observedAt };
}

const runAgy = promisify(execFile);
const scope = { source: 'agy-cli/usage', provider: 'google-antigravity' };

export function parseAgyUsage(output) {
  const limits = [];
  for (const line of output.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/)) {
    const [model, window, value, nativeReset, ...rest] = line.split('\t').map(field => field.trim());
    if (rest.length || !validBucket(model) || !window) continue;
    const label = { 'Weekly Limit Remaining': '每周额度', 'Five Hour Limit Remaining': '5 小时额度' }[window];
    if (!label) continue;
    const id = model + ':' + window;
    if (/^(?:disabled|not eligible|not available)$/i.test(value)) {
      limits.push({ id, label: model + ' · ' + label, model, state: /^not available$/i.test(value) ? 'not_observed' : 'disabled' });
      continue;
    }
    if (!/^\d{1,3}(?:\.\d+)?%$/.test(value)) continue;
    const pct = Number(value.slice(0, -1));
    if (pct > 100) continue;
    const resetAt = nativeReset ? Date.parse(nativeReset) : null;
    limits.push({ id, label: model + ' · ' + label, model, pct, basis: 'remaining', resetAt });
  }
  if (!limits.length && /login required|not (?:signed|logged) in|authentication required/i.test(output))
    return quotaUnavailable('not_logged_in', 'agy_usage_login_required', 'Antigravity CLI 尚未登录');
  return limits.length ? { limits, detail: '本机 Antigravity CLI，原生额度回包未提供账号标识' }
    : quotaUnavailable('not_observed', 'agy_usage_no_windows', 'Antigravity CLI 尚未上报额度周期');
}

let pendingActiveUsage;
async function readAgyActiveQuota(executable, run) {
  let target;
  try { target = await executable(); }
  catch { return normalizeQuota(quotaUnavailable('not_configured', 'agy_usage_launcher_unavailable', 'Antigravity CLI 启动器不可用'), scope); }
  // Concurrent bindings use the same read-only command, with no reuse of an
  // account-less result across refreshes or against a Desktop login.
  if (pendingActiveUsage?.file === target.file) return pendingActiveUsage.promise;
  const request = { file: target.file };
  request.promise = (async () => {
    try {
      const { stdout } = await run(target.file, ['--print', '/usage'], {
        cwd: homedir(), timeout: 15_000, maxBuffer: 96 * 1024, windowsHide: true,
      });
      return normalizeQuota(parseAgyUsage(stdout), scope);
    } catch (error) {
      const native = String(error.stderr || '');
      if (/login required|not (?:signed|logged) in|authentication required/i.test(native))
        return normalizeQuota(quotaUnavailable('not_logged_in', 'agy_usage_login_required', 'Antigravity CLI 尚未登录'), scope);
      if (/unknown (?:option|command)|unrecognized (?:option|command)/i.test(native))
        return normalizeQuota(quotaUnavailable('unsupported', 'agy_usage_command_unsupported', '当前 Antigravity CLI 未提供非交互额度接口'),
          { ...scope, refresh: false });
      return normalizeQuota(quotaUnavailable('failed', 'agy_usage_query_failed', 'Antigravity CLI 额度查询失败'), scope);
    }
  })().finally(() => { if (pendingActiveUsage === request) pendingActiveUsage = undefined; });
  pendingActiveUsage = request;
  return request.promise;
}

export async function readAgyAccountQuota({ executable = agyExecutable, run = runAgy, readSnapshot = readAgyQuota } = {}) {
  const active = await readAgyActiveQuota(executable, run);
  if (active.buckets.length) return active;
  const snapshot = await readSnapshot();
  if (!snapshot.limits?.length) return active;
  return normalizeQuota({ ...snapshot, expiresAt: snapshot.updated + maxAge,
    detail: '本机 Antigravity CLI 状态栏快照，未核实账号' }, { ...scope, source: 'agy-cli/statusline' });
}

export const agyDesktopQuota = () => readAgyAccountQuota();

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 128 * 1024) throw Error('payload too large');
      chunks.push(chunk);
    }
    await saveAgyQuota(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch {
    console.error('RD: 无法保存 Antigravity CLI 额度快照');
    process.exitCode = 1;
  }
}
