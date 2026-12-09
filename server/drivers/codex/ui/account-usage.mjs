import { createHash } from 'node:crypto';
import { awaitScopedRead, readScope } from '../../../read-scope.mjs';
import { appPlans } from '../../../agent/primitives.mjs';
import { normalizeQuota, queryAccountQuota, quotaUnavailable } from '../../../agent/quota.mjs';
import { codexAccountKey, codexBackend } from '../app-server/state.mjs';

const accountPlan = value => {
  const plan = value?.account?.planType || '';
  return plan.charAt(0).toUpperCase() + plan.slice(1);
};
const accountStamp = value => value?.account ? createHash('sha256').update(codexAccountKey(value)).digest('hex') : '';

export function codexAccountMetadata(value) {
  return { account: accountStamp(value), plan: accountPlan(value) };
}

async function codexUsageData(account, readAccount, readLimits, publish, accountChanged) {
  if (!account) throw new Error('Codex 账号尚未加载');
  const metadata = codexAccountMetadata(account);
  if (account.account?.type !== 'chatgpt') {
    publish(metadata);
    return { ...metadata, ...quotaUnavailable(account.account ? 'ineligible' : 'not_logged_in',
      'codex_chatgpt_account_unavailable', '当前账号未提供 ChatGPT 额度') };
  }
  readScope.getStore()?.throwIfAborted();
  const result = await readLimits();
  if (!result) return quotaUnavailable('not_observed', 'codex_usage_empty', 'Codex 未返回额度');
  const workspace = account.workspaceRouting?.chatgptAccountId;
  if (result.accountId && !workspace) return quotaUnavailable('not_observed',
    'codex_account_unverified', '无法确认 Codex 额度与当前工作区一致');
  const conflict = result.accountId && workspace && result.accountId !== workspace;
  if (conflict || accountChanged()) {
    const current = await readAccount();
    if (codexAccountKey(current) !== codexAccountKey(account)) {
      publish(codexAccountMetadata(current));
      return quotaUnavailable('not_observed', 'codex_account_changed', 'Codex 账号已切换，请重新读取额度');
    }
    if (conflict) return quotaUnavailable('not_observed', 'codex_account_mismatch', 'Codex 返回的额度属于其他账号');
  }
  const snapshot = result.rateLimitsByLimitId?.codex || result.rateLimits;
  const limits = [snapshot?.primary, snapshot?.secondary].filter(row => Number.isFinite(row?.usedPercent)).map(row => ({
    label: row.windowDurationMins === 10080 ? '每周限制' : row.windowDurationMins === 300 ? '5 小时限制' : '额度限制',
    id: String(row.windowDurationMins), resetAt: Number.isFinite(row.resetsAt) ? row.resetsAt * 1000 : null,
    kind: 'limit', basis: 'remaining', pct: 100 - row.usedPercent,
    reset: row.resetsAt ? new Date(row.resetsAt * 1000).toLocaleString('zh-CN') : '',
  }));
  publish(metadata);
  return { ...metadata, updated: Date.now(), missing: !limits.length, limits, quota: [],
    ...(!limits.length ? { detail: 'Codex 未返回可用的额度周期' } : {}) };
}

export async function backendCodexUsage(publish = () => {}, { automatic, batch } = {}) {
  const source = 'codex-app-server/account-rate-limits', provider = 'openai-chatgpt';
  let account;
  const readAccount = () => awaitScopedRead(codexBackend.account());
  try { account = await readAccount(); }
  catch { return normalizeQuota(quotaUnavailable('offline', 'codex_account_unavailable', 'Codex 账号尚未加载'), { source, provider }); }
  const metadata = codexAccountMetadata(account);
  publish(metadata);
  if (!account) return normalizeQuota(quotaUnavailable('not_observed', 'codex_account_unavailable', 'Codex 账号尚未加载'), { source, provider });
  const generation = codexBackend.client.generation, revision = codexBackend.accountRevision;
  let changedAccount;
  const snapshot = await queryAccountQuota({ source, provider, account: account.userId || account.workspaceRouting?.chatgptAccountId ? metadata.account : null, entitlement: metadata.plan, accountScope: 'machine' },
    () => readScope.run(null, () => codexUsageData(account, readAccount, () => codexBackend.client.request('account/rateLimits/read', {}),
      value => { if (value.account !== metadata.account) changedAccount = value; }, () => {
        if (!codexBackend.client.ready || codexBackend.client.generation !== generation)
          throw new Error('Codex 后台额度连接已变化');
        return codexBackend.accountRevision !== revision;
      })), { automatic, batch });
  if (changedAccount || codexBackend.accountRevision !== revision || codexBackend.client.generation !== generation) {
    try { changedAccount ||= codexAccountMetadata(await readAccount()); } catch {}
    if (!changedAccount || changedAccount.account !== metadata.account) {
      publish(changedAccount || { account: '', plan: '' });
      return normalizeQuota(quotaUnavailable('not_observed', 'codex_account_changed', 'Codex 账号已变化，请重新读取额度'),
        { source, provider, account: changedAccount?.account });
    }
    if (codexBackend.client.generation !== generation)
      return normalizeQuota(quotaUnavailable('offline', 'codex_usage_reconnected', 'Codex 额度来源已重新连接'), { source, provider });
  }
  return snapshot;
}

export function publishCodexAccount(session, metadata) {
  session.codexAccount = metadata;
  appPlans.codex = metadata.plan;
  session.emit({ t: 'codexAccount', sel: session.selectionKey(), ...metadata });
}
