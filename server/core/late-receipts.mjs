import { timing } from '../task-timing.mjs';
import { readScope } from '../read-scope.mjs';
import { withOperation } from './pwa-registry.mjs';

// Only the live caller enrolls an uncertain write. Neither startup nor the
// capacity scheduler scans old UNKNOWN records for these receipt reads.
export function checkLateReceipt(check) {
  const delays = timing('late_receipt_delays');
  let attempt = 0;
  const deadline = performance.now() + timing('late_receipt_deadline');
  function schedule() {
    const delay = delays[Math.min(attempt++, delays.length - 1)];
    if (performance.now() + delay >= deadline) return;
    setTimeout(async () => {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) return;
      const finished = await readScope.run(AbortSignal.timeout(Math.min(timing('late_receipt_read'), remaining)), () =>
        withOperation(null, async () => check())).catch(() => false);
      if (!finished) schedule();
    }, delay).unref();
  }
  schedule();
}
