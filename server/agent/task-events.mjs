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

export const isDesktopTaskApp = app => app === 'cursor' || app === 'devin';

export function signalNativeTaskChange(app, threadId, windowId, { captureLocal = false, codexDesktop = false } = {}) {
  if (!isDesktopTaskApp(app) && !codexDesktop && (!threadId || !captureLocal && ![...consumers].some(consumer => {
    try { return consumer.observes(app); } catch { return false; }
  }))) return;
  for (const reader of nativeReaders)
    Promise.resolve().then(() => reader(app, threadId, windowId, { captureLocal, codexDesktop })).catch(() => {});
}

function codexRequestSignal({ id, params }) {
  if (!(Number.isSafeInteger(id) || typeof id === 'string' && id.length > 0 && id.length <= 4096) || !params?.turnId) return;
  return { id, turnId: params.turnId };
}

export function codexApprovalSignal(packet) {
  if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval'].includes(packet.method))
    return codexRequestSignal(packet);
}

export function codexQuestionSignal(packet) {
  if (packet.method === 'item/tool/requestUserInput') return codexRequestSignal(packet);
}
