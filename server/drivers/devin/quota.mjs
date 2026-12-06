import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { normalizeQuota, queryAccountQuota, quotaUnavailable } from '../../agent/quota.mjs';
import { nativeTargets, withNativeWindowRead } from '../../native-windows.mjs';
import { helpersCall } from '../../page/build.mjs';
import { devinExecutable } from './acp/client.mjs';

const run = promisify(execFile);
const scope = { source: 'devin-desktop/account-service', provider: 'devin' };
const noScope = options => ({ source: 'devin-cli/auth', provider: 'devin', ...options });
const matching = (a, b) => a?.userId && a?.teamId && a?.plan && String(a.userId) === String(b?.userId)
  && String(a.teamId) === String(b?.teamId) && a.plan.trim().toLowerCase() === b?.plan?.trim().toLowerCase();

export async function readDevinDesktopQuota(cdp, { automatic, batch, expected } = {}) {
  const read = refresh => cdp.evaluate(helpersCall(`readDevinUsage(${refresh})`));
  const probe = await read(false);
  if (expected && !matching(expected, probe?.identity)) return null;
  const identity = probe?.identity;
  const account = matching(identity, identity) ? createHash('sha256').update(JSON.stringify(
    [String(identity.userId), String(identity.teamId), identity.plan.trim().toLowerCase()])).digest('hex') : null;
  return queryAccountQuota({ ...scope, account, entitlement: identity?.plan }, async () => {
    const result = automatic && !account ? probe : await read(true);
    if (account && !matching(identity, result?.identity))
      return quotaUnavailable('not_observed', 'devin_quota_account_changed', 'Devin Desktop 账号已切换，请重新读取额度');
    if (!result || result.missing)
      return quotaUnavailable('not_observed', 'devin_desktop_quota_unreported', 'Devin Desktop 未返回额度');
    const limits = [...result.limits];
    if (result.extra) limits.push({ id: 'overage-balance', label: '额外余额', value: result.extra, unit: 'currency', basis: 'remaining' });
    if (result.refreshError)
      return quotaUnavailable('failed', 'devin_desktop_quota_refresh_unconfirmed', 'Devin Desktop 尚未确认额度刷新');
    return { limits, plan: result.plan, ...(result.cached && { detail: 'Devin Desktop 最近的原生账号快照' }) };
  }, { automatic, batch });
}

export async function readDevinAcpQuota({ automatic, batch, executable = devinExecutable, execute = run,
  desktops = nativeTargets, readWindow = withNativeWindowRead } = {}) {
  let target;
  try { target = await executable(); }
  catch { return normalizeQuota(quotaUnavailable('not_configured', 'devin_quota_launcher', 'Devin CLI 启动器不可用'), noScope()); }
  let stdout;
  try {
    ({ stdout } = await execute(target.file, ['auth', 'status', '--process-model', 'in-process'], {
      cwd: homedir(), timeout: 12_000, windowsHide: true, maxBuffer: 96 * 1024,
    }));
  } catch (error) {
    if (!/not logged in/i.test(String(error.stdout || '') + String(error.stderr || '')))
      return normalizeQuota(quotaUnavailable('offline', 'devin_quota_account_unavailable', '暂时无法核对 Devin CLI 账号'), noScope());
    stdout = 'Not logged in';
  }
  if (/^not logged in\b/im.test(stdout))
    return normalizeQuota(quotaUnavailable('not_logged_in', 'devin_quota_login_required', 'Devin CLI 尚未登录'), noScope());
  const field = label => new RegExp('^\\s*' + label + ':[ \\t]*(.+)$', 'im').exec(stdout)?.[1]?.trim();
  const identity = { userId: field('User ID'), teamId: field('Team ID'), plan: field('Plan') };
  if (matching(identity, identity)) {
    for (const window of desktops().filter(row => row.app === 'devin' && row.ws)) {
      const result = await readWindow(window.ws, 'devin', window.id, cdp => readDevinDesktopQuota(cdp, { automatic, batch, expected: identity })).catch(() => null);
      if (result) return result;
    }
  }
  return normalizeQuota(quotaUnavailable('unsupported', 'devin_acp_quota_unverified',
    'Devin CLI 未提供额度查询，当前没有可核对同账号和订阅的 Desktop 来源'), noScope({ refresh: false }));
}
