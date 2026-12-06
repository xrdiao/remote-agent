import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { normalizeQuota, queryAccountQuota, quotaUnavailable } from '../../../agent/quota.mjs';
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

export async function readGrokQuota({ batch, executable = grokExecutable, run = execute } = {}) {
  const unavailable = (state, reason, detail, refresh) => normalizeQuota(quotaUnavailable(state, reason, detail), { ...scope, refresh });
  let target, info;
  const call = async args => JSON.parse((await run(target.file, args, {
    cwd: homedir(), timeout: 12_000, windowsHide: true, maxBuffer: 96 * 1024,
  })).stdout);
  const identify = async () => {
    const account = await call(['whoami', '--format', 'json']);
    const id = account.userInfo?.userId;
    return { signedIn: account.isAuthenticated, id: Number.isSafeInteger(id) || typeof id === 'string' && id ? String(id) : null };
  };
  try { target = await executable(); }
  catch { return unavailable('not_configured', 'grok_quota_launcher', 'Grok CLI 启动器不可用'); }
  try { info = await identify(); }
  catch (error) {
    if (/unknown|unrecognized/.test(String(error.stderr || '')))
      return unavailable('unsupported', 'grok_quota_command_unsupported', '当前 Grok CLI 版本未提供账号查询', false);
    return unavailable('offline', 'grok_quota_account_unavailable', '无法查询 Grok CLI 账号');
  }
  if (info.signedIn === false) return unavailable('not_logged_in', 'grok_quota_login_required', 'Grok CLI 尚未登录');
  const account = info.id ? createHash('sha256').update(info.id).digest('hex') : null;
  // The plan is returned by usage, not by whoami. Re-read it instead of
  // serving an automatic cache whose entitlement could already have changed.
  return queryAccountQuota({ ...scope, account }, async () => {
    let result;
    try { result = await call(['usage', '--json']); }
    catch (error) {
      const native = String(error.stderr || '');
      return /unknown (?:command|option)|unrecognized (?:command|option)/i.test(native)
        ? { ...quotaUnavailable('unsupported', 'grok_quota_command_unsupported', '当前 Grok CLI 版本未提供额度查询'), refresh: false }
        : quotaUnavailable('failed', 'grok_quota_query_failed', 'Grok CLI 额度查询失败');
    }
    const after = await identify();
    if (after.signedIn !== info.signedIn || after.id !== info.id)
      return quotaUnavailable('not_observed', 'grok_quota_account_changed', 'Grok CLI 账号已切换，请重新读取额度');
    return parseGrokQuota(result);
  }, { batch });
}
