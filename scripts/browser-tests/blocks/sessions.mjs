import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';
import { Cdp } from '../../../server/cdp.mjs';
import { listWindows } from '../../../server/windows.mjs';
import { codexWindows } from '../../../server/drivers/codex/window/index.mjs';
import { CODEX_CDP_URL } from '../../../server/config.mjs';
import { helpersCall } from '../../../server/page/build.mjs';
import { OpenCodeClient } from '../../../server/drivers/opencode/client.mjs';
import { CodexClient } from '../../../server/drivers/codex/app-server/client.mjs';
import { samePath } from '../../../lib/platform.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const archiveButton = '#sheet [data-agent-action="archive"]';

async function openArchiveMenu(b, card) {
  await b.hold(`${card} .ov-title`);
  await b.wait("sheetKind==='agent-actions'&&!document.querySelector('#sheet [role=status]')", '原生管理菜单');
  if (!await b.has(archiveButton)) throw new Unavailable('此原生会话未提供归档操作');
}

async function codexProjectThreads(client, root) {
  const list = async archived => {
    const ids = [];
    let cursor;
    do {
      const page = await client.request('thread/list', { cwd: root, archived, limit: 100, cursor });
      ids.push(...page.data.filter(row => samePath(row.cwd, root)).map(row => row.id));
      cursor = page.nextCursor;
    } while (cursor);
    return ids.sort();
  };
  const [active, archived] = await Promise.all([list(false), list(true)]);
  return { active, archived };
}

async function codexSuccessor(read, id, root) {
  const { id: nativeId, cwd, path: rollout, status } = await read(id, false);
  const proof = { id, projectMatches: nativeId === id && samePath(cwd, root), nativeState: status?.type };
  if (!proof.projectMatches || !rollout) return proof;
  const lines = (await fs.readFile(rollout, 'utf8')).trimEnd().split(/\r?\n/u);
  const { type, payload } = JSON.parse(lines[0]);
  proof.metaOnly = lines.length === 1 && type === 'session_meta';
  proof.owned = type === 'session_meta' && payload.id === id && samePath(payload.cwd, root) && payload.originator === 'remote-agent';
  return proof;
}

export default [
  { id: 'sessions.new-project-conversation', title: '实际新建项目后原生会话可切模型并完成首轮', refs: ['F04', 'F06', 'F08', 'M03'], mode: 'generate', apps: true, async run(c, app) {
    const parent = path.join(c.workspaceDirectory, 'projects', app);
    const root = path.join(parent, 'new-project-' + c.marker);
    await fs.mkdir(parent, { recursive: true });
    await c.open(await c.target(app));
    const target = { app, comp: c.computer, thread: '', root, slot: 'created-folder', owned: true };
    c.owned.push(target);
    const trace = c.b.traceNavigation, cursor = c.b.events.length;
    c.b.traceNavigation = true;
    try { await c.openProject(target, { newFolder: true }); }
    finally { c.b.traceNavigation = trace; }
    const navigation = c.b.events.slice(cursor).find(event => event.type === 'navigation-request' && event.message === 'newProject');
    c.check(Number.isInteger(navigation?.navigationId), '新建项目请求拥有独立导航 ID');
    c.check(c.b.events.slice(cursor).some(event => event.type === 'navigation-response' && event.message === 'attached'
      && event.ready === true && event.navigationId === navigation.navigationId && event.thread === target.thread), '新原生会话以同一导航 ID 返回就绪首屏');
    c.check((await fs.stat(root)).isDirectory(), '项目文件夹由手机端创建');
    const project = await c.verifyProject(target);
    const choices = await c.menu('model');
    const next = choices.find(row => !row.checked && !row.disabled && !/recommended set/i.test(row.label));
    if (!next) throw new Unavailable('新项目原生模型菜单没有第二个模型样本');
    await c.b.click(`#sheet [data-kind="model"]${by('data-label', next.label)}`);
    await c.b.wait('!menuPending&&!modelSwitchRequest', '新项目模型写入回执');
    c.check((await c.menu('model')).some(row => row.label === next.label && row.checked), '新项目原生回读已切换模型');
    await c.b.dismiss();
    const ack = await c.send(target, `只回复 ${c.marker}，不调用工具。`);
    await c.b.wait(`lastChat.items.some(i=>i.k==='assistant'&&i.t?.includes(${attr(c.marker)}))`, '新项目首轮真实原生回复', c.options.generationTimeout);
    c.equal(await c.b.read('lastChat.thread'), target.thread, '模型和回复属于新项目会话');
    return { project, navigationId: navigation.navigationId, model: next.label, ack: ack.native };
  } },
  { id: 'sessions.id-read', title: 'Devin 未在桌面展开的已有 ID 可读取摘要和正文', refs: ['F04', 'F07', 'R01'], mode: 'read', apps: ['devin'], async run(c, app) {
    const target = await c.target(app, 'cold'), pages = await listWindows(null, app);
    const connection = helpersCall(`nativeSessionInfo('devin', ${attr(target.thread)}, 'connection')`);
    const states = await Promise.all(pages.map(async page => {
      const native = new Cdp(page.ws);
      try {
        await native.connect();
        return { page, connector: await native.evaluate(connection) };
      } finally { native.close(); }
    }));
    const owner = states.find(row => row.connector === 'success');
    const page = owner?.page || states.find(row => row.page.id === target.window && row.connector !== 'failed')?.page;
    if (!page) throw new Unavailable('Devin 桌面连接尚未就绪');
    const native = new Cdp(page.ws); await native.connect();
    try {
      const before = await native.evaluate(helpersCall('activeThread()'));
      if (before === target.thread) throw new Unavailable('指定样本已在桌面展开，需要另一个已有会话 ID');
      await c.reveal(target);
      const preview = await c.preview(target);
      c.check(preview.available, '未展开的会话按 ID 取得真实摘要');
      c.equal(await native.evaluate(helpersCall('activeThread()')), before, '读取摘要没有切换桌面会话');
      await c.open(target);
      c.equal(await c.b.read('lastChat.thread'), target.thread, '按相同 ID 打开正文');
      if (owner) c.equal(await c.b.read("viewSel.split('|')[1]"), page.id, '正文使用同一会话已确认的原生持有窗口');
      c.check(await c.b.read('lastChat.items.length>0'), '已有会话正文实际呈现');
      return { thread: target.thread, desktopBefore: before, ownerWindow: owner?.page.id, previewAvailable: preview.available };
    } finally { native.close(); }
  } },
  { id: 'sessions.archive', title: '原生归档成功后移除列表和管理缓存', refs: ['F05', 'F09'], mode: 'write', apps: ['codex', 'opencode'], async run(c, app) {
    const target = await c.target(app, 'archive', true), card = await c.reveal(target);
    await openArchiveMenu(c.b, card);
    await c.b.click(archiveButton);
    if (await c.b.has('#askOk')) await c.b.click('#askOk');
    await c.b.wait(`!ovRecs().some(row=>row.app===${attr(app)}&&row.threadId===${attr(target.thread)})`, '归档后普通列表移除');
    c.check(!(await c.overview()).sessions.some(row => row.app === app && row.threadId === target.thread), '原生目录同步确认归档');
    if (app === 'opencode') {
      const row = await new OpenCodeClient().request(`/session/${target.thread}`, { directory: target.root });
      c.check(row.time.archived > 0, 'OpenCode 原生归档时间已保存');
    } else if (target.window === 'backend') {
      const client = new CodexClient();
      try {
        await client.connect();
        const catalog = await client.request('thread/list', { archived: true, cwd: target.root, limit: 100 });
        c.check(catalog.data.some(row => row.id === target.thread), 'Codex app-server 看到了同一条原生归档记录');
      } finally { client.close(); }
    } else {
      const page = (await codexWindows(CODEX_CDP_URL)).find(page => page.pageId === target.window && page.chatWs);
      if (!page) throw new Unavailable('归档所在 Codex 原生窗口尚未就绪');
      const native = new Cdp(page.chatWs);
      await native.connect();
      try {
        const catalog = await native.evaluate(helpersCall(`nativeSessionInfo('codex', {threads:true,ids:[${attr(target.thread)}]}, true)`));
        c.check(catalog.ready && catalog.rows.some(row => row.id === target.thread && row.archived), 'Codex 原生记录确实已归档');
      } finally { native.close(); }
    }
    c.cleanup.sessions.push({ thread: target.thread, ok: true, action: 'archive' });
    c.owned.splice(c.owned.indexOf(target), 1); await c.persistResources();
    return { thread: target.thread, archived: true };
  } },
  { id: 'sessions.codex-after-archive-empty', title: '归档当前 Codex 会话后无持久空后继', refs: ['F05', 'F09'], mode: 'generate', apps: ['codex'], async run(c, app) {
    const { b, computer: comp } = c, slot = 'archive-empty-successor';
    if (!await b.read(`currentComputer()?.id===${attr(comp)}&&currentApp==='codex'&&mode==='chat'
      &&windowReady&&!selectedConversation.navigation&&document.body.classList.contains('conv')`))
      throw new Unavailable('需要从已就绪的 Codex 对话使用项目选择器');
    const root = path.resolve(c.workspaceDirectory, 'projects', app, slot);
    const target = { app, comp, root, thread: '', slot, owned: true };
    await fs.mkdir(root, { recursive: true });
    c.owned.push(target);
    await c.persistResources();
    await c.openProject(target);
    const { thread } = target;
    const { HOME, CODEX_HOME } = { ...process.env, ...c.options.registryConfig?.relay?.env };
    const client = new CodexClient({ spawnProcess: (bin, args, options) => spawn(bin, args, {
      ...options, env: { ...options.env, HOME, CODEX_HOME },
    }) });
    const read = async (id, includeTurns) => (await client.request('thread/read', { threadId: id, includeTurns })).thread;
    const detection = { action: 'codex-archive-successor-detection', thread, root, computer: comp };
    const trace = b.traceNavigation;
    let start, failure;
    const archiveReceipt = () => {
      const events = b.events.slice(start);
      const request = events.find(event => event.type === 'overview-manage-request' && event.action === 'archive'
        && event.operationId && event.computer === comp && event.thread === thread);
      const ack = request && events.find(event => event.type === 'overview-manage-ack' && event.operationId === request.operationId);
      return request && { operationId: request.operationId, ok: ack?.ok };
    };
    const navigation = () => {
      const events = b.events.slice(start);
      const requests = events.filter(event => event.type === 'navigation-request' && event.message === 'attach'
        && event.id === target.win && event.thread === '');
      return requests.map(request => ({ request, responses: events.filter(event => event.type === 'navigation-response'
        && event.navigationId === request.navigationId && event.socket === request.socket) }));
    };
    try {
      await client.connect();
      const { window } = await c.nativeSelection(target);
      if (window !== 'backend') throw new Unavailable('需要本轮专用项目中的 Codex app-server 会话');
      target.projectRead = await c.verifyProject(target);
      await c.persistResources();
      const marker = `${c.marker}-ARCHIVE`;
      const sent = await c.sendGeneration(target, `只回复 ${marker}，不调用工具。`);
      c.assertSingleDispatch(sent);
      await b.wait(`lastChat?.thread===${attr(thread)}&&lastChat.items.some(i=>i.k==='assistant'&&i.t?.includes(${attr(marker)}))`, '本轮专用会话的原生回复');
      const source = await read(thread, true);
      c.check(source.id === thread && samePath(source.cwd, root), '原生读回确认归档源属于本轮项目');
      const turn = source.turns.find(row => row.items.some(item => item.type === 'userMessage'
        && item.content.some(part => part.type === 'text' && part.text.includes(marker))));
      c.check(turn?.status === 'completed' && turn.items.some(item => item.type === 'agentMessage' && item.text.includes(marker)),
        '同一原生轮次已完成并持久化 QA 回复');
      detection.turn = { id: turn.id, status: turn.status, receipt: sent.native };
      detection.before = await codexProjectThreads(client, root);
      c.check(detection.before.active.length === 1 && detection.before.active[0] === thread && !detection.before.archived.length,
        '专用项目的原生目录基线只有本轮归档源');

      const card = await c.reveal(target);
      await openArchiveMenu(b, card);
      await b.click(archiveButton);
      c.equal((await c.nativeSelection(target)).window, window, '确认归档前仍绑定本轮 Codex 原生会话');
      start = b.events.length;
      b.traceNavigation = true;
      await b.click('#askOk');
      const receipt = await b.wait(() => {
        const result = archiveReceipt();
        return result?.ok !== undefined && result;
      }, '精确会话归档操作的原生回执');
      c.check(receipt.ok, '本轮会话的原生归档操作成功');
      await b.wait(async () => {
        const settled = await b.read(`!selectedConversation.navigation&&!ovBusy.has(${attr(target.key)})&&!document.querySelector(${attr(card)})
          &&!ovRecs().some(r=>r.comp===${attr(comp)}&&r.app==='codex'&&r.threadId===${attr(thread)})`);
        const latest = navigation().at(-1);
        return settled && (!latest || latest.responses.some(event => event.message === 'attached' || event.message === 'attachFailed'));
      }, '归档后卡片移除且最新导航结算');
      const catalog = await c.overview();
      c.check(catalog.id === comp && !catalog.sessions.some(row => row.app === app && row.threadId === thread), '签名目录确认原会话已移除');
    } catch (error) { failure = error; }

    try {
      if (start !== undefined) {
        detection.after = await codexProjectThreads(client, root);
        const baseline = new Set([...detection.before.active, ...detection.before.archived]);
        const ids = [...new Set([...detection.after.active, ...detection.after.archived])].filter(id => !baseline.has(id));
        const readbacks = await Promise.allSettled(ids.map(id => codexSuccessor(read, id, root)));
        detection.successors = readbacks.map((result, index) => result.status === 'fulfilled' ? result.value
          : { id: ids[index], readError: result.reason.code || result.reason.name });
        if (!failure) {
          c.check(detection.after.archived.includes(thread) && !detection.after.active.includes(thread), '同一个原生 ID 已从活跃目录转入归档目录');
          try { c.equal(ids.length, 0, `归档后新增持久原生会话数为零（新增 ${ids.length}）`); }
          catch (error) { throw Object.assign(error, { kind: 'product' }); }
        }
      }
    } catch (error) { failure ??= error; }
    finally {
      if (start !== undefined) {
        detection.archive = archiveReceipt();
        detection.navigation = navigation();
      }
      b.traceNavigation = trace;
      b.steps.push(detection);
    }

    const cleanup = { action: 'codex-archive-successor-cleanup', thread, root, successors: [], ok: false };
    c.cleanup.sessions.push(cleanup);
    try {
      let state = detection.after ?? await codexProjectThreads(client, root);
      if (start === undefined && !state.archived.includes(thread)) {
        const source = await read(thread, false);
        const dispatch = c.phaseDispatches.get(target);
        if (source.id !== thread || !samePath(source.cwd, root) || dispatch && !dispatch.confirmed)
          throw new Error('归档源的原生归属或原发送结果待核对');
        await c.stopOwnedRun(target);
        await client.request('thread/archive', { threadId: thread });
        cleanup.sourceMethod = 'thread/archive';
        state = await codexProjectThreads(client, root);
      }
      if (!state.archived.includes(thread) || state.active.includes(thread))
        throw new Error('原归档操作的持久结果待核对');
      for (const { id, owned, metaOnly, nativeState } of detection.successors ?? []) {
        const entry = { id };
        cleanup.successors.push(entry);
        if (state.active.includes(id) && owned && metaOnly && nativeState === 'notLoaded') {
          entry.method = 'thread/archive';
          try { await client.request('thread/archive', { threadId: id }); }
          catch (error) { entry.requestError = error.code || error.name; }
        }
      }
      cleanup.native = await codexProjectThreads(client, root);
      for (const entry of cleanup.successors) entry.archived = cleanup.native.archived.includes(entry.id) && !cleanup.native.active.includes(entry.id);
      if (cleanup.native.active.length || cleanup.successors.some(entry => !entry.archived))
        throw new Error('原生目录仍有未确认清理的本轮会话');
      await fs.rm(root, { recursive: true });
      cleanup.projectRemoved = true;
      cleanup.ok = true;
    } catch (error) {
      c.cleanup.errors.push({ thread, root, action: cleanup.action, error: error.message });
    } finally {
      client.close();
      // Cleanup evidence owns the original ID even when the archive result is unconfirmed.
      c.owned.splice(c.owned.indexOf(target), 1);
      await c.persistResources();
    }
    if (failure) throw failure;
    return detection;
  } },
  { id: 'sessions.native-created', title: '空会话有原生 ID、持久记录和电脑端目录入口', refs: ['F04', 'F05', 'M03'], mode: 'write', apps: true, async run(c, app) {
    const target = await c.target(app, 'native-created', true); await c.open(target);
    c.check(!!target.thread, '发送第一条消息前已有原生会话 ID');
    c.check(!await c.b.read("lastChat.items.some(item=>item.k==='human')"), '检查对象是尚未发送消息的空会话');
    let row;
    if (app === 'opencode') {
      const client = new OpenCodeClient();
      row = await client.request(`/session/${target.thread}`, { directory: target.root });
      c.equal(row.id, target.thread, 'OpenCode 原生服务可按 ID 读取空会话');
      c.check((await client.sessions()).some(row => row.id === target.thread), 'OpenCode 原生界面会话目录含同一 ID');
    } else if (app === 'codex' && target.window === 'backend') {
      const client = new CodexClient();
      try {
        await client.connect();
        ({ thread: row } = await client.request('thread/read', { threadId: target.thread, includeTurns: false }));
        c.equal(row.id, target.thread, 'Codex app-server 可直接读取已保存的空会话');
      } finally { client.close(); }
    } else {
      const page = app === 'codex' ? (await codexWindows(CODEX_CDP_URL)).find(page => page.chatWs)
        : (await listWindows(null, app)).find(page => page.id === target.window);
      if (!page) throw new Unavailable('原生桌面窗口尚未就绪');
      const native = new Cdp(page.chatWs || page.ws); await native.connect();
      try {
        const rows = app === 'codex' ? await native.evaluate(helpersCall('codexChatRows(true)'))
          : (await native.evaluate(helpersCall(`nativeSessionInfo(${attr(app)}, [], true)`))).rows;
        row = rows.find(row => row.id === target.thread);
        c.check(!!row && !row.archived, '电脑端原生会话目录包含同一 ID');
      } finally { native.close(); }
    }
    c.check(!!row, '原生目录确认空会话已保存');
    await c.reveal(target); await c.open(target);
    c.equal(await c.b.read('lastChat.thread'), target.thread, '离开再打开仍是同一空会话');
    return { thread: target.thread, nativeListed: true, project: target.projectRead };
  } },
  { id: 'sessions.project', title: '跨项目新建及 A→B→A 归属', refs: ['F04', 'M03', 'M05', 'W02', 'W05', 'W06'], mode: 'write', apps: true, async run(c, app) {
    const windows = ['cursor', 'devin'].includes(app) ? [] : null;
    const recordWindows = async () => { if (windows) windows.push((await listWindows(null, app)).length); };
    await recordWindows();
    const a = await c.target(app, 'A', true);
    await recordWindows();
    const b = await c.target(app, 'B', true), results = [];
    await recordWindows();
    for (const target of [a, b, a]) {
      await c.open(target);
      results.push(await c.verifyProject(target));
      await recordWindows();
    }
    c.equal(results[0].thread, results[2].thread, '返回同一 A 会话');
    c.check(results[0].root !== results[1].root, '两会话使用不同项目路径');
    if (windows) {
      const limit = app === 'devin' ? windows[0] : windows[1];
      c.check(limit > 0 && windows.slice(2).every(count => count <= limit), '隔离项目往返复用既有窗口');
    }
    return { visits: results, ...(windows ? { windows } : {}) };
  } },
  { id: 'sessions.rename', title: '重命名确认到原生目录', refs: ['F05'], mode: 'write', apps: true, async run(c, app) {
    const target = await c.target(app, 'A', true), title = c.marker + '-' + app;
    const card = await c.reveal(target); await c.b.hold(`${card} .ov-title`);
    const started = c.b.events.length;
    await c.b.dialog(title, () => c.b.click('#sheet [data-agent-action="rename"]'));
    if (app === 'devin') {
      const sent = await c.b.wait(() => c.b.events.slice(started).find(row => row.type === 'overview-manage-request'
        && row.computer === target.comp && row.thread === target.thread && row.action === 'rename'), 'Devin 同一会话的重命名请求');
      const receipt = await c.b.wait(() => c.b.events.slice(started).find(row => row.type === 'overview-manage-ack'
        && row.operationId === sent.operationId), 'Devin 同一重命名操作的回执');
      c.check(receipt.ok, receipt.error || 'Devin 原生确认重命名成功');
    }
    const feedback = await c.b.wait(`!ovBusy.has(${attr(target.key)})&&[...document.querySelectorAll('#ovToasts .ov-toast')]
      .some(e=>e.getClientRects().length&&e.textContent===I18N.tr('已重命名会话'))
      ? {title:ovRecs().find(r=>r.key===${attr(target.key)})?.title||''} : null`, '首页出现重命名确认');
    c.equal(feedback.title, title, '确认显示时卡片已显示新标题');
    const data = await c.overview(), row = data.sessions.find(row => row.app === app && row.threadId === target.thread);
    c.equal(row.title, title, '原生目录标题与重命名一致'); return { thread: target.thread, confirmed: true };
  } },
  { id: 'sessions.fork', title: 'Codex 分叉历史、项目和权限', refs: ['F04', 'F09', 'M05'], mode: 'generate', apps: ['codex'], async run(c, app) {
    const source = await c.target(app, 'A', true); await c.open(source);
    if (!await c.b.has('[data-action-id="fork"]')) {
      await c.send(source, `只回复 ${c.marker}-FORK，不运行命令。`);
    }
    const before = {};
    for (const kind of ['permission', 'effort']) {
      before[kind] = (await c.menu(kind)).find(row => row.checked)?.label;
      c.check(!!before[kind], '分叉前原生菜单标识当前 ' + kind); await c.b.dismiss();
    }
    await c.b.click('[data-action-id="fork"]');
    await c.b.wait(`windowReady&&lastChat?.thread&&lastChat.thread!==${attr(source.thread)}`, '分叉首屏');
    const thread = await c.b.read('lastChat.thread');
    const row = await c.b.wait(`ovRecs().find(r=>r.app==='codex'&&r.threadId===${attr(thread)})`, '分叉原生目录');
    const fork = { ...source, key: row.key, project: row.project, thread, window: row.windowId, win: row.win, slot: 'fork' };
    c.owned.push(fork); await c.persistResources(); await c.verifyProject(fork);
    const after = {};
    for (const kind of ['permission', 'effort']) {
      after[kind] = (await c.menu(kind)).find(row => row.checked)?.label;
      c.check(!!after[kind], '分叉后原生菜单标识当前 ' + kind); await c.b.dismiss();
    }
    c.equal(after.permission, before.permission, '分叉保留权限'); c.equal(after.effort, before.effort, '分叉保留强度');
    c.check(await c.b.read('lastChat.items.length>0'), '分叉有原会话历史'); return { thread, ...after };
  } },
  { id: 'sessions.batch', title: '批量管理与取消入口', refs: ['F05'], mode: 'write', apps: true, async run(c, app) {
    const a = await c.target(app, 'A', true); await c.reveal(a, 'sessions');
    await c.b.menu('overviewBatch');
    await c.b.wait('!!ovBatch', '批量管理');
    await c.b.click(`${by('data-ov-session', a.key)} .ov-title`);
    c.equal(await c.b.read('ovBatch.selected.size'), 1, '批量目标只选本轮会话');
    await c.b.click('[data-ov="batch-exit"]'); c.check(await c.b.read('!ovBatch'), '取消管理释放选择');
    return { selected: a.thread, cancelled: true };
  } },
  { id: 'sessions.multi-window', title: '同会话多个原生窗口同步', refs: ['M01', 'M06', 'M07', 'W15'], mode: 'manual',
    reason: '需要同一真实会话的两个原生窗口及原生输出；单窗口打开成功不能代替。' },
];
