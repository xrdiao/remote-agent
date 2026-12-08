import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { currentQuota, normalizeQuota, quotaUnavailable } from '../../agent/quota.mjs';
import { devinExecutable } from './acp/client.mjs';
import { devinDatabase, readDevinDatabase } from './local-data.mjs';

const run = promisify(execFile);
const provider = { source: 'devin-cli/auth', provider: 'devin' };
const localSnapshot = 'devin-desktop/state.vscdb';
const notObserved = () => quotaUnavailable('not_observed', 'devin_acp_quota_unreported',
  '本机 Devin Desktop 尚无当前 CLI 账号的额度快照');
const notLoggedIn = /^\s*not logged in\b/im;

function parseSnapshot(raw) {
  const quota = raw?.quota;
  if (!quota) return notObserved();
  const limits = [];
  for (const [id, label, hide, remaining, reset] of [
    ['daily', '每日额度', quota.hideDailyQuota, quota.dailyRemainingPercent, quota.dailyResetAtUnix],
    ['weekly', '每周额度', quota.hideWeeklyQuota, quota.weeklyRemainingPercent, quota.weeklyResetAtUnix],
  ]) {
    if (hide === true || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) continue;
    limits.push({ id, label, pct: remaining, basis: 'remaining',
      resetAt: Number.isSafeInteger(reset) && reset > 0 ? reset * 1000 : null });
  }
  if (Number.isSafeInteger(quota.overageBalanceMicros) && quota.overageBalanceMicros >= 0)
    limits.push({ id: 'overage_balance', label: '超额用量余额', value: quota.overageBalanceMicros / 1_000_000,
      basis: 'remaining', decimalPlaces: 2 });
  return limits.length ? { limits, plan: typeof raw.planName === 'string' ? raw.planName : null,
    detail: '本机 Devin Desktop 额度快照，已与当前 CLI 登录账号核对' } : notObserved();
}

export async function readDevinAcpQuota({ executable = devinExecutable, execute = run,
  database = () => devinDatabase('quota'), now = Date.now } = {}) {
  let target;
  try { target = await executable(); }
  catch { return normalizeQuota(quotaUnavailable('not_configured', 'devin_quota_launcher', 'Devin CLI 启动器不可用'), provider); }
  let stdout;
  try {
    ({ stdout } = await execute(target.file, ['auth', 'status', '--process-model', 'in-process'], {
      cwd: homedir(), timeout: 12_000, windowsHide: true, maxBuffer: 96 * 1024,
    }));
  } catch (error) {
    if (!notLoggedIn.test(String(error.stdout || '') + '\n' + String(error.stderr || '')))
      return normalizeQuota(quotaUnavailable('offline', 'devin_quota_account_unavailable', '暂时无法核对 Devin CLI 账号'), provider);
    stdout = 'Not logged in';
  }
  if (notLoggedIn.test(stdout))
    return normalizeQuota(quotaUnavailable('not_logged_in', 'devin_quota_login_required', 'Devin CLI 尚未登录'), provider);
  const userId = /^\s*User ID:\s*([A-Za-z0-9_.:@-]{1,256})\s*$/im.exec(stdout)?.[1];
  if (!userId || !/^\s*Logged in\b/im.test(stdout)) return normalizeQuota(notObserved(), provider);
  const scope = { ...provider, source: localSnapshot,
    account: createHash('sha256').update(userId).digest('hex'), accountScope: 'machine' };
  try {
    const file = database();
    const row = readDevinDatabase(file, 'SELECT value FROM ItemTable WHERE key = ?',
      'windsurf.reactSettings.cachedPlanInfoData:' + userId);
    if (!row) return normalizeQuota(notObserved(), scope);
    const sampled = now();
    return currentQuota(normalizeQuota({ ...parseSnapshot(JSON.parse(Buffer.from(row.value).toString('utf8'))),
      observedAt: statSync(file).mtimeMs, expiresAt: sampled + 60_000 }, { ...scope, now: sampled }), sampled);
  } catch { return normalizeQuota(notObserved(), scope); }
}
