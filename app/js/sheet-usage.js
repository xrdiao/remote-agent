/* Context, quota and native performance */

const quotaStates = {
  available: '', not_observed: '暂未取得额度', expired: '额度已过期', failed: '额度刷新失败',
  offline: '额度来源离线', unsupported: '当前来源不支持额度', not_configured: '额度来源未配置',
  not_logged_in: '账号未登录', ineligible: '账号无此额度',
};
const bucketStates = { disabled: '不可用', not_observed: '未上报', expired: '已过期' };
const numericMeter = value => {
  const number = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : null;
};
function quotaSnapshot(message) {
  if (message.accountQuota) return message.accountQuota;
  if (message.loading || !(message.error || 'quota' in message || 'limits' in message || 'bars' in message)) return null;
  const buckets = [...(message.quota || []), ...(message.limits || [])];
  return { ...message, legacy: true, buckets: buckets.length ? buckets : message.bars || [],
    state: message.error || message.refreshError ? 'failed' : message.missing ? 'not_observed' : 'available',
    lastGood: !!message.refreshError, detail: message.detail || message.error || message.refreshError,
    observedAt: message.updated || Date.now(), expiresAt: (message.updated || Date.now()) + 60_000 };
}
function liveQuota(snapshot, now = Date.now()) {
  if (!snapshot) return null;
  const buckets = snapshot.buckets.map(bucket => bucket.resetAt != null && bucket.resetAt <= now
    ? { ...bucket, state: 'expired' } : bucket);
  if (['available', 'failed', 'offline'].includes(snapshot.state) &&
      (snapshot.expiresAt <= now || buckets.length && buckets.every(bucket => bucket.state === 'expired')))
    return { ...snapshot, state: 'expired', lastGood: buckets.length > 0, buckets };
  return { ...snapshot, buckets };
}

function meterFill(pct, basis) {
  if (pct == null) return '';
  const tight = basis === 'remaining' ? pct <= 10 : pct >= 90;
  const warm = basis === 'remaining' ? pct <= 25 : pct >= 75;
  return tight ? 'hot' : warm ? 'warm' : '';
}
const meterPercent = value => numericMeter(value) == null ? null : Math.round(Math.max(0, Math.min(100, value)));
const contextMeterScope = () => quotaKey();
let contextInfo = null, contextMeterOwner = '';
function quotaMeterData(snapshot) {
  return (liveQuota(snapshot)?.buckets || []).filter(b => b?.label && !/^loading\b/i.test(String(b.label)))
    .map(bucket => {
      const native = numericMeter(bucket.pct);
      return { ...bucket, ...(native !== null && { pct: bucket.basis === 'remaining' ? native : Math.max(0, 100 - native), basis: 'remaining' }) };
    });
}
function headlineQuota(bars) {
  const short = bars.find(b => /\b5\s*(?:h\b|hours?\b)|5\s*小时/i.test(b.label));
  const weekly = bars.find(b => /weekly|week\b|每周|周额度/i.test(b.label));
  return [...new Set([short, weekly, ...bars].filter(Boolean))].slice(0, 2);
}
function meterValue(b) {
  if (bucketStates[b?.state] && (b.state !== 'expired' || b.pct == null && b.value == null)) return bucketStates[b.state];
  const pct = numericMeter(b?.pct);
  if (b?.unit === 'minor_currency' && b.currency && numericMeter(b.used) != null) {
    const amount = value => new Intl.NumberFormat('zh-CN', { style: 'currency', currency: b.currency }).format(value / 10 ** (b.decimalPlaces ?? 2));
    return amount(b.used) + (numericMeter(b.limit) == null ? '' : ' / ' + amount(b.limit));
  }
  if (pct != null) return (b.basis === 'remaining' ? '剩余 ' : '已用 ') + Number(pct.toFixed(4)) + '%';
  if (numericMeter(b?.value) != null) return (b.basis === 'remaining' ? '剩余 ' : '') + b.value;
  return typeof b?.value === 'string' && b.value.trim() ? b.value : '未获取';
}
function usageRing(b) {
  const n = meterPercent(b?.pct);
  return `<span class="track usage-ring" aria-hidden="true" style="--pct:${n ?? 0}" data-n="${n ?? ''}">
    <i class="${meterFill(n, b?.basis)}"></i><b>${n ?? '—'}</b></span>`;
}
function quotaStatusText(snapshot) {
  if (!snapshot) return '';
  const state = quotaStates[snapshot.state] || '';
  const timestamp = snapshot.lastGood && snapshot.observedAt ? '上次更新于 ' + new Date(snapshot.observedAt).toLocaleString() : '';
  return [state, timestamp || snapshot.lastGood && '显示上次有效数据', snapshot.detail].filter(Boolean).join(' · ');
}
function quotaResetText(bucket) {
  return bucket.resetAt > 0 ? '重置 ' + new Date(bucket.resetAt).toLocaleString() : bucket.reset || '';
}
function quotaMetersHtml(snapshot, button = false) {
  snapshot = liveQuota(snapshot);
  const meters = headlineQuota(quotaMeterData(snapshot));
  if (!meters.length && !button) return snapshot ? `<span class="hint" title="${esc(quotaStatusText(snapshot))}">${esc(quotaStates[snapshot.state] || '未获取额度')}</span>` : '';
  const tag = button ? 'button' : 'span';
  return (meters.length ? meters : [{ label: '额度' }]).map(bucket => {
    const label = [bucket.label, meters.length && meterValue(bucket), quotaResetText(bucket), quotaStatusText(snapshot)]
      .filter(Boolean).join(' · ');
    const graphic = bucket.pct == null && meters.length ? `<small>${esc(meterValue(bucket))}</small>` : usageRing(bucket);
    return `<${tag} class="meter"${button ? ' type="button"' : ' role="img"'} title="${esc(label)}" aria-label="${esc(label)}">${graphic}</${tag}>`;
  }).join('');
}
function quotaDetailsHtml(snapshot) {
  snapshot = liveQuota(snapshot);
  if (!snapshot) return '';
  const bars = quotaMeterData(snapshot);
  return `${snapshot?.plan ? `<p>方案 · ${esc(snapshot.plan)}</p>` : ''}
    ${bars.map(b => `<p>${esc(b.label)} · ${esc(meterValue(b))}
      ${b.detail ? `<br><span class="hint">${esc(b.detail)}</span>` : ''}
      ${quotaResetText(b) ? `<br><span class="hint">${esc(quotaResetText(b))}</span>` : ''}</p>`).join('')}
    ${quotaStatusText(snapshot) ? `<p class="hint">${esc(quotaStatusText(snapshot))}</p>` : ''}
    ${snapshot?.observedAt && bars.length ? `<p class="hint">额度更新 · ${esc(new Date(snapshot.observedAt).toLocaleString())}</p>` : ''}`;
}
function currentUsageMeters() {
  if (!windowReady) return { context: null, quota: null };
  return { context: contextMeterOwner === contextMeterScope() ? contextInfo : null, quota: cachedQuotaSnapshot(quotaKey()) };
}
const hasCallContext = info => !!info && typeof info === 'object' && 'used' in info && 'limit' in info;
function renderContext(info) {
  const basis = info && typeof info === 'object' ? (info.basis || 'used') : 'used';
  const pct = info == null ? null : typeof info === 'object' ? info.pct : info;
  const n = meterPercent(pct === '' ? null : pct);
  const local = hasCallContext(info);
  contextInfo = local ? { ...info, pct: n, basis } : { pct: n, basis };
  contextMeterOwner = contextMeterScope();
  $('meterCtxPct').textContent = n ?? '—';
  const fill = $('meterCtxFill');
  fill.parentElement.style.setProperty('--pct', n ?? 0);
  fill.parentElement.dataset.n = n ?? '';
  fill.className = meterFill(n, basis);
  $('meterCtx').title = ['上下文', local && info.updated ? '上次调用' : '', meterValue(contextInfo)].filter(Boolean).join(' · ');
  $('meterCtx').setAttribute('aria-label', $('meterCtx').title);
  renderPerfChip(lastChat?.performance);
  document.dispatchEvent(new Event('usage-state'));
}
/* ---------- native performance (footer) ---------- */
let _perfOpen = false, perfSample = null;
const PERF_WINDOW_MS = 3000;
function fmtTokPerSec(tokS) {
  if (tokS == null) return '—';
  return tokS >= 1000 ? (tokS / 1000).toFixed(1).replace(/\.?0$/, '') + ' kt/s' : Math.round(tokS) + ' tok/s';
}
function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}
function fmtTok(n) {
  if (n == null) return '—';
  return n >= 1000 ? (n / 1000).toFixed(1).replace(/\.?0$/, '') + 'k' : String(n);
}
function buildPerfPanel(panel, info) {
  const row = (label, val) => '<div class="perf-row"><span class="perf-key">' + label + '</span><span class="perf-val">' + esc(val) + '</span></div>';
  const tokens = info.tokens;
  const cacheRate = agentFlag(info.source, 'usage', 'showCacheRate') && Number.isFinite(tokens?.input) && tokens.input > 0
    && Number.isFinite(tokens.cacheRead) ? Math.round(tokens.cacheRead / tokens.input * 1000) / 10 : info.cacheRate;
  const token = value => value == null ? info.busy ? '待返回' : '—' : fmtTok(value);
  panel.innerHTML = row(info.label, info.speed) + (info.interval ? row('统计区间', fmtDuration(info.intervalMs)) : '')
    + row('耗时', fmtDuration(info.durationMs))
    + row('输入 token', token(tokens?.input)) + row('输出 token', token(tokens?.output))
    + row('推理 token', token(tokens?.reasoning)) + row('缓存读取 token', token(tokens?.cacheRead)) + row('缓存写入 token', token(tokens?.cacheWrite))
    + row('缓存命中率', cacheRate == null ? info.busy ? '待返回' : '—' : cacheRate + '%')
    + row('模型', info.model || '—');
}
function renderPerfChip(info) {
  const chip = $('perfChip'), panel = $('perfPanel');
  if (!info) { _perfOpen = false; perfSample = null; chip.hidden = true; panel.hidden = true; return; }
  const key = JSON.stringify([contextMeterScope(), info.source, info.runId, info.usageId, info.model, info.unit]);
  const now = performance.now(), counter = info.counter ?? null;
  const codexInterval = agentFlag(info.source, 'usage', 'deriveTokenIntervals') && info.unit === 'tokens';
  if (perfSample?.key !== key) {
    _perfOpen = false;
    perfSample = { key, counter, baseline: counter, at: now, rate: null, intervalMs: null };
  } else if (counter == null || perfSample.counter == null || counter < perfSample.counter) {
    Object.assign(perfSample, { counter, baseline: counter, at: now, rate: null, intervalMs: null });
  } else if (codexInterval) {
    if (counter !== perfSample.counter) {
      const elapsed = now - perfSample.at;
      perfSample.rate = elapsed > 0 ? (counter - perfSample.counter) / (elapsed / 1000) : null;
      perfSample.intervalMs = elapsed > 0 ? elapsed : null;
      perfSample.counter = counter;
      perfSample.at = now;
    }
  } else {
    perfSample.counter = counter;
    const windows = Math.floor((now - perfSample.at) / PERF_WINDOW_MS);
    if (windows && info.busy) {
      const difference = perfSample.counter - perfSample.baseline;
      perfSample.rate = windows === 1 && difference > 0 ? difference / (PERF_WINDOW_MS / 1000) : null;
      perfSample.at += windows * PERF_WINDOW_MS;
      perfSample.baseline = perfSample.counter;
    }
  }
  const interval = info.unit === 'tokens' && (agentFlag(info.source, 'usage', 'deriveTokenIntervals') || info.rate == null);
  const rate = interval ? perfSample.rate : info.rate;
  const label = info.unit === 'characters' ? '实时字符速度' : codexInterval ? '更新区间平均速度' : interval ? '3 秒估算速度'
    : Object.hasOwn(info, 'usageId') ? '轮次平均' : '本次平均';
  const speed = rate == null ? info.busy ? codexInterval ? '待更新' : '统计中' : '—' : info.unit === 'characters' ? Math.round(rate) + ' 字符/秒' : fmtTokPerSec(rate);
  const startedAt = info.startedAt || lastChat?.generation?.start;
  const durationMs = info.busy && startedAt ? Math.max(0, Date.now() - startedAt) : info.durationMs;
  chip.textContent = speed;
  chip.title = label;
  chip.setAttribute('aria-label', label + ' · ' + speed);
  chip.hidden = false;
  buildPerfPanel(panel, { ...info, label, speed, interval, intervalMs: codexInterval ? perfSample.intervalMs : PERF_WINDOW_MS, durationMs });
  panel.hidden = !_perfOpen;
}
const quotaCache = new Map();
const quotaKey = (computer = currentComputer()?.id || '', selection = viewSel) => [computer, selection].join('|');
const cachedQuotaSnapshot = key => liveQuota(quotaCache.get(key));
let quotaExpiryTimer;
function quotaChanged() {
  if (quotaExpiryTimer != null) clearTimeout(quotaExpiryTimer);
  const now = Date.now();
  let next = Infinity;
  for (const value of quotaCache.values()) {
    if (!value.buckets.length || value.expiresAt <= now) continue;
    next = Math.min(next, value.expiresAt, ...value.buckets.map(row => row.resetAt).filter(at => at > now));
  }
  if (Number.isFinite(next)) quotaExpiryTimer = setTimeout(quotaChanged, Math.max(1, next - now));
  paintQuotaMeters();
  document.dispatchEvent(new Event('usage-state'));
}
function rememberQuota(key, message, epoch) {
  let snapshot = quotaSnapshot(message);
  if (!snapshot) return false;
  const previous = quotaCache.get(key);
  if (previous && previous.epoch === snapshot.epoch && previous.connection === epoch &&
      (Number.isFinite(snapshot.revision) && snapshot.revision < previous.revision
       || snapshot.legacy && snapshot.observedAt < previous.observedAt)) return false;
  const conflicting = previous && (previous.account && snapshot.account && previous.account !== snapshot.account ||
    previous.provider && snapshot.provider && previous.provider !== snapshot.provider ||
    previous.entitlement && snapshot.entitlement && previous.entitlement !== snapshot.entitlement);
  if (previous?.buckets.length && !snapshot.buckets.length && !conflicting &&
      ['not_observed', 'expired', 'failed', 'offline'].includes(snapshot.state) &&
      !/account_changed|credential_changed|provider_changed/.test(snapshot.reason || '')) {
    snapshot = { ...snapshot, state: 'expired', buckets: previous.buckets,
      source: previous.source, provider: previous.provider, account: previous.account, entitlement: previous.entitlement,
      accountScope: previous.accountScope, observedAt: previous.observedAt,
      expiresAt: Math.min(previous.expiresAt, Date.now()), lastGood: true };
  }
  if (quotaCache.size >= 256 && !quotaCache.has(key)) quotaCache.delete(quotaCache.keys().next().value);
  if (snapshot.accountScope === 'machine') {
    const computer = key.split('|', 1)[0];
    for (const [otherKey, other] of quotaCache) {
      if (!otherKey.startsWith(computer + '|') || other.source !== snapshot.source || other.provider !== snapshot.provider ||
          other.connection === epoch && other.epoch === snapshot.epoch && other.revision > snapshot.revision) continue;
      if (other.account !== snapshot.account || other.entitlement !== snapshot.entitlement) quotaCache.delete(otherKey);
      else if (other.account) quotaCache.set(otherKey, { ...snapshot, connection: epoch });
    }
  }
  quotaCache.set(key, { ...snapshot, connection: epoch });
  quotaChanged();
  return true;
}
function invalidateQuotaAccount(computer, sel, account) {
  const key = quotaKey(computer, sel), prior = quotaCache.get(key);
  if (!prior || prior.account === account) return;
  for (const [scope, snapshot] of quotaCache) {
    if (scope === key || prior.account && scope.startsWith(computer + '|') &&
        snapshot.source === prior.source && snapshot.provider === prior.provider && snapshot.account === prior.account)
      quotaCache.delete(scope);
  }
  quotaChanged();
}
function resetQuotaMeters() {
  paintQuotaMeters(null);
}
function paintQuotaMeters(snapshot = cachedQuotaSnapshot(quotaKey())) {
  const host = $('quotaMeters');
  host.title = quotaStatusText(snapshot);
  host.innerHTML = quotaMetersHtml(snapshot, true);
  host.querySelectorAll('button').forEach(button => button.onclick = showUsageDetails);
  $('quotaStatus').textContent = quotaStatusText(snapshot);
}
document.addEventListener('composer-state', () => {
  if (windowReady) return;
  renderContext(null);
  resetQuotaMeters();
});
function renderQuota(message, epoch) {
  if ('context' in message) renderContext(message.context);
  if (hasCallContext(message.context) && !message.automatic) finishPending(['正在读取上下文…']);
  if (!rememberQuota(quotaKey(), message, epoch)) return;
  const snapshot = cachedQuotaSnapshot(quotaKey());
  if (!message.automatic && snapshot?.state === 'failed') status(quotaStatusText(snapshot), false);
}
$('meterCtx').onclick = showUsageDetails;
function showUsageDetails() {
  const context = contextMeterOwner === contextMeterScope() ? contextInfo : null;
  const quota = cachedQuotaSnapshot(quotaKey());
  const local = hasCallContext(context), bars = quotaMeterData(quota);
  const model = context?.model || lastChat?.model || '';
  const contextUpdatedAt = context?.updated, quotaUpdatedAt = quota?.observedAt;
  const timestamp = Math.max(contextUpdatedAt || 0, quotaUpdatedAt || 0);
  const updated = timestamp ? new Date(timestamp).toLocaleString() : '';
  const display = head => `<div class="usage-summary-item">${usageRing(head)}<span>${esc(I18N.tr(head.label))}</span></div>`;
  const summary = [{ ...context, label: '上下文' }, ...headlineQuota(bars)];
  const ctxRows = local ? `<p>${esc(String(context.used ?? '尚未统计'))} / ${esc(String(context.limit ?? '未获取'))} tokens</p>
    ${contextUpdatedAt ? `<p>上次调用 · ${esc(new Date(contextUpdatedAt).toLocaleString())}</p>` : ''}
    <p class="hint">显示最近一次有效模型调用的 token 用量；生成期间保留上次调用数据。</p>
    ${context.nativeCostUsd == null ? '' : `<p>SDK 累计用量估算 · USD ${esc(String(context.nativeCostUsd))}</p>`}
    ${context.nativeRateLimit ? `<p>Claude 原生额度状态 · ${esc(context.nativeRateLimit.status || '')}</p>` : ''}`
    : `<p>${esc(meterValue(context))}</p><p class="hint">上下文表示当前会话的上下文容量使用情况，与账号额度分别统计。</p>`;
  openSheet('usage', `<h3>${I18N.tr('上下文与额度')}</h3><div class="usage-summary">${summary.map(display).join('')}</div>
    <div class="usage-meta">${model ? `<p>${I18N.tr('模型')} · ${esc(model)}</p>` : ''}
      ${updated ? `<p>${I18N.tr('最近更新')} · ${esc(updated)}${quota?.lastGood ? ' · 缓存额度' : ''}</p>` : ''}</div>
    <div class="usage-breakdown"><section><h4>上下文</h4>${ctxRows}</section>
      <section><h4>额度</h4>${quotaDetailsHtml(quota) || '<p>未获取额度数据</p>'}</section></div>
    ${(quota?.refresh ?? supportsCapability('usage')) ? `<button id="refreshUsage" class="opt" type="button">${I18N.tr('刷新数据')}</button>` : ''}`);
  if ($('refreshUsage')) $('refreshUsage').onclick = () => { closeSheet(); status(local ? '正在读取上下文…' : '正在读取额度…'); send({ t: 'usage' }); };
}

function closePerfPanel() {
  _perfOpen = false;
  $('perfPanel').hidden = true;
}
function togglePerfPanel() {
  _perfOpen = !_perfOpen;
  $('perfPanel').hidden = !_perfOpen;
}
$('perfChip').addEventListener('click', togglePerfPanel);
document.addEventListener('pointerdown', e => {
  if (_perfOpen && !e.target.closest('#perfPanel, #perfChip')) closePerfPanel();
});
