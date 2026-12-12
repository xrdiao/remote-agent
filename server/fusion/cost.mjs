import crypto from 'node:crypto';
import { fusionProviders } from '../agents/registry-access.mjs';
import { nativeSettingChoice, nativeSettingValue } from '../agent/setting-feedback.mjs';
import { FusionControlError, MODEL_PAGE_LIMIT, validateModelQuery } from './contract.mjs';
export { modelQuery } from './contract.mjs';

export const FUSION_TIERS = {
  economy: '省钱：满足验收，优先降低包含规划、评审、上下文传递和返工的预计总成本。',
  balanced: '均衡：比较预计总成本、完成时间、质量与返工风险。',
  performance: '性能：优先质量和交付时间，说明额外开销的收益。',
};

const effortItem = effort => typeof effort === 'string' ? { id: effort, label: effort } : effort;
const effortValue = item => item.value ?? nativeSettingValue(item);

export function nativeCostSnapshot(app, models, usage, origin = {}, at = Date.now()) {
  const candidates = models.filter(item => item.id).map(item => ({ model: item.id, label: item.label,
    family: item.family || '', efforts: item.efforts || [], ...(item.isDefault && { isDefault: true }),
    ...(item.defaultEffort && { defaultEffort: item.defaultEffort }), pricing: item.pricing || null, source: item.source || '原生模型菜单',
    amount: 'unknown', basis: item.pricing ? '保留原生报价与单位' : '金额未知；只能作相对成本估计' }));
  return { id: crypto.randomUUID(), app, at, origin, source: '当前桌面原生候选／账号资料',
    basis: '原生单位；账号整体用量不能归因为单个任务账单', models: candidates,
    usage, available: candidates.length > 0 };
}

export function fusionModelView(controller, app, query = {}) {
  validateModelQuery(query, app);
  const current = controller.capabilities.filter((snapshot, index, all) => (app === 'all' || snapshot.app === app)
    && (query.snapshotIds ? query.snapshotIds.includes(snapshot.id) : all.findIndex(row => row.app === snapshot.app) === index));
  if (query.snapshotIds && current.length !== query.snapshotIds.length)
    throw new FusionControlError('模型快照不属于所选软件', 'query.snapshotIds', '使用原生快照 ID', { action: 'list_models', app });
  const snapshotIds = current.map(row => row.id);
  const models = current.flatMap(snapshot => snapshot.models.map(model => ({
    app: snapshot.app, model: model.model, label: model.label, snapshotId: snapshot.id,
    efforts: model.efforts.map(effortItem).map(effortValue), pricing: model.pricing,
  })));
  if (query.view === 'profile') {
    const model = models.find(row => row.model === query.model);
    if (!model) throw new FusionControlError('型号不属于所选原生目录', 'query.model', '使用原生型号', { action: 'list_models', app });
    return model;
  }
  const offset = query.offset ?? 0, limit = query.limit ?? MODEL_PAGE_LIMIT;
  if (offset > models.length) throw new FusionControlError('模型索引 offset 超出范围', 'query.offset',
    { min: 0, max: models.length }, { action: 'list_models', app });
  const end = Math.min(models.length, offset + limit);
  return { app, snapshotIds, available: current.some(row => row.available), total: models.length, offset,
    models: models.slice(offset, end), nextOffset: end < models.length ? end : null,
    ...(end < models.length && { read: { action: 'list_models', app, query: { snapshotIds, offset: end, limit } } }),
  };
}
export function validateExecution(controller, execution, providers = fusionProviders, role = 'worker') {
  const provider = providers.get(execution?.app);
  if (!provider?.[role]) throw new Error('请选择实际执行软件');
  const snapshot = controller.capabilities.find(row => row.app === execution.app);
  const implicit = provider.nativeDefaultSettings && execution.explicitSettings;
  if (implicit && !implicit.model && !implicit.effort && (!execution.model || !snapshot?.available))
    return { ...execution, model: '', effort: '' };
  if (!snapshot?.available) throw new Error(`尚无 ${execution.app} 的可用原生候选：${snapshot?.error || '请先 list_models'}`);
  const model = snapshot.models.find(row => row.model === execution.model);
  if (!model) throw new Error(`模型不属于本次原生候选：${execution.model || '未选择'}`);
  const effort = execution.effort || '';
  if (implicit && !implicit.effort) return { ...execution, effort: '' };
  if (!model.efforts.length && execution.effort) throw new Error('该模型没有可核实的思考强度');
  return { ...execution, effort: model.efforts.length
    ? effortValue(nativeSettingChoice('effort', model.efforts.map(effortItem), effort)) : effort };
}
export function validateCost(controller, cost, execution) {
  if (typeof cost?.reason !== 'string' || !cost.reason.trim()) throw new Error('成本选择需要 reason');
  if (!Array.isArray(cost.sources) || !cost.sources.length || cost.sources.some(id => !controller.capabilities.some(row => row.id === id)))
    throw new Error('成本来源不属于实际读取的原生资料');
  if (!controller.capabilities.some(row => row.app === execution.app && cost.sources.includes(row.id))) throw new Error('缺少选中软件的成本／能力来源');
  if (!controller.budget) return;
  const estimate = cost.estimate, budget = controller.budget;
  if (!estimate || !Number.isFinite(estimate.amount) || estimate.amount < 0 || estimate.unit !== budget.unit)
    throw new Error('显式预算无法按当前原生单位核对，请先向用户确认');
  const quoted = controller.capabilities.some(row => cost.sources.includes(row.id) && row.models.some(model =>
    model.pricing && (model.pricing.unit === budget.unit || model.pricing.currency === budget.unit)));
  if (!quoted) throw new Error('原生资料没有该预算单位的真实报价，不能推算桌面订阅账单');
  let reserved = 0;
  const estimates = controller.assignments.flatMap(assignment => {
    const attempts = controller.attempts.filter(row => row.assignmentId === assignment.id);
    return attempts.every(row => row.status === 'cancelled' && row.submission === 'not_submitted') ? [] : [assignment.cost?.estimate];
  });
  estimates.push(...controller.works.flatMap(work => work.plans.filter(plan => plan.confirmed && plan.mainScope?.length)
    .map(plan => plan.cost?.estimate)));
  for (const previous of estimates) {
    if (!previous || previous.unit !== budget.unit || !Number.isFinite(previous.amount)) throw new Error('已有执行含未知成本，不能承诺精确预算边界');
    reserved += previous.amount;
  }
  if (reserved + estimate.amount > budget.limit) throw new Error('并发预留与已登记执行的预计总成本超过用户预算');
}
