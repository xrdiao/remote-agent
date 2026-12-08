import { cdpRead } from '../cdp.mjs';
import { runAdapterMethod } from '../apps/index.mjs';
// 菜单：模型/参数/设置/额度
import { appPlans } from './primitives.mjs';
import { normalizeQuota, quotaPayload, quotaUnavailable } from './quota.mjs';
import { ConversationRef, isBackendBinding } from '../session/binding.mjs';

export const methods = {
  showUsage(automatic = false) {
    if (this.app === 'fusion') return this.fusionUsage({ automatic });
    if (this.usageRead?.sel === this.sel) {
      if (!automatic) this.usageRead.manual = true;
      return this.usageRead.promise;
    }
    const request = { sel: this.sel, manual: !automatic };
    this.usageRead = request;
    request.promise = this.fetchUsage(request).finally(() => {
      if (this.usageRead === request) this.usageRead = null;
    });
    return request.promise;
  },
  async fetchUsage(request) {
    const automatic = !request.manual;
    const binding = ConversationRef.capture(this), { cdp, sel, key: selection, app } = binding;
    const native = isBackendBinding(binding);
    const current = () => binding.isCurrent(this) && (native
      ? this.connectionView.matchesDelivery() && !cdpRead.getStore()?.aborted && !this.switchingThread
      : this.liveRead(cdp, sel));
    if (!current()) return;
    let context;
    try { context = await runAdapterMethod(this, 'usageContext'); }
    catch { context = undefined; }
    if (context !== undefined && current()) this.emit({ t: 'usage', sel: selection, context, automatic: true });
    if (!current()) return;
    try {
      const account = await runAdapterMethod(this, 'accountUsage', request, automatic);
      if (!current() || !account) return;
      if (account.plan) appPlans[app] = account.plan;
      this.emit({ t: 'usage', sel: selection, automatic: !request.manual, ...quotaPayload(account) });
    } catch {
      if (!current()) return;
      const detail = !native && !this.cdp ? '电脑连接已断开' : '读取原生额度失败';
      const account = normalizeQuota(quotaUnavailable(!native && !this.cdp ? 'offline' : 'failed', 'quota_query_failed', detail),
        { source: app });
      this.emit({ t: 'usage', sel: selection, automatic: !request.manual, ...quotaPayload(account) });
    }
  },
};
