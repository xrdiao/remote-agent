import { automaticSessionReason, rememberRoutingSettings, routingEffort } from '../../agent/task-routing.mjs';
import { fusionProject } from '../../fusion/state.mjs';
import { TaskAdapterError } from '../../agent/task-adapter.mjs';
import { withSettingFeedback } from '../../agent/setting-feedback.mjs';

const reject = code => { throw new TaskAdapterError('definitely_not_applied', code); };
const rejectSetting = (kind, items) => {
  throw withSettingFeedback(new TaskAdapterError('definitely_not_applied', 'native_setting_not_available'), kind, items);
};

export async function preflightOpenCodeCreate(task, state) {
  if (!task.model && !task.effort) return;
  await state.connect();
  if (!state.connected) reject('native_creation_adapter_unavailable');
  const model = task.routing_settings?.model || task.model;
  const selected = state.models.get(model || state.selection(task.project).key);
  if (model && !selected) rejectSetting('model', [...state.models.keys()].map(value => ({ value })));
  const effort = task.routing_settings?.effort || task.effort;
  if (selected && effort && !['default', '默认（服务端）'].includes(effort)
      && !Object.hasOwn(selected.variants || {}, effort))
    rejectSetting('effort', [defaultEffortLabel, ...Object.keys(selected.variants || {})].map(value => ({ value })));
}

export const defaultEffortLabel = '默认（服务端）';

export function routingSettings(state, row) {
  const selected = state.confirmedSelection(row.threadId);
  return selected && { model: selected.key, effort: selected.variant };
}

export function taskTarget(state, project, requested, when) {
  const selected = state.selection(project.root);
  return { app: 'opencode', project, when, model: requested.model || selected.key,
    effort: requested.effort || (requested.model && requested.model !== selected.key ? '' : selected.variant) };
}

export function readOpenCodeSetting(state, row, kind, { menu = false } = {}) {
  if (menu && kind === 'permission') {
    const checked = state.approvalMode(row.threadId);
    return { kind, items: ['手动审批', '自动审批'].map(label => ({ label, checked: checked === label })),
      model: state.models.get(state.selection(row.threadId || row.windowId).key)?.name };
  }
  if (menu && !['model', 'effort'].includes(kind))
    return { kind, items: [], model: state.models.get(state.selection(row.threadId || row.windowId).key)?.name };
  if (!['model', 'effort'].includes(kind))
    throw new TaskAdapterError('unsupported', 'native_operation_unsupported');
  const active = state.selection(row.threadId || row.windowId);
  const model = state.models.get(active.key);
  const items = kind === 'model'
    ? [...state.models].map(([id, item]) => ({ id, value: id, label: item.label, checked: active.key === id }))
    : [defaultEffortLabel, ...Object.keys(model?.variants || {})].map(label => ({
      label, value: label, checked: (active.variant || defaultEffortLabel) === label,
    }));
  return { kind, items, model: model?.name, selection: [row.app, row.windowId, row.threadId].join('|') };
}

export function updateOpenCodeSetting(state, row, kind, value, { menu = false, initial = false } = {}) {
  const key = row.threadId || row.windowId;
  if (initial && kind === 'model') {
    state.setSelection(key, value);
    return;
  }
  const available = readOpenCodeSetting(state, row, kind, { menu });
  if (menu && kind === 'permission') {
    if (!available.items.some(item => item.label === value)) throw new Error('未知的 OpenCode 审批模式');
    state.setAutomatic(row.threadId, value === '自动审批');
    state.changed(row.threadId);
    return;
  }
  if (menu && !['model', 'effort'].includes(kind)) {
    state.changed(row.threadId);
    return;
  }
  const candidates = available.items.filter(item => menu ? item.label === value : [item.label, item.value].includes(value));
  if (menu && !candidates.length)
    throw new Error(kind === 'model' ? 'OpenCode 模型已不存在' : 'OpenCode 思考强度已不存在');
  if (!menu && candidates.length !== 1) rejectSetting(kind, available.items);
  const selected = state.selection(key), choice = candidates[0];
  state.setSelection(key, kind === 'model' ? { key: choice.id, variant: '' }
    : { ...selected, variant: choice.label === defaultEffortLabel ? '' : choice.label });
  state.changed(row.threadId);
  if (menu) return;
  const actual = routingSettings(state, row);
  if (actual) rememberRoutingSettings(row, actual);
  return { ...readOpenCodeSetting(state, row, kind), state: 'CONFIRMED', applies_to: 'next_submission' };
}

export function prepareOpenCodeTaskSettings(state, row, args) {
  const actual = () => routingSettings(state, row);
  if (args.routing_settings) {
    const target = { app: row.app, project: fusionProject(args.project_path), when: 'idle', ...args.routing_settings };
    const settings = actual();
    if (settings) rememberRoutingSettings(row, settings);
    const reason = automaticSessionReason(target, row, settings);
    if (reason !== 'exact_tuple_idle')
      throw Object.assign(new TaskAdapterError('definitely_not_applied', reason), { routingReason: reason });
    return;
  }
  if (args.model) updateOpenCodeSetting(state, row, 'model', args.model);
  if (args.effort) updateOpenCodeSetting(state, row, 'effort', args.effort === 'default' ? defaultEffortLabel : args.effort);
  const expected = args.confirmed_target;
  const readback = actual();
  if (expected && (expected.model && expected.model !== readback?.model
      || expected.effort !== undefined && routingEffort(row.app, expected.effort) !== routingEffort(row.app, readback?.effort)))
    reject('native_settings_receipt_unconfirmed');
}
