/* Context, quota and native performance */

function fusionUsageBars(m) {
  return [...(m.quota || []), ...(m.limits || []), ...((m.quota || m.limits) ? [] : (m.bars || []))].map(b => {
    if (b.pct == null || b.pct === '' || !Number.isFinite(Number(b.pct))) return b;
    const n = b.basis === 'remaining' ? Number(b.pct) : 100 - Number(b.pct);
    return { ...b, basis: 'remaining', pct: Number(Math.max(0, Math.min(100, n)).toFixed(2)) };
  });
}

function meterFill(pct, basis) {
  if (pct == null) return '';
  const tight = basis === 'remaining' ? pct <= 10 : pct >= 90;
  const warm = basis === 'remaining' ? pct <= 25 : pct >= 75;
  return tight ? 'hot' : warm ? 'warm' : '';
}
const meterPercent = pct => pct == null || pct === '' || !Number.isFinite(Number(pct))
  ? null : Math.round(Math.max(0, Math.min(100, Number(pct))));
const contextMeterScope = () => [currentComputer()?.id || '', viewSel].join('|');
let contextInfo = null, quotaInfo = null;
let contextMeterOwner = '', quotaMeterOwner = '';
function quotaMeterData(m = {}) {
  return fusionUsageBars(m).filter(b => b?.label && !/^loading\b/i.test(String(b.label)))
    .map(b => ({ ...b, pct: meterPercent(b.pct), basis: b.basis || 'used' }));
}
function headlineQuota(bars) {
  const short = bars.find(b => /\b5\s*(?:h\b|hours?\b)|5\s*小时/i.test(b.label));
  const weekly = bars.find(b => /weekly|week\b|每周|周额度/i.test(b.label));
  return [...new Set([short, weekly, ...bars].filter(Boolean))].slice(0, 2);
}
function meterValue(b) {
  const pct = meterPercent(b?.pct);
  return pct == null ? String(b?.value ?? '未获取') : (b.basis === 'remaining' ? '剩余 ' : '已用 ') + pct + '%';
}
function usageRing(b) {
  const n = b?.pct ?? null;
  return `<span class="track usage-ring" aria-hidden="true" style="--pct:${n ?? 0}" data-n="${n ?? ''}">
    <i class="${meterFill(n, b?.basis)}"></i><b>${n ?? '—'}</b></span>`;
}
function currentUsageMeters() {
  if (!windowReady) return { context: null, quota: [] };
  return { context: contextMeterOwner === contextMeterScope() ? contextInfo : null,
    quota: quotaInfo && quotaMeterOwner === quotaKey() && !quotaInfo.missing ? quotaMeterData(quotaInfo) : [] };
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
  const cacheRate = info.source === 'codex' && Number.isFinite(tokens?.input) && tokens.input > 0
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
  const codexInterval = info.source === 'codex' && info.unit === 'tokens';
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
  const interval = info.unit === 'tokens' && (info.source === 'codex' || info.rate == null);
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
const quotaKey = (computer = currentComputer()?.id || '', selection = viewSel) => [computer, ...selection.split('|').slice(0, 2)].join('|');
function cachedQuotaMeters(key) {
  const cached = quotaCache.get(key);
  return cached && !cached.missing ? quotaMeterData(cached) : [];
}
document.addEventListener('composer-state', () => {
  if (windowReady) return;
  renderContext(null);
  renderQuota({ missing: true, quota: [], limits: [] });
});
function renderQuota(m) {
  if ('context' in m) renderContext(m.context);
  if (hasCallContext(m.context) && !m.automatic) finishPending(['正在读取上下文…']);
  if (m.error) { renderQuota({ missing: true, quota: [], limits: [], detail: m.detail || m.error }); $('quotaStatus').textContent = m.error; $('quotaStatus').title = m.detail || m.error; if (!m.automatic) status('额度刷新失败：' + m.error, false); return; }
  if (!m.cached || m.updated > (quotaCache.get(quotaKey())?.updated || 0)) $('quotaStatus').textContent = '';
  if (m.refreshError) { $('quotaStatus').textContent = '刷新失败，显示桌面缓存'; $('quotaStatus').title = m.refreshError; }

  if (m.loading) return;
  if (!('quota' in m) && !('limits' in m) && !('bars' in m)) {
    return;
  }
  quotaInfo = m;
  quotaMeterOwner = quotaKey();
  if (!m.missing && !m.loading) quotaCache.set(quotaKey(), m);
  const bars = quotaMeterData(m);
  document.dispatchEvent(new Event('usage-state'));
  const host = $('quotaMeters'), meters = m.missing ? [] : headlineQuota(bars);
  const when = m.updated ? new Date(m.updated).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  const reset = [...new Set(bars.map(b => b.reset).filter(Boolean))].join(' · ') || (m.lines || []).find(l => /reset/i.test(l)) || '';
  host.title = [m.detail || (!meters.length ? '没有额度数据' : reset), when ? `更新于 ${when}` : ''].filter(Boolean).join(' · ');
  host.innerHTML = (meters.length ? meters : [{ label: '额度' }]).map(b => {
    const label = [b.label, meters.length ? meterValue(b) : m.detail || meterValue(b), b.reset].filter(Boolean).join(' · ');
    return `<button class="meter" type="button" title="${esc(label)}" aria-label="${esc(label)}">${usageRing(b)}</button>`;
  }).join('');
  host.querySelectorAll('button').forEach(btn => btn.onclick = showUsageDetails);
}
$('meterCtx').onclick = showUsageDetails;
function showUsageDetails() {
  const context = contextMeterOwner === contextMeterScope() ? contextInfo : null;
  const quota = quotaMeterOwner === quotaKey() ? quotaInfo || {} : {};
  const local = hasCallContext(context), bars = quotaMeterData(quota);
  const model = context?.model || lastChat?.model || '';
  const contextUpdatedAt = context?.updated, quotaUpdatedAt = quota.updated;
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
  const quotaRows = bars.map(b => `<p>${esc(b.label)} · ${esc(meterValue(b))}
    ${b.detail ? `<br><span class="hint">${esc(b.detail)}</span>` : ''}${b.reset ? `<br><span class="hint">${esc(b.reset)}</span>` : ''}</p>`).join('');
  openSheet('usage', `<h3>${I18N.tr('上下文与额度')}</h3><div class="usage-summary">${summary.map(display).join('')}</div>
    <div class="usage-meta">${model ? `<p>${I18N.tr('模型')} · ${esc(model)}</p>` : ''}
      ${updated ? `<p>${I18N.tr('最近更新')} · ${esc(updated)}${quota.cached ? ' · 缓存额度' : ''}</p>` : ''}</div>
    <div class="usage-breakdown"><section><h4>上下文</h4>${ctxRows}</section>
      <section><h4>额度</h4>${quota.plan ? `<p>方案 · ${esc(quota.plan)}</p>` : ''}
      ${quotaRows || `<p>${esc(quota.detail || '未获取额度数据')}</p>`}
      ${quotaUpdatedAt ? `<p class="hint">额度更新 · ${esc(new Date(quotaUpdatedAt).toLocaleString())}</p>` : ''}
      ${quota.extra ? `<p>额外用量余额 · ${esc(quota.extra)}</p>` : ''}
      ${$('quotaStatus').textContent ? `<p class="hint">${esc($('quotaStatus').textContent)}</p>` : ''}</section></div>
    ${supportsCapability('usage') ? `<button id="refreshUsage" class="opt" type="button">${I18N.tr('刷新数据')}</button>` : ''}`);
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
