import { connectKernel } from './ipc.mjs';
import { b2Enabled, currentGate } from './ledger-owners.mjs';
import { warmKernelRelay } from './relay-ledger.mjs';
import { publishTaskEvent, taskEventId } from '../agent/task-events.mjs';
import { dispatchQueueChanged } from '../agent/dispatch-capacity.mjs';
import { computerId } from '../../lib/auth.mjs';

export function startKernelRelay({ deliverPwa, diagnostic, recover } = {}) {
  let timer, diagnostics, pending = false, closed = false, cursor, boot;
  const seen = new Set();
  const interval = Number(process.env.RA_KERNEL_SHADOW_DIFF_INTERVAL_MS || 60000);
  const active = () => b2Enabled() && currentGate().mode !== 'relay';
  if (b2Enabled()) warmKernelRelay();

  async function pump() {
    if (pending || closed || !active()) return;
    pending = true;
    let client;
    try {
      client = await connectKernel({ timeoutMs: 700 });
      const generation = client.hello.boot_generation;
      if (boot && generation !== boot) {
        void Promise.resolve().then(recover).catch(error => console.warn('[ra-kernel] recovery:', error.message))
          .finally(() => dispatchQueueChanged());
      }
      boot = generation;
      const authority = { principal_id: 'local-relay', device_id: 'local-relay', computer_id: computerId(),
        action: 'event_read', authorization_ref: 'kernel-outbox' };
      let page;
      do {
        page = await client.request('event_read', { authority, relay_outbox: true, ...(cursor && { cursor }) });
        const entries = page.cursor_reset ? page.snapshot.outbox
          : page.events.map(event => ({ event_id: event.event_id, delivery: event.payload.delivery }));
        for (const { event_id, delivery } of entries) {
          if (!delivery || taskEventId(delivery) !== event_id || seen.has(event_id)) continue;
          seen.add(event_id);
          if (seen.size > 4096) seen.delete(seen.keys().next().value);
          publishTaskEvent(delivery);
          deliverPwa?.(delivery, event_id);
        }
        cursor = page.cursor;
      } while (page.has_more && !closed);
    } catch (error) {
      if (!['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'invalid_kernel_reply'].includes(error.code || error.message))
        console.warn('[ra-kernel] event read:', error.code || error.message);
    } finally {
      client?.close();
      pending = false;
    }
  }

  let comparing = false;
  timer = setInterval(() => { void pump().catch(error => console.warn('[ra-kernel]', error.message)); }, 250);
  timer.unref();
  if (diagnostic && Number.isSafeInteger(interval) && interval >= 1000) {
    diagnostics = setInterval(() => {
      if (comparing || !active()) return;
      comparing = true;
      void Promise.resolve().then(diagnostic).catch(error => console.warn('[ra-kernel] shadow diff:', error.message))
        .finally(() => { comparing = false; });
    }, interval);
    diagnostics.unref();
  }
  return () => {
    closed = true;
    clearInterval(timer);
    clearInterval(diagnostics);
  };
}
