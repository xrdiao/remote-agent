import { samePath } from '../../../lib/platform.mjs';

export function cursorSource(windows, thread, project = null) {
  let selected, updatedAt = 0;
  for (const source of windows) {
    if (source.win?.app !== 'cursor') continue;
    if (!source.roots?.length && source.snapshot?.chat?.thread !== thread) continue;
    if (project && !source.roots?.some(root => (root.host || '') === (project.host || '') && samePath(root.root, project.root, !project.host))) continue;
    const state = source.snapshot?.states.find(row => row.thread === thread);
    if (state?.nativeUpdatedAt > updatedAt) { selected = source; updatedAt = state.nativeUpdatedAt; }
  }
  return selected;
}
export const cursorWindow = {
  catalogExpression: "nativeSessionInfo('cursor', '', 'list')",
  liveRoots: true,
  enrichStates: "for (const state of states) state.nativeUpdatedAt = h.nativeSessionInfo('cursor', state.thread, 'connection')?.updatedAt || 0;",
  readProjectless: true,
  notifyRelated(source, windows, result) {
    for (const target of windows) {
      if (target === source || target.win?.app !== 'cursor') continue;
      const thread = target.snapshot?.chat?.thread;
      const previous = target.snapshot?.states.find(row => row.thread === thread)?.nativeUpdatedAt || 0;
      if (result.states.some(row => row.thread === thread && row.nativeUpdatedAt > previous))
        for (const notify of target.listeners) notify();
    }
  },
};
