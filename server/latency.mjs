import { Cdp } from './cdp.mjs';
import { listWindows } from './windows.mjs';
import { isWindowAgent } from './agents/definitions.mjs';
import { getUiAdapter } from './agents/registry.mjs';

// Each response completes a phone -> relay -> native renderer -> phone round trip.
export async function probeLatency(session, message) {
  await Promise.all([...new Set(message.ids || [])].slice(0, 8).map(async id => {
    let owned;
    try {
      const app = String(id).split(':')[0];
      if (!isWindowAgent(app)) return;
      const adapter = getUiAdapter(app);
      if (adapter?.navigation?.explicitBackendAttach?.({ id })) return;
      const readWindow = adapter?.adapter.latencyWindow;
      const windowId = readWindow ? message.codexWindowId : id;
      let cdp = session.app === app && (!windowId || session.windowId === windowId) ? session.cdp : null;
      try {
        if (!cdp) {
          const ws = readWindow ? await readWindow(windowId) : (await listWindows(null, app, { desktopOnly: true })).find(win => win.id === id)?.ws;
          if (!ws && readWindow) return session.emit({ t: 'latency', id, requestId: message.requestId, state: 'unknown' });
          if (!ws) throw new Error('window closed');
          cdp = owned = new Cdp(ws);
          let timer;
          try {
            await Promise.race([cdp.connect(), new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('CDP 调用超时')), 2500);
            })]);
          } finally { clearTimeout(timer); }
        }
        const ready = await cdp.evaluate('document.getElementById("active-frame") ? !!document.getElementById("active-frame").contentDocument?.body : !!document.body', { timeout: 2000 });
        session.emit({ t: 'latency', id, requestId: message.requestId, state: ready ? 'ok' : 'loading' });
      } finally { owned?.close(); }
    } catch (error) {
      session.emit({ t: 'latency', id, requestId: message.requestId, state: /超时|timeout/i.test(error.message) ? 'timeout' : 'offline' });
    }
  }));
}
