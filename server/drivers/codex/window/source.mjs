import { cdpRead } from '../../../cdp.mjs';
import { helpersCall } from '../../../page/build.mjs';
import { codexSessionStates } from './discovery.mjs';

async function readCodexCatalog(source, ids) {
  const catalog = { ready: true, complete: false, rows: [], removed: [], unknown: [] };
  const page = async request => {
    try {
      return await source.cdp.evaluate(helpersCall(`nativeSessionInfo('codex', ${JSON.stringify(request)}, true)`));
    } catch (error) {
      throw new Error(`${source.win.id} ${request.threads ? '核验会话 ' + request.ids.join(',') : '目录分页 ' + (request.cursor || '首页')}：${error.message}`, { cause: error });
    }
  };
  let cursor = null;
  do {
    const result = await page({ cursor });
    if (!result.ready) return result;
    catalog.rows.push(...result.rows);
    cursor = result.nextCursor;
  } while (cursor);
  const active = new Set(catalog.rows.map(row => row.id)), missing = ids.filter(id => !active.has(id));
  for (let i = 0; i < missing.length; i += 6) {
    const result = await page({ threads: true, ids: missing.slice(i, i + 6) });
    if (!result.ready) return result;
    for (const key of ['rows', 'removed', 'unknown']) catalog[key].push(...result[key]);
  }
  return catalog;
}
export async function composerCall(call, context) {
  await this.connect();
  // A living old execution context does not prove that it still owns the
  // native webview. Resolve this exact window's current frame for every call.
  await this.cdp.send('Runtime.enable', {}, 3000);
  // DOM.getDocument invalidates frontend node IDs used by concurrent calls.
  const { result, exceptionDetails } = await this.cdp.send('Runtime.evaluate', {
    expression: "document.querySelector('#active-frame')",
  }, 3000);
  if (exceptionDetails || !result.objectId) throw new Error('当前 Codex 原生窗口没有就绪的会话 frame');
  let node;
  try {
    ({ node } = await this.cdp.send('DOM.describeNode', { objectId: result.objectId }, 3000));
  } finally {
    await cdpRead.run(null, () => this.cdp.send('Runtime.releaseObject', { objectId: result.objectId }, 3000)).catch(() => {});
  }
  const realms = [...this.contexts.values()].filter(value => value.auxData?.isDefault && value.auxData.frameId === node.frameId);
  if (realms.length !== 1) throw new Error('Codex 原生会话 frame 身份尚未唯一确认');
  const realm = this.composerRealm = realms[0].id;
  const check = context?.threadId ? `
    const expected = ${JSON.stringify(context)};
    let timer;
    const actual = await Promise.race([
      ${helpersCall("nativeSessionInfo('codex', " + JSON.stringify(context.threadId) + ", 'context')", context.host === undefined ? null : context)},
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Codex 会话身份核对超时')), 3000); }),
    ]).finally(() => clearTimeout(timer));
    if (actual?.app !== 'codex' || actual.threadId !== expected.threadId
        || expected.host !== undefined && (actual.host || '') !== (expected.host || '')
        || expected.cwd !== undefined && actual.cwd !== expected.cwd
        || expected.roots !== undefined && JSON.stringify(actual.roots) !== JSON.stringify(expected.roots))
      throw new Error('Codex 原生 frame 中的会话或项目与请求 Binding 不一致');` : '';
  return this.cdp.evaluate(`(async () => {
    const exactDocument = document, exactFrame = window.frameElement;
    ${check}
    if (document !== exactDocument || window.closed
        || exactFrame && (!exactFrame.isConnected || exactFrame.contentDocument !== exactDocument || exactFrame.contentWindow !== window))
      throw new Error('Codex 原生会话 frame 已更换，操作未提交');
    return ${helpersCall(call, context)};
  })()`, { contextId: realm, timeout: 15000 });
}
export const codexWindow = {
  readCatalog: readCodexCatalog,
  catalogExpression: 'codexChatRows(true)',
  beforeCatalog: source => source.cdp.evaluate(helpersCall("nativeSessionInfo('codex', '', 'refreshCatalog')")),
  async reconcileCatalog(catalog) {
    if (!catalog.unknown?.length) return;
    const states = await codexSessionStates(catalog.unknown, catalog.rows.map(row => row.path).filter(Boolean));
    for (const [id, state] of states) {
      if (state === 'deleted') catalog.removed.push(id);
      else catalog.rows.push({ id, archived: state === 'archived' });
    }
  },
  ownerExpression: "owner: chat?.thread && h.codexThread() === chat.thread && h.nativeSessionInfo('codex', chat.thread, 'owner'),",
  observe(source, result, revision) {
    const { owner, chat } = result;
    if (chat?.thread) source.rememberCodexOwner(chat.thread, owner && { ...owner, role: 'owner', visible: true },
      source.win.pageId, revision);
    delete result.owner;
  },
  async enrichConversation(source, context, chat) {
    const composer = chat
      ? await source.composerCall(`nativeSessionInfo('codex', ${JSON.stringify(context.threadId)}, 'composer')`, context) : null;
    if (chat && composer) chat.codex = { ...chat.codex,
      run: composer.composerMode[0].toUpperCase() + composer.composerMode.slice(1),
      ide: { on: composer.isAutoContextOn, file: composer.ideContext?.activeFile || null } };
    if (chat && composer) chat.draft = composer.prompt;
  },
};
