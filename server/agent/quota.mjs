import { randomUUID } from 'node:crypto';

const ttl = 60_000;
const validStates = new Set(['available', 'not_observed', 'expired', 'failed', 'offline',
  'unsupported', 'not_configured', 'not_logged_in', 'ineligible']);
const epoch = randomUUID();
let revision = 0;
const accounts = new Map();

export function quotaUnavailable(state, reason, detail) {
  return { state, reason, detail };
}

export function normalizeQuota(raw = {}, { source, provider, account, entitlement, accountScope = 'binding', refresh = true, now = Date.now() } = {}) {
  const reported = [...(Array.isArray(raw.quota) ? raw.quota : []), ...(Array.isArray(raw.limits) ? raw.limits : [])];
  const buckets = (reported.length ? reported : Array.isArray(raw.bars) ? raw.bars : []).flatMap((row, index) => {
    if (typeof row?.label !== 'string' || !row.label.trim()) return [];
    const pct = typeof row.pct === 'number' && Number.isFinite(row.pct) && row.pct >= 0 ? row.pct : null;
    const value = typeof row.value === 'number' && Number.isFinite(row.value) && row.value >= 0
      || typeof row.value === 'string' && row.value.trim() ? row.value : null;
    const state = ['disabled', 'not_observed', 'expired'].includes(row.state) ? row.state : 'available';
    if (pct === null && value === null && state === 'available') return [];
    return [{ id: row.id || String(index), label: row.label, pct, value, basis: row.basis || 'used',
      unit: row.unit || (pct !== null ? 'percent' : value !== null ? 'count' : null),
      ...(row.detail && { detail: row.detail }), ...(row.reset && { reset: row.reset }),
      ...(row.model && { model: row.model }), ...(row.currency && { currency: row.currency }),
      ...(Number.isInteger(row.decimalPlaces) && { decimalPlaces: row.decimalPlaces }),
      ...(Number.isFinite(row.limit) && { limit: row.limit }),
      ...(Number.isFinite(row.used) && { used: row.used }),
      resetAt: Number.isFinite(row.resetAt) ? row.resetAt : null, state }];
  });
  const timestamp = raw.observedAt ?? raw.updated;
  const observedAt = Number.isFinite(timestamp) ? Math.min(now, timestamp) : now;
  const expiresAt = Number.isFinite(raw.expiresAt) ? raw.expiresAt : observedAt + ttl;
  const state = validStates.has(raw.state) ? raw.state : raw.error ? 'failed'
    : raw.missing || !buckets.length ? 'not_observed' : 'available';
  return { epoch, revision: ++revision, source: source || raw.source || '', provider: provider || raw.provider || '',
    account: account || raw.account || null, entitlement: entitlement || raw.entitlement || null,
    accountScope,
    refresh: raw.refresh ?? refresh, observedAt, expiresAt, state, reason: raw.reason || null,
    detail: raw.detail || null, plan: raw.plan || null, buckets };
}

export function currentQuota(snapshot, now = Date.now()) {
  if (!snapshot || !['available', 'failed', 'offline'].includes(snapshot.state)) return snapshot;
  const buckets = snapshot.buckets.map(bucket => bucket.resetAt !== null && bucket.resetAt <= now
    ? { ...bucket, pct: null, value: null, state: 'expired' } : bucket);
  return snapshot.expiresAt <= now || buckets.length > 0 && buckets.every(bucket => bucket.state === 'expired')
    ? { ...snapshot, state: 'expired', lastGood: false, buckets: [] } : { ...snapshot, buckets };
}

// The driver must establish the account before calling this function. Unknown
// accounts are read directly and can never contribute last-good cache entries.
export async function queryAccountQuota(scope, read, { automatic = false, now = Date.now, batch } = {}) {
  const fetchQuota = async () => {
    try { return normalizeQuota(await read(), { ...scope, now: now() }); }
    catch { return normalizeQuota(quotaUnavailable('failed', 'quota_query_failed', '读取原生额度失败'), { ...scope, now: now() }); }
  };
  if (!scope.account) return currentQuota(await fetchQuota(), now());
  const key = JSON.stringify([scope.source, scope.provider, scope.account, scope.entitlement]);
  if (batch) {
    if (!batch.has(key)) batch.set(key, queryAccountQuota(scope, read, { automatic, now }));
    return batch.get(key);
  }
  let entry = accounts.get(key);
  if (!entry) {
    if (accounts.size >= 128) accounts.delete(accounts.keys().next().value);
    accounts.set(key, entry = {});
  }
  if (entry.pending) return entry.pending;
  const current = currentQuota(entry.snapshot, now());
  if (automatic && current?.state === 'available' && current.expiresAt > now()) return { ...current, cached: true };
  entry.pending = fetchQuota().then(snapshot => {
    const latest = entry.snapshot;
    if (snapshot.state === 'available' && latest?.state === 'available' && snapshot.observedAt < latest.observedAt)
      return currentQuota(latest, now());
    const good = currentQuota(entry.good, now());
    if (snapshot.state === 'available') entry.good = snapshot;
    else if (!['failed', 'offline'].includes(snapshot.state)) entry.good = null;
    if (scope.entitlement && ['failed', 'offline'].includes(snapshot.state) && good?.state === 'available')
      snapshot = { ...snapshot, buckets: good.buckets, observedAt: good.observedAt, expiresAt: good.expiresAt, lastGood: true };
    entry.snapshot = snapshot;
    return currentQuota(snapshot, now());
  }).finally(() => { entry.pending = null; });
  return entry.pending;
}

export function quotaPayload(accountQuota) {
  if (!accountQuota) return {};
  return { accountQuota, updated: accountQuota.observedAt, quota: [], limits: accountQuota.buckets,
    missing: !accountQuota.buckets.length, ...(accountQuota.cached && { cached: true }), ...(accountQuota.plan && { plan: accountQuota.plan }),
    ...(accountQuota.reason && { reason: accountQuota.reason }), ...(accountQuota.detail && { detail: accountQuota.detail }) };
}
