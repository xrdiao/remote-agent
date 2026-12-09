import { timing } from './task-timing.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

// A window switch cancels only reads running in the previous binding's scope.
export const readScope = new AsyncLocalStorage();
export function awaitScopedRead(pending) {
  const signal = readScope.getStore();
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    // The caller has already started this read. Observe its settlement even
    // when the navigation has been cancelled before reaching this wait.
    Promise.resolve(pending).then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
}

export async function pollUntil(check, { timeout, delays = timing('read_poll'), signal = readScope.getStore() }) {
  signal?.throwIfAborted();
  if (timeout <= 0) return null;
  const deadline = performance.now() + timeout;
  const limit = new AbortController(), expired = new Error('Readiness deadline reached');
  const poll = signal ? AbortSignal.any([limit.signal, signal]) : limit.signal;
  const timer = setTimeout(() => limit.abort(expired), timeout);
  try {
    return await readScope.run(poll, async () => {
      for (let attempt = 0; performance.now() < deadline; attempt++) {
        poll.throwIfAborted();
        const value = await awaitScopedRead(check(attempt));
        poll.throwIfAborted();
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        if (value) return value;
        await sleep(Math.min(remaining, delays[Math.min(attempt, delays.length - 1)]), undefined, { signal: poll });
      }
      return null;
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (error === expired || error?.cause === expired) return null;
    throw error;
  } finally { clearTimeout(timer); }
}
