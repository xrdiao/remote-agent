  const readDevinUsage = async (refresh = false) => {
    const { api, UserStatus } = devinAccountServices() || {};
    const auth = api?.auth;
    const unavailable = { missing: true, quota: [], limits: [], detail: 'Devin 桌面未返回账号额度' };
    if (typeof UserStatus?.fromBinary !== 'function' || !auth) return unavailable;
    let confirmed = false, refreshError;
    if (refresh) {
      const stop = auth.onDidChangeUserStatus?.(() => { confirmed = true; });
      try {
        await api.executeCommand('devin.updatePlanInfo');
        if (!confirmed) refreshError = '原生账户未确认额度刷新';
      } catch (error) {
        refreshError = String(error.message || error);
      } finally {
        stop?.();
      }
    }
    // React can still hold the previous account value after the native refresh resolves.
    const binary = auth.getUserStatusBinaryBase64();
    const status = binary && UserStatus.fromBinary(Uint8Array.from(atob(binary), c => c.charCodeAt(0))).planStatus;
    if (!status) return unavailable;
    const info = status.planInfo || {};
    const limits = [['每日额度', status.dailyQuotaRemainingPercent, status.dailyQuotaResetAtUnix, info.hideDailyQuota],
      ['每周额度', status.weeklyQuotaRemainingPercent, status.weeklyQuotaResetAtUnix, info.hideWeeklyQuota]]
      .filter(([, pct, , hidden]) => !hidden && Number.isFinite(pct) && pct >= 0 && pct <= 100)
      .map(([label, pct, reset]) => ({
        label, kind: 'limit', basis: 'remaining', pct,
        reset: Number(reset) ? new Date(Number(reset) * 1000).toLocaleString('zh-CN') : '',
      }));
    return {
      ...unavailable, limits, missing: !limits.length, detail: limits.length ? '' : unavailable.detail, plan: info.planName,
      ...(refresh && confirmed && !refreshError ? { updated: Date.now() } : { cached: true, ...(refreshError ? { refreshError } : {}) }),
      extra: status.overageBalanceMicros == null ? '' : new Intl.NumberFormat('en-US', {
        style: 'currency', currency: 'USD',
      }).format(Number(status.overageBalanceMicros) / 1000000),
    };
  };

  const DEVIN_MODES = ['Code', 'Smart', 'Ask', 'Plan', 'Bypass Permissions'];

  const devinModeChip = () => !devinSurface() ? null : [...document.querySelectorAll('button[aria-haspopup="menu"]')]
    .find(b => vis(b) && b.getBoundingClientRect().y > 120 && DEVIN_MODES.some(label => nativeLabel((b.innerText || '').trim(), label)));

  const devinModeRows = () => [...document.querySelectorAll('[role="menuitem"]')].filter(e => vis(e) && DEVIN_MODES.some(label => nativeLabel((e.innerText || '').trim().split('\n')[0], label)))
    .map(e => {
      const lines = (e.innerText || '').split('\n').map(x => x.trim()).filter(Boolean);
      return { el: e, label: lines[0], desc: lines[1] || '', checked: e.querySelectorAll(':scope > svg').length > 1 };
    });
