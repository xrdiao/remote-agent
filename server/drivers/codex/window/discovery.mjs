import { Cdp } from '../../../cdp.mjs';
import { editorTargets } from '../../../window-targets.mjs';

// Resolve the sidebar in each local VS Code workspace for optional catalogue refresh.
export const codexViewIds = new Map();
function codexSidebarKey(url) {
  try {
    const { searchParams } = new URL(url);
    if (searchParams.get('extensionId') === 'openai.chatgpt' && searchParams.get('purpose') === 'webviewView')
      return searchParams.get('id') || '';
  } catch {}
  return '';
}

async function codexSidebarSocket(workbenchWs, targetId, key) {
  const ws = new URL(`/devtools/page/${encodeURIComponent(targetId)}`, workbenchWs).href;
  const cdp = new Cdp(ws);
  try {
    await cdp.connect(1500);
    return codexSidebarKey(await cdp.evaluate('location.href', { timeout: 1500 })) === key ? ws : null;
  } catch {
    return null;
  } finally {
    cdp.close();
  }
}

async function workbenchSidebar(wsUrl, viewByKey) {
  const cdp = new Cdp(wsUrl);
  try {
    await cdp.connect();
    const urls = await cdp.evaluate(`[...document.querySelectorAll('iframe[src]')].map(frame => frame.src)`);
    const key = urls.map(codexSidebarKey).find(Boolean);
    if (!key) return null;
    const listed = viewByKey.get(key);
    if (listed) return { key, chatWs: listed };

    // CDP can expose an iframe via the Target domain without advertising it in /json/list.
    const { targetInfos } = await cdp.send('Target.getTargets', {}, 1500);
    const matches = targetInfos.filter(t => t.type === 'iframe' && t.targetId && codexSidebarKey(t.url) === key);
    if (matches.length !== 1) return null;
    const chatWs = await codexSidebarSocket(wsUrl, matches[0].targetId, key);
    return chatWs ? { key, chatWs } : null;
  } catch {
    return null;
  } finally {
    cdp.close();
  }
}

export async function codexSidebarSockets(base) {
  let targets;
  try {
    targets = await editorTargets(base);
  } catch {
    return [];
  }
  const pages = targets.filter(t => t.type === 'page' && /workbench/.test(t.url || ''));
  const livePages = new Set(pages.map(page => page.id));
  for (const id of codexViewIds.keys()) if (!livePages.has(id)) codexViewIds.delete(id);
  const viewByKey = new Map();
  for (const v of targets) {
    const key = codexSidebarKey(v.url);
    if (key && v.webSocketDebuggerUrl) viewByKey.set(key, v.webSocketDebuggerUrl);
  }
  const sockets = new Set();
  for (const p of pages) {
    let chatWs = viewByKey.get(codexViewIds.get(p.id));
    if (!chatWs) {
      const view = await workbenchSidebar(p.webSocketDebuggerUrl, viewByKey);
      if (view) codexViewIds.set(p.id, view.key);
      chatWs = view?.chatWs;
    }
    if (chatWs) sockets.add(chatWs);
  }
  return [...sockets];
}
