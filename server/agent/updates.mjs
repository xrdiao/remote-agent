// Watch transcript mutations instead of waiting for the next periodic read.
import { cdpRead } from '../cdp.mjs';
import { helpersCall } from '../page/build.mjs';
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

export async function watchChat(cdp, changed, context = null) {
  const name = '__remoteChat' + crypto.randomUUID().replaceAll('-', '');
  let stopped = false;
  const receive = event => { if (!stopped && event.name === name) changed(); };
  try {
  await cdp.send('Runtime.enable');
  await cdp.send('Runtime.addBinding', { name });
  cdp.on('Runtime.bindingCalled', receive);
  const removed = await cdp.evaluate(`(() => {
    const name = ${JSON.stringify(name)};
    const context = ${JSON.stringify(context)};
    const owner = ${JSON.stringify(watchOwner)};
    const removed = [];
    if (context) {
      for (const key of Object.keys(window)) {
        if (!/^__remoteChat[0-9a-f]+Watch$/.test(key)) continue;
        const prior = window[key];
        const sameContext = context && prior?.context && prior.context.app === context.app
          && prior.context.threadId === context.threadId && prior.context.host === context.host;
        if (prior.owner === owner && (context ? sameContext : !prior.context)) {
          window[key].stop(); delete window[key]; removed.push(key.slice(0, -5));
        }
      }
      for (const key of removed) delete window[key];
    }
    let doc, native, observer;
    const state = { timer: 0, stop: null, context, owner };
    const rows = '[data-turn-key], [data-flat-index], [data-message-kind], [data-acp-msg-index], [role="log"][aria-label="Session transcript"], [role="group"][aria-label$="message"], [aria-label^="Preview queued message"], [data-response-annotation-conversation]';
    const inTranscript = (node, descendants = false) => {
      const el = node.nodeType === 1 ? node : node.parentElement;
      return !!el && (!!el.closest(rows) || (descendants && !!el.querySelector(rows)));
    };
    const changed = () => {
      const view = doc.defaultView;
      if (!view) return;
      view.__remoteAgentChatRevision = (view.__remoteAgentChatRevision || 0) + 1;
      if (!state.timer) state.timer = setTimeout(() => {
        state.timer = 0;
        const view = doc.defaultView;
        if (!view) return;
        native?.refresh();
        view.dispatchEvent(new view.Event('remote-agent-chat-update'));
        window[name]('');
      }, 250);
    };
    const unbind = () => {
      doc?.defaultView?.removeEventListener('remote-agent-submit-error', changed);
      observer?.disconnect(); native?.stop();
      observer = native = null;
    };
    const bind = () => {
      const next = document.getElementById('active-frame')?.contentDocument || document;
      if (next === doc) return;
      unbind();
      doc = next;
      doc.defaultView.addEventListener('remote-agent-submit-error', changed);
      native = ${helpersCall('watchDesktopChat(changed)', context)};
      if (context) { changed(); return; }
      observer = new MutationObserver(records => {
        if (records.some(record => inTranscript(record.target)
          || [...record.addedNodes, ...record.removedNodes].some(node => inTranscript(node, true)))) changed();
      });
      observer.observe(doc.body, { subtree: true, childList: true, characterData: true, attributes: true,
        attributeFilter: ['data-active', 'aria-expanded', 'aria-disabled', 'disabled'] });
      changed();
    };
    const outer = new MutationObserver(bind);
    outer.observe(document, { subtree: true, childList: true });
    document.addEventListener('load', bind, true);
    state.stop = () => {
      unbind(); outer.disconnect(); document.removeEventListener('load', bind, true); clearTimeout(state.timer);
    };
    bind();
    window[name + 'Watch'] = state;
    return removed;
  })()`);
  await Promise.all(removed.map(name => cdp.send('Runtime.removeBinding', { name })));
  } catch (error) {
    cdpRead.run(null, stop);
    throw error;
  }
  return stop;
  function stop() {
    stopped = true;
    if (cdp.handlers.get('Runtime.bindingCalled') === receive) cdp.handlers.delete('Runtime.bindingCalled');
    return cdp.evaluate(`(() => {
      const key = ${JSON.stringify(name + 'Watch')}, state = window[key];
      if (state) { state.stop(); delete window[key]; }
    })()`).then(() => cdp.send('Runtime.removeBinding', { name })).catch(() => {});
  }
}
