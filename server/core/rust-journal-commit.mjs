import { setTimeout as delay } from 'node:timers/promises';

export async function commitRustJournal(runtime, method, params) {
  for (const pause of [0, 40, 100, 220, 400]) {
    if (pause) await delay(pause);
    try { return await runtime.request(method, params); }
    catch (error) {
      // Retrying the same compare-and-set writes a receipt only. It cannot call a Driver.
      if (error.code !== 'kernel_unavailable' || pause === 400) throw error;
    }
  }
}
