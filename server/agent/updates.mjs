// Watch transcript mutations instead of waiting for the next periodic read.
import { createHash } from 'node:crypto';
import { DATA_DIR } from '../../lib/auth.mjs';
import { ConversationRef } from '../session/binding.mjs';
import { bindConnectionDelivery } from '../session/connection-view.mjs';

const watchOwner = createHash('sha256').update(DATA_DIR).digest('hex');

// Keep one snapshot in flight. Intermediate updates collapse into the next current snapshot.
export function watchChatUpdates(session, subscribe, publish) {
  const binding = ConversationRef.capture(session), client = session.client;
  const connection = session.connectionView?.generation;
  const current = () => !stopped && binding.isCurrent(session) && session.visible && session.mode === 'chat'
    && !session.disposed && (!connection || session.connectionView.current(connection));
  const receipt = Buffer.from(crypto.randomUUID());
  let sending = false, pending = false, stopped = false, scheduled;
  const refresh = bindConnectionDelivery(() => {
    pending = true;
    if (sending || scheduled) return;
    scheduled = setImmediate(() => {
      scheduled = null;
      if (!current()) return;
      pending = false;
      sending = true;
      if (publish(error => {
        if (!error && current()) client.ping(receipt);
      }) === false) sending = false;
    });
  });
  const stop = subscribe(refresh);
  const received = data => {
    if (!data.equals(receipt)) return;
    sending = false;
    if (pending) refresh();
  };
  client.on('pong', received);
  return () => {
    stopped = true;
    pending = false;
    stop();
    client.off('pong', received);
    clearImmediate(scheduled);
  };
}
