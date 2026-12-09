import { readScope } from '../read-scope.mjs';
import { ConversationRef } from '../session/binding.mjs';
import { normalizeQuota, quotaPayload, quotaUnavailable } from './quota.mjs';

const inFlight = new WeakMap();

export async function publishSelectedQuota(view, message, { context, read }) {
  const binding = ConversationRef.capture(view);
  if (message.sel && message.sel !== binding.key) return;
  const live = () => binding.isCurrent(view) && !readScope.getStore()?.aborted;
  if (!live()) return;
  const prior = inFlight.get(view);
  if (message.automatic && prior?.binding.isCurrent(view)) return prior.pending;
  const request = { binding };
  inFlight.set(view, request);
  request.pending = (async () => {
    if (context !== undefined) view.emit({ t: 'usage', sel: binding.key, context, automatic: true });
    let snapshot;
    try { snapshot = await read(binding); }
    catch {
      snapshot = normalizeQuota(quotaUnavailable('failed', 'quota_query_failed', '读取原生额度失败'), { source: binding.app });
    }
    if (live() && inFlight.get(view) === request && snapshot)
      view.emit({ t: 'usage', sel: binding.key, automatic: message.automatic === true, ...quotaPayload(snapshot) });
  })().finally(() => { if (inFlight.get(view) === request) inFlight.delete(view); });
  return request.pending;
}
