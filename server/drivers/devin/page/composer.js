  const readDevinStatusbarQuota = () => {
    const item = doc.getElementById('codeium.windsurf.settings.planInfo');
    const label = item?.getAttribute('aria-label') || item?.getAttribute('title') || '';
    const windows = { daily: '每日额度', weekly: '每周额度', '5-hour': '5 小时额度' };
    const limits = [...label.matchAll(/(daily|weekly|5[\s-]+hour)\s*:\s*(\d+(?:\.\d+)?)%\s+quota\s+(used|remaining)\b/gi)]
      .flatMap(([_, time, value, direction]) => {
        const window = time.toLowerCase().replace(/\s+/, '-'), pct = Number(value);
        return pct <= 100 ? [{ id: window, label: windows[window], kind: 'limit', pct,
          basis: direction.toLowerCase() }] : [];
      });
    if (!limits.length) return null;
    const plan = label.includes(',') ? label.split(',', 1)[0].trim() : '';
    return { quota: [], limits, updated: Date.now(), plan, cached: true, source: 'devin-desktop/statusbar',
      detail: 'Devin Desktop 原生状态栏，未核实账号' };
  };

  const readDevinUsage = async (refresh = false) => {
    const { api, UserStatus } = devinAccountServices() || {};
    const auth = api?.auth;
    const unavailable = { missing: true, quota: [], limits: [], detail: 'Devin 桌面未返回账号额度' };
    if (typeof UserStatus?.fromBinary !== 'function' || typeof auth?.getUserStatusBinaryBase64 !== 'function')
      return readDevinStatusbarQuota() || unavailable;
    let confirmed = false, refreshError;
    if (refresh) {
      const stop = auth.onDidChangeUserStatus?.(() => { confirmed = true; });
      try {
        await api.executeCommand('devin.updatePlanInfo');
        if (!confirmed) refreshError = '原生账户未确认额度刷新';
      } catch (error) {
        refreshError = '原生账户额度刷新失败';
      } finally {
        stop?.();
      }
    }
    // React can still hold the previous account value after the native refresh resolves.
    const binary = auth.getUserStatusBinaryBase64();
    const userStatus = binary && UserStatus.fromBinary(Uint8Array.from(atob(binary), c => c.charCodeAt(0)));
    const status = userStatus?.planStatus;
    if (!status) return readDevinStatusbarQuota() || unavailable;
    const info = status.planInfo || {};
    const limits = [['每日额度', status.dailyQuotaRemainingPercent, status.dailyQuotaResetAtUnix, info.hideDailyQuota],
      ['每周额度', status.weeklyQuotaRemainingPercent, status.weeklyQuotaResetAtUnix, info.hideWeeklyQuota]]
      .filter(([, pct, , hidden]) => !hidden && Number.isFinite(pct) && pct >= 0 && pct <= 100)
      .map(([label, pct, reset]) => ({
        label, kind: 'limit', basis: 'remaining', pct, resetAt: Number(reset) > 0 ? Number(reset) * 1000 : null,
        reset: Number(reset) ? new Date(Number(reset) * 1000).toLocaleString('zh-CN') : '',
      }));
    if (!limits.length) {
      const statusbar = readDevinStatusbarQuota();
      if (statusbar) return statusbar;
    }
    return {
      ...unavailable, identity: { userId: userStatus.userId, teamId: userStatus.teamId, plan: info.planName },
      limits, missing: !limits.length, detail: limits.length ? '' : unavailable.detail, plan: info.planName,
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
