export const publicHubEvent = ({ source_key, data: { channel_result, ...data }, ...event }) => ({ ...event, data });

export function createHubEventBus({ journal }) {
  const listeners = new Set(), waiters = new Set();
  let revision = 0, policyRevision = 0;
  async function replay(cursor, visible = () => true, limit = 100) {
    const last = await journal.sequence(), oldest = await journal.oldest();
    const requested = cursor;
    let truncated = cursor < oldest - 1 || cursor > last;
    if (cursor > last) cursor = oldest - 1;
    const events = [];
    let position = Math.max(cursor, oldest - 1);
    while (position < last && events.length < limit) {
      const rows = await journal.scan(position, 256);
      if (!rows.length) { position = last; break; }
      for (const event of rows) {
        if (event.event_seq > last) { position = last; break; }
        position = event.event_seq;
        if (await visible(event)) events.push(event);
        if (events.length === limit) break;
      }
    }
    if (!truncated && requested < (await journal.oldest()) - 1) truncated = true;
    return { events, cursor: position, ...(truncated && { truncated: true }) };
  }
  const wake = ({ authorizationChanged = false } = {}) => {
    revision++;
    if (authorizationChanged) policyRevision++;
    for (const listener of waiters) listener();
  };
  const notify = event => { for (const listener of listeners) { try { listener(event); } catch {} } };
  const publish = event => { notify(event); wake(); };
  return {
    wake, publish, get epoch() { return journal.epoch(); }, replay,
    get cursor() { return journal.sequence(); },
    get oldest() { return journal.oldest(); },
    offset: (node, key) => journal.offset(node, key),
    async ingest(node, key, from, cursor, rows) {
      const result = await journal.ingest(node, key, from, cursor, rows);
      for (const event of result.events) notify(event);
      wake();
      return result.cursor;
    },
    async cursorFor(eventId) {
      const prefix = journal.epoch() + ':';
      if (typeof eventId !== 'string' || !eventId.startsWith(prefix)) return;
      const value = eventId.slice(prefix.length);
      if (!/^[1-9][0-9]{0,15}$/.test(value)) return;
      const cursor = Number(value);
      if (Number.isSafeInteger(cursor) && cursor <= await journal.sequence()) return cursor;
    },
    async push(computer, type, data, sourceId, sourceKey) {
      const event = await journal.append(computer, type, data, sourceId, sourceKey);
      if (event) publish(event);
      return event?.event_seq;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async pull({ cursor = 0, wait_ms = 0, visible, currentPolicy, authorized, signal }) {
      const deadline = performance.now() + wait_ms;
      while (!signal?.aborted && await authorized()) {
        const readRevision = revision;
        const readPolicy = policyRevision;
        const result = await replay(cursor, visible);
        if (signal?.aborted || !await authorized()) break;
        // Policy and subscription changes during the scan require evaluating
        // the original cursor against the new view before advancing.
        if (readPolicy !== policyRevision || result.events.some(event => !currentPolicy(event))) continue;
        cursor = result.cursor;
        const remaining = deadline - performance.now();
        if (result.events.length || result.truncated || remaining <= 0)
          return { ...result, events: result.events.map(publicHubEvent) };
        if (readRevision !== revision) continue;
        await new Promise(resolve => {
          const done = () => {
            clearTimeout(timer);
            waiters.delete(done);
            signal?.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, remaining);
          waiters.add(done);
          signal?.addEventListener('abort', done, { once: true });
          if (signal?.aborted) done();
        });
      }
      return { error: 'authentication_required' };
    },
  };
}
