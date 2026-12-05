import { TaskAdapterError } from '../../integrations/ra-mcp/task-adapter.mjs';
import { CLAUDE_MODES, claudeSettings } from './settings.mjs';

const unavailable = () => new TaskAdapterError('definitely_not_applied', 'native_setting_not_available');
const item = (id, label, selected) => ({ id, label, checked: id === selected });
const selectedModel = (models, choice) => models.find(row => choice.model
  ? row.value === choice.model || row.resolvedModel === choice.model : row.value === 'default');

export async function claudeSetting(state, binding, kind) {
  const choice = claudeSettings.get(binding.threadId || binding.projectPath);
  const selected = choice[kind === 'permission' ? 'mode' : kind];
  if (kind === 'permission') return { kind, value: selected, items: CLAUDE_MODES.map(([id, label]) => item(id, label, selected)) };
  const { models, fastDisabledReason } = await state.metadata(binding.projectPath);
  const model = selectedModel(models, choice);
  let items;
  if (kind === 'model') items = [item('', '默认模型', selected), ...models.filter(model => model.value !== 'default').map(model => ({
    ...item(model.value, model.displayName || model.value, selected), sub: model.description,
  }))];
  else if (kind === 'effort') items = (model?.supportedEffortLevels || []).map(id => item(id, id, selected));
  else if (kind === 'fast') items = model?.supportsFastMode ? [
    item('off', '标准', selected === false ? 'off' : undefined), { ...item('on', 'Fast', selected === true ? 'on' : undefined),
      ...(fastDisabledReason && fastDisabledReason !== 'sdk_opt_in_required' && { disabled: true, sub: fastDisabledReason }) },
  ] : [];
  else throw unavailable();
  return { kind, ...(kind === 'fast' && fastDisabledReason && { reason: fastDisabledReason }), value: kind === 'fast' && typeof selected === 'boolean' ? selected ? 'on' : 'off' : selected, items };
}

export async function changeClaudeSetting(state, binding, kind, value, authorize = () => {}, { applyLive = true } = {}) {
  const key = binding.threadId || binding.projectPath, previous = claudeSettings.get(key);
  const { items } = await claudeSetting(state, binding, kind);
  const row = items.find(row => row.id === value || row.label === value);
  if (!row || row.disabled) throw unavailable();
  let change = { [kind === 'permission' ? 'mode' : kind]: kind === 'fast' ? row.id === 'on' : row.id };
  if (kind === 'model' && previous.model !== row.id) change = { ...change, effort: undefined, fast: undefined };
  if (kind === 'effort' || kind === 'fast')
    await state.checkSettings(binding.projectPath, { ...previous, ...change });
  authorize();
  const current = claudeSettings.get(key);
  if (JSON.stringify(current) !== JSON.stringify(previous)) throw unavailable();
  if (applyLive && binding.threadId && (kind === 'permission' || kind === 'model')) {
    const turn = state.interactive(binding);
    if (turn) await state.applySettings(turn, change);
  }
  claudeSettings.set(key, change);
  return claudeSetting(state, binding, kind);
}
