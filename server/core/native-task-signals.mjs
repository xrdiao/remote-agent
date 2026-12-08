import { AGENT_REGISTRY } from '../agents/registry.mjs';
import { taskTransport } from '../agents/definitions.mjs';
import { reconcileDispatchClaims, signalDispatchTerminal } from './dispatch-capacity.mjs';
import { signalNativeTaskChange } from './task-events.mjs';

export function connectNativeTaskSignals(codex, openCode) {
  const stops = [];
  for (const { definition, task } of Object.values(AGENT_REGISTRY)) {
    if (!task) continue;
    try {
      const stop = task.subscribeSignals({ codex, openCode }, signal => {
        const { app, binding, threadId, windowId, reconcile, terminal, changed } = signal;
        if (app !== definition.id) return;
        if (binding) {
          const route = taskTransport(definition.task, binding.windowId, binding.threadId);
          if (binding.app !== app || !binding.threadId || !binding.projectPath || route?.transportId !== binding.transportId) return;
          signalNativeTaskChange(app, binding.threadId, binding.windowId, signal);
          return;
        }
        // Existing UI and native transports send wakeups. Wakeups cause a
        // fresh adapter read and carry no evidence of their own.
        if (reconcile) void reconcileDispatchClaims({ app, threadId, windowId });
        if (terminal) signalDispatchTerminal(app, threadId, windowId);
        if (changed) signalNativeTaskChange(app, threadId, windowId, signal);
      });
      if (typeof stop === 'function') stops.push(stop);
      else if (stop) stops.push(Promise.resolve(stop).catch(() => {
        console.warn('[ra-events] native signal startup failed', definition.id);
      }));
    } catch { console.warn('[ra-events] native signal startup failed', definition.id); }
  }
  return () => {
    for (const stop of stops) {
      if (typeof stop === 'function') { stop(); continue; }
      void stop.then(unsubscribe => unsubscribe?.()).catch(error => {
        console.warn('[ra-events] native signal teardown failed:', error.code || 'unsubscribe_failed');
      });
    }
  };
}
