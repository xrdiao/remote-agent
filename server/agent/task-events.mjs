import { createHash } from 'node:crypto';
import { isDesktopDispatchAgent } from '../agents/definitions.mjs';
const consumers = new Set();
const nativeReaders = new Set();

export function subscribeTaskEvents(consumer) {
  consumers.add(consumer);
  return () => consumers.delete(consumer);
}

export function wantsTaskEvent(task) {
  return [...consumers].some(consumer => {
    try { return consumer.wants(task); } catch { return false; }
  });
}

export function publishTaskEvent(task) {
  for (const consumer of consumers) {
    try { consumer.publish(task); }
    catch { console.warn('[ra-events] event enqueue failed'); }
  }
}

export function observeNativeTaskChanges(reader) {
  nativeReaders.add(reader);
  return () => nativeReaders.delete(reader);
}

export const isDesktopTaskApp = isDesktopDispatchAgent;

export function signalNativeTaskChange(app, threadId, windowId, signal = {}) {
  if (!signal.binding && !isDesktopTaskApp(app) && !signal.poll && (!threadId || !signal.terminal && !signal.captureLocal && ![...consumers].some(consumer => {
    try { return consumer.observes(app); } catch { return false; }
  }))) return;
  for (const reader of nativeReaders)
    Promise.resolve().then(() => reader(app, threadId, windowId, signal)).catch(() => {});
}

export const taskEventId = task => 'evt_' + createHash('sha256').update(JSON.stringify([
  task.owner, task.source, task.taskId, task.runId, task.attemptId, task.name, task.occurrence,
])).digest('hex');
