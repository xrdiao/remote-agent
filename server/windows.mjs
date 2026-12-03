import { agentDefinitions, connectionAgentIds, isHeadlessAgent } from './agents/definitions.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { IS_WIN } from '../lib/platform.mjs';
import { Cdp } from './cdp.mjs';
import { EDITORS } from './config.mjs';
import { openCodeDriver } from './drivers/opencode/index.mjs';
import { codexBinary } from './codex/client.mjs';

const targetReads = new Map();
function editorTargets(base, timeout = 1500) {
  const key = `${base}|${timeout}`;
  if (!targetReads.has(key)) targetReads.set(key,
    fetch(`${base}/json/list`, { signal: AbortSignal.timeout(timeout) }).then(r => r.json()).finally(() => targetReads.delete(key)));
  return targetReads.get(key);
}
export const editorWorkbenches = async (base, timeout = 1500) => (await editorTargets(base, timeout)).filter(row => row.type === 'page' && /workbench/.test(row.url));

export async function listWindows(report = null, app = null) {
  const lists = await Promise.all(EDITORS.filter(ed => !app || ed.app === app).map(async ed => {
    try {
      if (ed.app === 'codex') {
        const pages = await codexWindows(ed.url, !!report, '', false);
        report?.push({ app: ed.app, windows: pages.length, address: ed.url });
        if (!pages.length) return [];
        // Several VS Code windows are agents inside one Codex entry, not separate phone windows.
        return [{ id: 'codex', title: 'Codex', ws: pages[0].ws, port: ed.url, app: 'codex', kind: 'local' }];
      }
      const targets = await editorWorkbenches(ed.url);
      const found = targets
        .map(t => ({
          id: `${ed.app}:${t.id}`,
          title: t.title,
          ws: t.webSocketDebuggerUrl,
          port: ed.url,
          app: ed.app,
          kind: t.title === 'Cursor Agents' ? 'agents' : /\[SSH: /.test(t.title) ? 'ssh' : 'local',
        }));
      report?.push({ app: ed.app, windows: found.length, address: ed.url });
      return found;
    } catch (error) {
      report?.push({ app: ed.app, windows: 0, address: ed.url, error: String(error), timeout: error.name === 'TimeoutError' });
      return [];
    }
  }));
  const wins = lists.flat();
  if ((!app || app === 'codex') && !wins.some(win => win.app === 'codex')) {
    try {
      await codexBinary();
      wins.push({ id: 'codex', title: 'Codex', app: 'codex', kind: 'api' });
    } catch (error) { report?.push({ app: 'codex', windows: 0, error: error.message }); }
  }
  if (!app || app === 'opencode') wins.push(...await openCodeDriver.runtime.discover(report));
  const headless = connectionAgentIds.filter(id => (!app || app === id) && isHeadlessAgent(id));
  if (headless.length) {
    const { getUiAdapter } = await import('./agents/registry.mjs');
    for (const id of headless) {
      const discover = getUiAdapter(id)?.discover;
      if (discover) wins.push(...await discover(report));
    }
  }
  if (!wins.length) throw new Error('连不上 Cursor、Devin 或 Codex。Cursor 用调试端口 9222，Devin 用 ./scripts/start-devin.sh（端口 9223），Codex 用 ./scripts/start-codex.sh（端口 9224）');
  return wins;
}

export function phoneWindows(wins, current) {
  const apps = [...new Set(wins.filter(w => connectionAgentIds.includes(w.app)).map(w => w.app))];
  return apps.map(app => {
    const rows = wins.filter(w => w.app === app);
    const row = rows.find(w => w.id === current) || rows[0];
    return { id: row.id, title: agentDefinitions[app]?.name || app,
      kind: row.kind, app, windowIds: rows.map(w => w.id) };
  });
}


// Each VS Code window has its own Codex sidebar. The phone shows one Codex window and lists these as agents.
export const codexViewIds = new Map();
export const codexContextFiles = new Map();
const codexContextChecks = new Map();
const codexContextReads = new Map();
const codexContextCache = new Map();
const CODEX_CONTEXT_LIMIT = 256;
const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const codexSessionNames = directory => fs.readdir(directory, { recursive: true });
const codexSessionFile = (name, thread) => name.endsWith(`-${thread}.jsonl`) || path.basename(name).includes(`-${thread}_`) && name.endsWith('.jsonl');

export async function codexSessionStates(ids, nativePaths) {
  const directories = ['sessions', 'archived_sessions'].map(name => path.join(codexHome(), name));
  if (!nativePaths.length || nativePaths.some(file => !directories.some(directory => {
    const relative = path.relative(directory, file);
    return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  }))) throw new Error('Codex 原生会话路径与本机会话目录不一致，无法核对缺失记录');
  const names = [];
  for (const directory of directories) {
    try { names.push(await codexSessionNames(directory)); }
    catch (error) {
      if (error.code !== 'ENOENT' || error.path !== directory) throw error;
      names.push([]);
    }
  }
  return new Map(ids.map(id => [id, names[0].some(name => codexSessionFile(name, id)) ? 'active'
    : names[1].some(name => codexSessionFile(name, id)) ? 'archived' : 'deleted']));
}

export function codexContext(thread) {
  if (!thread) return null;
  const file = codexContextFiles.get(thread);
  if (file) {
    codexContextFiles.delete(thread);
    codexContextFiles.set(thread, file);
  }
  if (!codexContextReads.has(thread)) {
    const read = readCodexContext(thread).finally(() => {
      codexContextReads.delete(thread);
      trimCodexContexts();
    });
    codexContextReads.set(thread, read);
  }
  return codexContextReads.get(thread);
}

function forgetCodexContext(thread) {
  codexContextFiles.delete(thread);
  codexContextChecks.delete(thread);
  codexContextCache.delete(thread);
}

function trimCodexContexts() {
  let completed = codexContextFiles.size;
  for (const thread of codexContextReads.keys()) if (codexContextFiles.has(thread)) completed--;
  for (const thread of codexContextFiles.keys()) {
    if (completed <= CODEX_CONTEXT_LIMIT) break;
    if (codexContextReads.has(thread)) continue;
    forgetCodexContext(thread);
    completed--;
  }
}

async function readCodexContext(thread) {
  const sessions = path.join(codexHome(), 'sessions');
  let file = codexContextFiles.get(thread);
  const now = Date.now();
  if (!file || now - (codexContextChecks.get(thread) || 0) >= 5000) {
    const names = (await codexSessionNames(sessions)).filter(name => codexSessionFile(name, thread));
    const files = await Promise.all(names.map(async name => ({ name, modified: (await fs.stat(path.join(sessions, name))).mtimeMs })));
    const relative = files.sort((a, b) => b.modified - a.modified)[0]?.name;
    if (!relative) { forgetCodexContext(thread); return null; }
    file = path.join(sessions, relative);
    codexContextFiles.set(thread, file);
    codexContextChecks.set(thread, now);
  }
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    const signature = `${file}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const cached = codexContextCache.get(thread);
    if (cached?.signature === signature) return cached.context;
    const context = await readCodexContextTail(handle, stat.size);
    codexContextCache.set(thread, { signature, context });
    return context;
  } finally {
    await handle.close();
  }
}

async function readCodexContextTail(handle, size) {
  let position = size;
  let fragments = [];
  let tail = true;
  const readLine = () => {
    const line = (fragments.length === 1 ? fragments[0] : Buffer.concat(fragments.reverse())).toString('utf8').trim();
    fragments = [];
    if (!line) return undefined;
    let row;
    try { row = JSON.parse(line); } catch (error) {
      // The last record can still be in the middle of an append.
      if (tail && error instanceof SyntaxError) return undefined;
      throw error;
    }
    if (row.type !== 'event_msg' || row.payload.type !== 'token_count' || !row.payload.info) return undefined;
    const info = row.payload.info;
    if (!info.model_context_window) return null;
    return { pct: Math.round(Math.min(100, info.last_token_usage.total_tokens / info.model_context_window * 100)), basis: 'used' };
  };
  while (position > 0) {
    const length = Math.min(64 * 1024, position);
    position -= length;
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    let end = bytesRead;
    while (end > 0) {
      const newline = buffer.lastIndexOf(10, end - 1);
      if (newline < 0) break;
      fragments.push(buffer.subarray(newline + 1, end));
      const context = readLine();
      if (context !== undefined) return context;
      tail = false;
      end = newline;
    }
    if (end > 0) fragments.push(buffer.subarray(0, end));
  }
  return fragments.length ? readLine() ?? null : null;
}

export function codexFolder(title) {
  if (IS_WIN) title = String(title || '').replace(/\s+\[(?:Administrator|Administer)\]$/i, '');
  const parts = String(title || '').replace(/\s+-\s+Visual Studio Code$/, '').split(' - ').map(s => s.trim()).filter(Boolean);
  if (parts[0] === 'Welcome' && parts.length > 1) return parts[parts.length - 1];
  return (parts.length > 1 ? parts[parts.length - 1] : parts[0]) || 'Codex';
}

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

export async function codexWindows(base, reportErrors = false, pageId = '', bindViews = true) {
  let targets = [];
  try {
    targets = await editorTargets(base);
  } catch (error) {
    if (reportErrors) throw error;
    return [];
  }
  const pages = targets.filter(t => t.type === 'page' && /workbench/.test(t.url || '') && (!pageId || t.id === pageId));
  const viewByKey = new Map();
  for (const v of targets) {
    const key = codexSidebarKey(v.url);
    if (key && v.webSocketDebuggerUrl) viewByKey.set(key, v.webSocketDebuggerUrl);
  }
  const out = [];
  for (const p of pages) {
    let chatWs = viewByKey.get(codexViewIds.get(p.id));
    if (bindViews && !chatWs) {
      const view = await workbenchSidebar(p.webSocketDebuggerUrl, viewByKey);
      if (view) codexViewIds.set(p.id, view.key);
      chatWs = view?.chatWs;
    }
    out.push({
      pageId: p.id,
      title: codexFolder(p.title),
      rawTitle: p.title || '',
      ws: p.webSocketDebuggerUrl,
      chatWs: chatWs || null,
    });
  }
  return out;
}
