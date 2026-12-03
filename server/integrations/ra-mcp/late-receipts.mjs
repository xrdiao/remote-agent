import { cdpRead } from '../../cdp.mjs';
import { withOperation } from '../../operations.mjs';

// Only the live caller enrolls an uncertain write. Neither startup nor the
// capacity scheduler scans old UNKNOWN records for these receipt reads.
export function checkLateReceipt(check) {
  const delays = [250, 750, 2000, 4000, 8000];
  const deadline = performance.now() + 30000;
  function schedule() {
    const delay = delays.shift();
    if (delay === undefined || performance.now() + delay >= deadline) return;
    setTimeout(async () => {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) return;
      const finished = await cdpRead.run(AbortSignal.timeout(Math.min(10000, remaining)), () =>
        withOperation(null, async () => check())).catch(() => false);
      if (!finished) schedule();
    }, delay).unref();
  }
  schedule();
}
