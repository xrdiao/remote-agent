import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { openClaudeMetadataQuery } from './sdk.mjs';
import { currentQuota, normalizeQuota, queryAccountQuota, quotaUnavailable } from '../../agent/quota.mjs';

const usageMethod = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET';
const labels = { five_hour: '5 小时额度', seven_day: '每周额度', seven_day_opus: 'Opus 每周额度',
  seven_day_sonnet: 'Sonnet 每周额度', seven_day_oauth_apps: 'OAuth 应用每周额度',
  seven_day_overage_included: '每周额度（含额外用量）', overage: '额外用量' };
const scope = { source: 'claude-sdk/get_usage', provider: 'anthropic', accountScope: 'machine' };
const percent = value => Number.isFinite(value) && value >= 0;
export function claudeQuotaIdentity(info) {
  const entitlement = info?.subscriptionType || null;
  const provider = info?.apiProvider || scope.provider;
  const account = typeof info?.email === 'string' && info.email.trim() && entitlement
    ? createHash('sha256').update(JSON.stringify([info.email.trim().toLowerCase(), info.organization || '', entitlement])).digest('hex') : null;
  return { provider, account, entitlement };
}
const reset = value => typeof value === 'string' ? Date.parse(value) : null;

export function claudeUsageWindows(response) {
  if (!response || typeof response.rate_limits_available !== 'boolean')
    return quotaUnavailable('failed', 'claude_usage_schema', 'Claude SDK 返回了无法识别的额度格式');
  const { rate_limits: windows, subscription_type: plan } = response;
  if (!response.rate_limits_available)
    return quotaUnavailable(plan ? 'not_observed' : 'ineligible', 'claude_usage_unavailable',
      plan ? 'Claude 尚未提供订阅额度' : '此 Claude 凭据未提供订阅额度');
  if (windows != null && (typeof windows !== 'object' || Array.isArray(windows)))
    return quotaUnavailable('failed', 'claude_usage_schema', 'Claude SDK 返回了无法识别的额度周期');
  const limits = [];
  const add = (id, label, pct, resetAt, fields = {}) => {
    if (percent(pct)) limits.push({ id, label, pct, basis: 'used', resetAt, ...fields });
  };
  for (const [id, label] of Object.entries(labels))
    add(id, label, windows?.[id]?.utilization_precise ?? windows?.[id]?.utilization, reset(windows?.[id]?.resets_at));
  for (const row of Array.isArray(windows?.model_scoped) ? windows.model_scoped : []) {
    if (typeof row?.display_name !== 'string' || !row.display_name.trim()) continue;
    const model = row.display_name;
    add('model:' + model, model + ' 每周额度', row.utilization_precise ?? row.utilization, reset(row.resets_at), { model });
  }
  // New servers provide display scopes in limits[], including windows an
  // older SDK declaration did not enumerate.
  for (const row of Array.isArray(windows?.limits) ? windows.limits : []) {
    const model = row?.scope?.model?.display_name;
    const surface = row?.scope?.surface?.display_name;
    const name = model || surface;
    if (row?.kind === 'session' && !limits.some(bucket => bucket.id === 'five_hour'))
      add('five_hour', labels.five_hour, row.percent, reset(row.resets_at));
    if (row?.kind === 'weekly_all' && !limits.some(bucket => bucket.id === 'seven_day'))
      add('seven_day', labels.seven_day, row.percent, reset(row.resets_at));
    if (row?.kind === 'weekly_scoped' && typeof name === 'string' && name.trim() &&
        !limits.some(bucket => bucket.model === name || bucket.label.startsWith(name + ' ')))
      add('scope:' + name, name + ' 每周额度', row.percent, reset(row.resets_at), model ? { model } : {});
  }
  const extra = windows?.extra_usage;
  if (typeof extra?.is_enabled === 'boolean') {
    const amount = value => Number.isFinite(value) && value >= 0 ? value : null;
    const used = amount(extra.used_credits), limit = amount(extra.monthly_limit);
    const currency = typeof extra.currency === 'string' && /^[a-z]{3}$/i.test(extra.currency) ? extra.currency.toUpperCase() : null;
    limits.push({ id: 'extra_usage', label: '额外用量', basis: 'used',
      pct: percent(extra.utilization) ? extra.utilization : null, used, limit, currency,
      unit: 'minor_currency', value: used, ...(Number.isInteger(extra.decimal_places) && extra.decimal_places >= 0 && extra.decimal_places <= 6
        && { decimalPlaces: extra.decimal_places }), state: !extra.is_enabled ? 'disabled'
        : used === null && !percent(extra.utilization) ? 'not_observed' : 'available' });
  }
  return limits.length ? { plan, limits } : quotaUnavailable('not_observed', 'claude_usage_no_windows', 'Claude 尚未返回任何额度周期');
}

export function claudeAccountUsage(rateLimit) {
  const label = labels[rateLimit?.rateLimitType], usage = rateLimit?.utilization;
  if (!label || !percent(usage))
    return { ...quotaUnavailable('not_observed', 'claude_usage_event_missing', 'Claude SDK 尚未返回额度事件'),
      quota: [], limits: [], missing: true };
  const resetAt = rateLimit.resetsAt > 0 ? rateLimit.resetsAt * 1000 : null;
  return { quota: [], limits: [{ id: rateLimit.rateLimitType, label, kind: 'limit', basis: 'used', pct: usage * 100, resetAt,
    reset: resetAt ? new Date(resetAt).toLocaleString('zh-CN') : '' }], updated: rateLimit.observedAt };
}

export async function readClaudeQuota({ automatic, batch, event, runtime = async () => (await import('./state.mjs')).claudeCode.runtime(), cwd = homedir() } = {}) {
  const receivedEvent = identity => identity.account && event?.quotaIdentity?.account === identity.account
    ? normalizeQuota(claudeAccountUsage(event), { ...scope, ...identity, source: 'claude-sdk/rate_limit_event' }) : null;
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), 15_000);
  timeout.unref();
  let metadata;
  try {
    metadata = openClaudeMetadataQuery(await runtime(), { cwd, settingSources: ['user'], abortController });
    const { query } = metadata;
    const identity = claudeQuotaIdentity(typeof query.accountInfo === 'function' ? await query.accountInfo() : null);
    if (typeof query[usageMethod] !== 'function')
      return receivedEvent(identity) || normalizeQuota(quotaUnavailable('unsupported', 'claude_usage_method_unavailable', '当前 Claude SDK 未提供主动额度接口'),
        { ...scope, ...identity, refresh: false });
    const result = await queryAccountQuota({ ...scope, ...identity },
      async () => {
        const raw = await query[usageMethod]({ skipBehaviors: true });
        if (raw?.subscription_type && identity.entitlement && raw.subscription_type !== identity.entitlement)
          return quotaUnavailable('not_observed', 'claude_usage_account_changed', 'Claude 订阅已切换，请重新读取额度');
        return claudeUsageWindows(raw);
      }, { automatic, batch });
    const supplemental = currentQuota(receivedEvent(identity));
    if (supplemental?.buckets.length && ['not_observed', 'failed'].includes(result.state) && !result.buckets.length)
      return { ...supplemental, state: result.state, reason: result.reason, detail: result.detail, lastGood: true };
    if (result.state === 'available' && supplemental?.state === 'available') {
      const extra = supplemental.buckets.filter(bucket => !result.buckets.some(existing => existing.id === bucket.id));
      if (extra.length) return { ...result, buckets: [...result.buckets, ...extra] };
    }
    return result;
  } catch (error) {
    if (/auth|login/i.test(String(error.code || '')))
      return normalizeQuota(quotaUnavailable('not_logged_in', 'claude_usage_auth', 'Claude 尚未登录'), scope);
    return normalizeQuota(quotaUnavailable('offline', 'claude_usage_unreachable', '暂时无法连接 Claude 额度来源'), scope);
  } finally {
    clearTimeout(timeout);
    metadata?.close();
  }
}
