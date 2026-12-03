import { readState, saveState } from '../../../lib/auth.mjs';

// Next-submission choices, kept per native session or per project directory for
// a session that does not exist yet. No choice keeps RA's manual approval.
export const NATIVE_MODE = 'native';
export const CLAUDE_MODES = Object.freeze([
  ['default', '手动审批'], ['acceptEdits', '自动接受编辑'], ['plan', '计划模式'], ['auto', '自动审批'], [NATIVE_MODE, '沿用原生设置'],
].map(row => Object.freeze(row)));
const labels = new Map(CLAUDE_MODES);
export const modeLabel = mode => labels.get(mode) || '';

const clean = value => ({
  model: typeof value?.model === 'string' && /^[A-Za-z\d._:[\]/-]{1,180}$/.test(value.model) ? value.model : '',
  mode: labels.has(value?.mode) ? value.mode : 'default',
  ...(typeof value?.effort === 'string' && value.effort && { effort: value.effort }),
  ...(typeof value?.fast === 'boolean' && { fast: value.fast }),
});

export function createClaudeSettings({ read = () => readState().claudeSelections, write = value => saveState({ claudeSelections: value }) } = {}) {
  let entries;
  const load = () => entries ??= new Map(Object.entries(read() || {}).map(([key, value]) => [
    key, clean(value?.mode === '' ? { ...value, mode: NATIVE_MODE } : value),
  ]));
  const save = () => write(Object.fromEntries(load()));
  return {
    get: key => ({ model: '', mode: 'default', ...load().get(key) }),
    set(key, change) {
      load().set(key, clean({ ...load().get(key), ...change }));
      save();
    },
    // The first prompt gives a new session the choices made in its project.
    inherit(project, id) {
      const value = load().get(project);
      if (!value) return;
      load().set(id, { ...value });
      save();
    },
    remove(id) { if (load().delete(id)) save(); },
  };
}

export const claudeSettings = createClaudeSettings();
