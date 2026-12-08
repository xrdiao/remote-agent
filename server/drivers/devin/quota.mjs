import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { normalizeQuota, quotaUnavailable } from '../../agent/quota.mjs';
import { devinExecutable } from './acp/client.mjs';

const run = promisify(execFile);
const noScope = () => ({ source: 'devin-cli/auth', provider: 'devin' });

export async function readDevinAcpQuota({ executable = devinExecutable, execute = run } = {}) {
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
  return normalizeQuota(quotaUnavailable('not_observed', 'devin_acp_quota_unreported',
    '当前 Devin CLI 未提供额度读取接口'), noScope());
}
