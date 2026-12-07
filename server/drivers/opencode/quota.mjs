import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { homedir } from 'node:os';
import { normalizeQuota, queryAccountQuota, quotaPayload, quotaUnavailable } from '../../agent/quota.mjs';
import { DATA_DIR } from '../../../lib/auth.mjs';

const defaultKeyFile = path.join(DATA_DIR, 'opencode-go-quota.key');
const usageUrl = 'https://opencode.ai/inference/go/v1/usage';
const scope = { source: 'opencode-go/usage', provider: 'opencode-go' };
const missing = (state, reason, detail) => quotaUnavailable(state, reason, detail);

async function credentialText(file, native = false) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > (native ? 1024 * 1024 : 4096) || !native && process.platform !== 'win32' && (stat.mode & 0o077))
      throw Error('invalid quota key file');
    return (await handle.readFile('utf8')).trim();
  } finally { await handle.close(); }
}

const validKey = value => typeof value === 'string' && value.length <= 4096 && /^[\x21-\x7e]+$/.test(value);
export async function nativeGoKey(env = process.env, home = homedir()) {
  if (validKey(env.OPENCODE_GO_API_KEY)) return env.OPENCODE_GO_API_KEY;
  const file = path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode', 'auth.json');
  let data;
  try { data = JSON.parse(await credentialText(file, true)); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const auth = data?.['opencode-go'];
  return auth?.type === 'api' && validKey(auth.key) ? auth.key : null;
}

function usageMeters(usage) {
  return [['rolling', 'OpenCode Go · 5 小时额度'], ['weekly', 'OpenCode Go · 每周额度'], ['monthly', 'OpenCode Go · 每月额度']]
    .flatMap(([field, label]) => {
      const row = usage?.[field], pct = row?.percent;
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) return [];
      const resetAt = typeof row.resetsAt === 'string' ? Date.parse(row.resetsAt) : NaN;
      return [{ id: field, label, pct, resetAt, kind: 'limit', basis: 'used',
        reset: Number.isFinite(resetAt) ? '重置 ' + new Date(resetAt).toLocaleString('zh-CN') : '',
        ...(row.status === 'rate-limited' && { detail: '此档额度已用完' }) }];
    });
}

export function createOpenCodeGoQuotaReader({ keyFile = defaultKeyFile, nativeKey, request = (...args) => fetch(...args), now = Date.now } = {}) {
  async function read(key) {
    try {
      const response = await request(usageUrl, { method: 'GET', headers: { Authorization: 'Bearer ' + key },
        signal: AbortSignal.timeout(5000), redirect: 'error', cache: 'no-store' });
      if (response.status === 401)
        return missing('not_logged_in', 'opencode_go_key_rejected', 'OpenCode Go 拒绝了额度密钥，请检查密钥是否有效');
      if (response.status === 403) {
        const body = await response.json().catch(() => null);
        return body?.error?.type === 'EntitlementError'
          ? missing('ineligible', 'opencode_go_subscription_required', '此账号没有可查询的 OpenCode Go 订阅额度')
          : missing('ineligible', 'opencode_go_quota_forbidden', '此 OpenCode Go 密钥没有额度查询权限');
      }
      if (!response.ok) return missing('failed', 'opencode_go_quota_unavailable', 'OpenCode Go 额度查询失败（HTTP ' + response.status + '）');
      const limits = usageMeters((await response.json())?.usage);
      if (!limits.length) return missing('not_observed', 'opencode_go_quota_invalid', 'OpenCode Go 未返回可显示的额度');
      return { quota: [], limits, updated: now() };
    } catch {
      return missing('failed', 'opencode_go_quota_unavailable', '无法连接 OpenCode Go 额度接口或读取响应');
    }
  }
  async function selectedKey(allowNative) {
    const native = allowNative && nativeKey && await Promise.resolve().then(nativeKey).catch(() => null);
    const key = native || await credentialText(keyFile);
    if (!validKey(key)) throw Error('invalid quota key');
    return key;
  }
  return async ({ automatic, batch, provider = 'opencode-go', allowNative = false } = {}) => {
    const wrap = raw => quotaPayload(normalizeQuota(raw, { ...scope, provider, now: now() }));
    if (provider !== 'opencode-go')
      return wrap({ ...missing(provider ? 'unsupported' : 'not_observed', 'opencode_provider_quota_unavailable',
        provider ? '当前 OpenCode 供应商未接入账号额度' : '尚未取得 OpenCode 会话的供应商'), refresh: !provider });
    let key;
    try {
      key = await selectedKey(allowNative);
    } catch (error) {
      return wrap(error.code === 'ENOENT'
        ? missing('not_configured', 'opencode_go_quota_not_configured', '未配置 OpenCode Go 额度凭据')
        : missing('not_configured', 'opencode_go_quota_key_invalid', '无法读取 OpenCode Go 额度凭据'));
    }
    const account = createHash('sha256').update(key).digest('hex');
    const result = await queryAccountQuota({ ...scope, account, entitlement: 'go', accountScope: 'machine' }, () => read(key), { automatic, batch, now });
    if (await selectedKey(allowNative).catch(() => null) !== key)
      return wrap(missing('not_observed', 'opencode_go_credential_changed', 'OpenCode Go 凭据已切换，请重新读取额度'));
    return quotaPayload(result);
  };
}

const readOpenCodeGoQuota = createOpenCodeGoQuotaReader({ nativeKey: nativeGoKey });
export function openCodeProviderOf(runtime, threadId) {
  const key = runtime.selection(threadId).key || '';
  return key.includes('/') ? key.split('/')[0] : '';
}
export async function readOpenCodeQuota({ threadId, automatic, batch } = {}) {
  const { openCode } = await import('./state.mjs');
  const providerOfSelection = () => openCodeProviderOf(openCode, threadId);
  const provider = providerOfSelection();
  const result = (await readOpenCodeGoQuota({ automatic, batch, provider, allowNative: true })).accountQuota;
  return provider === providerOfSelection() ? result : normalizeQuota(
    missing('not_observed', 'opencode_provider_changed', 'OpenCode 供应商已切换，请重新读取额度'), { provider: providerOfSelection() });
}
export { readOpenCodeGoQuota };
