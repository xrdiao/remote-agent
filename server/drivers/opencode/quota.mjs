import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DATA_DIR } from '../../../lib/auth.mjs';

const defaultKeyFile = path.join(DATA_DIR, 'opencode-go-quota.key');
const usageUrl = 'https://opencode.ai/inference/go/v1/usage';
const missing = (reason, detail) => ({ quota: [], limits: [], missing: true, reason, detail });

async function quotaKey(file) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > 4096 || process.platform !== 'win32' && (stat.mode & 0o077))
      throw Error('invalid quota key file');
    const key = (await handle.readFile('utf8')).trim();
    if (!/^[\x21-\x7e]+$/.test(key)) throw Error('invalid quota key');
    return key;
  } finally { await handle.close(); }
}

function usageMeters(usage) {
  return [['rolling', 'OpenCode Go · 5 小时额度'], ['weekly', 'OpenCode Go · 每周额度'], ['monthly', 'OpenCode Go · 每月额度']]
    .flatMap(([field, label]) => {
      const row = usage?.[field], pct = row?.percent;
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) return [];
      const resetAt = typeof row.resetsAt === 'string' ? Date.parse(row.resetsAt) : NaN;
      return [{ label, pct, kind: 'limit', basis: 'used',
        reset: Number.isFinite(resetAt) ? '重置 ' + new Date(resetAt).toLocaleString('zh-CN') : '',
        ...(row.status === 'rate-limited' && { detail: '此档额度已用完' }) }];
    });
}

export function createOpenCodeGoQuotaReader({ keyFile = defaultKeyFile, request = (...args) => fetch(...args), now = Date.now } = {}) {
  let cached;
  async function read(key) {
    try {
      const response = await request(usageUrl, { method: 'GET', headers: { Authorization: 'Bearer ' + key },
        signal: AbortSignal.timeout(5000), redirect: 'error', cache: 'no-store' });
      if (response.status === 401)
        return missing('opencode_go_key_rejected', 'OpenCode Go 拒绝了额度密钥，请检查密钥是否有效');
      if (response.status === 403) {
        const body = await response.json().catch(() => null);
        return body?.error?.type === 'EntitlementError'
          ? missing('opencode_go_subscription_required', '此账号没有可查询的 OpenCode Go 订阅额度')
          : missing('opencode_go_quota_forbidden', '此 OpenCode Go 密钥没有额度查询权限');
      }
      if (!response.ok) return missing('opencode_go_quota_unavailable', 'OpenCode Go 额度查询失败（HTTP ' + response.status + '）');
      const limits = usageMeters((await response.json())?.usage);
      if (!limits.length) return missing('opencode_go_quota_invalid', 'OpenCode Go 未返回可显示的额度');
      return { quota: [], limits, updated: now() };
    } catch {
      return missing('opencode_go_quota_unavailable', '无法连接 OpenCode Go 额度接口或读取响应');
    }
  }
  return async ({ automatic } = {}) => {
    let key;
    try { key = await quotaKey(keyFile); }
    catch (error) {
      cached = undefined;
      return error.code === 'ENOENT'
        ? missing('opencode_go_quota_not_configured', '未配置 OpenCode Go 额度密钥')
        : missing('opencode_go_quota_key_invalid', '无法读取 OpenCode Go 额度密钥，请检查文件与权限');
    }
    const id = createHash('sha256').update(key).digest('hex');
    if (cached?.id === id) {
      if (cached.pending) return cached.pending;
      if (automatic && now() < cached.expires) return { ...cached.result, cached: true };
    }
    const entry = cached = { id, pending: read(key) };
    const result = await entry.pending;
    Object.assign(entry, { pending: null, result, expires: now() + 60_000 });
    return result;
  };
}

export const readOpenCodeGoQuota = createOpenCodeGoQuotaReader();
