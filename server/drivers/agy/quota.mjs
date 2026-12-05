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
    console.error('RA: 无法保存 Antigravity CLI 额度快照');
    process.exitCode = 1;
  }
}
