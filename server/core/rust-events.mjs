import { registerDispatchActivity, dispatchQueueChanged } from './dispatch-capacity.mjs';
import { taskNextAction } from './task-projection.mjs';
import { eventScope } from './task-outbox.mjs';
import { publishTaskEvent } from './task-events.mjs';
import { sameNativeConversation } from '../session/identity.mjs';
import { registerTaskApprovalOwnership, registerNativeTaskOwnership } from './task-ownership.mjs';

export async function createRustTaskEvents(core, computerId) {
  let cursor = await core.request('delivery_head'), closed = false, busy = false;
  const readActive = async () => (await core.request('delivery_active_tasks'))
    .map(row => ({ ...row, taskId: row.id }));
  let seats = await readActive(), occupancyError;
  const detachCapacity = registerDispatchActivity('mcp', app => {
    if (occupancyError) throw occupancyError;
    return seats.filter(row => row.app === app);
  });
  const detachOwnership = registerNativeTaskOwnership(
    binding => seats.some(row => sameNativeConversation(row, binding)),
    async binding => {
      const claimed = seats.filter(row => sameNativeConversation(row, binding));
      const device = binding.deviceId;
      // The terminal driver signal can precede the periodic Rust observation.
      // Ask Core to observe the previous task for this same signed device.
      await Promise.allSettled(claimed.filter(row => row.owner === device && row.project === binding.projectPath && computerId).map(row =>
        core.request('get_task', { task_id: row.id, mcp_v3: true, authority: {
          action: 'get_task', authorization_ref: 'paired-pwa', principal_id: 'pwa:' + device,
          device_id: device, computer_id: computerId,
        } })));
      return (await readActive()).some(row => sameNativeConversation(row, binding));
    });
  const detachApproval = registerTaskApprovalOwnership(binding =>
    seats.find(row => row.exclusiveApproval && sameNativeConversation(row, binding))?.id);
  const readPage = (pending, after) => core.request('delivery_list', { pending, after });
  async function pendingEvents() {
    const events = [];
    let page, after = 0;
    do {
      page = await readPage(true, after);
      events.push(...page.events);
      after = page.cursor;
    } while (!closed && page.more);
    return events;
  }
  async function drain() {
    if (closed || busy) return;
    busy = true;
    try {
      const [page, active] = await Promise.all([readPage(false, cursor), readActive()]);
      if (closed) return;
      const changes = new Set();
      for (const row of seats) if (!active.some(other => other.id === row.id)) changes.add(row.app);
      seats = active;
      occupancyError = undefined;
      for (const app of changes) dispatchQueueChanged(app);
      for (const event of page.events) publishTaskEvent(event);
      cursor = page.cursor;
    } catch (error) {
      occupancyError = error;
      if (error.code !== 'kernel_unavailable') console.warn('[ra-events] Rust event read failed');
    } finally { busy = false; }
  }
  const timer = setInterval(() => void drain(), 200);
  timer.unref();
  return {
    close() {
      closed = true;
      clearInterval(timer);
      detachApproval();
      detachOwnership();
      detachCapacity();
    },
    pendingEvents,
    continuations: async owner => (await core.request('delivery_continuations', { owner }))
      .map(row => ({ ...eventScope(row), ...row.pending_continuation, ...taskNextAction(row) })),
    resolveTaskScopes: (owner, taskId) => core.request('delivery_task', { owner, taskId }),
    recordOutbound: (owner, taskId, event, subscriptionId, outcome) => core.request('delivery_record', {
      owner, task_id: taskId, event, at: Date.parse(event.timestamp), subscription_id: subscriptionId, outcome,
    }),
  };
}
