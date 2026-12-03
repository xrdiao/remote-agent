import { rememberSessionStatuses } from '../../../lib/session-library.mjs';
import { openCodeDriver } from './driver.mjs';

export const openCodeOverview = {
  manageSession: async (_deviceId, { threadId }, action, name) => {
    const { manageOpenCodeSession } = await import('./ui.mjs');
    return manageOpenCodeSession(threadId, action, name);
  },
  collect({ selectedThread, api }) {
    const { windows, sessions } = openCodeDriver.session.overview(selectedThread);
    api.windows.push(...windows);
    api.sessions.push(...sessions);
  },
  dormant: () => !openCodeDriver.runtime.isConnected(),
  async preview(_deviceId, _session, { win, windowId, threadId }) {
    const { chat, run, statusKnown } = await openCodeDriver.session.preview(threadId);
    rememberSessionStatuses([{ app: 'opencode', threadId, busy: chat.busy,
      waiting: chat.waiting === 'question' ? 'q:' : chat.waiting, run, statusKnown }]);
    const text = chat.items.filter(row => ['human', 'assistant'].includes(row.k)).map(row => row.t).join('\n\n').slice(-600);
    return { win, windowId, threadId, available: true,
      last: (chat.items.findLast(row => row.k === 'assistant')?.t || '').slice(-600), text,
      model: chat.model, effort: chat.effort, tasks: chat.tasks,
      tools: chat.items.filter(row => row.k === 'tool').slice(-3).map(row => ({ id: row.i, label: row.t.slice(0, 240),
        state: row.status === 'error' ? 'error' : row.status === 'completed' ? 'done' : 'run' })) };
  },
};
