import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';

async function withTools(c, app, inspect) {
  const target = await c.target(app, 'long');
  await c.open(target);
  const ready = `windowReady&&!selectedConversation.navigation&&!chatStale&&lastChat?.thread===${attr(target.thread)}`;
  await c.b.wait(ready, '指定会话的执行记录就绪');
  const shown = await c.b.read('executionRecordsShown()');
  try {
    if (!shown) { await c.b.menu('executionToggle'); await c.b.dismiss(); }
    await c.b.wait(ready, '指定会话的执行记录就绪');
    await c.b.settled();
    return await inspect(target);
  } finally {
    if (!shown) { await c.b.menu('executionToggle'); await c.b.dismiss(); }
  }
}

async function openCursorHistory(c, target) {
  const expectedRoot = c.options.targets.cursor?.longProject ?? target.root;
  const native = (await c.overview()).sessions.find(row => row.app === 'cursor' && row.threadId === target.thread);
  if (!native || native.busy !== false || native.waiting || native.host || native.workspace !== expectedRoot || target.root !== expectedRoot)
    throw new Unavailable('Cursor 长会话的原生目录尚未确认指定项目和空闲状态');
  if (native.dormant) {
    const { b } = c, computer = by('data-id', target.comp);
    await b.home();
    await b.click('#ovTabs [data-v="sessions"]');
    const fold = `[data-ov="fold"]${computer}[aria-expanded="false"]`;
    if (await b.has(fold)) await b.click(fold);
    await b.click(`[data-ov="computer-projects"][data-v="cursor"]${computer}`);
    await b.click('#sheet [data-computer-action]');
    await b.click('#sheet [data-act="projects"]');
    await b.click('#sheet [data-project-path]');
    await b.fill('#computerFilePath', target.root);
    await b.click('#computerFilePathForm button[type="submit"]');
    await b.wait(`computerFiles?.directory?.path===${attr(target.root)}&&!computerFiles.message`, '长会话原生项目路径');
    await b.click('[data-computer-project="open"]');
    const opened = await b.wait(`document.querySelector('[data-project-trust="yes"]')?{trust:true}:
      ovRecs().some(r=>r.comp===${attr(target.comp)}&&r.app==='cursor'&&r.threadId===${attr(target.thread)}
        &&r.workspace===${attr(target.root)}&&!r.dormant&&!r.busy&&!r.wait)?{ready:true}:null`, '已登记长会话所在项目就绪');
    if (opened.trust) throw new Unavailable('打开 Cursor 长会话所在项目需要变更项目的信任状态');
  }
  await c.open(target);
}

async function cursorHistory(c, target) {
  const { b } = c;
  const items = "({ids:lastChat.items.map(i=>i.i),thread:lastChat.thread,sel:viewSel,cursor:historyCursor,earlier:lastChat.earlier})";
  const domIds = "[...document.querySelectorAll('#items > [data-i]')].map(row=>row.dataset.i)";
  const cached = [];
  const first = await b.read(items);
  b.traceHistory = true;
  try {
    while (await b.has('#cachedMore')) {
      const before = await b.read(domIds), start = b.events.length;
      await b.click('#cachedMore');
      const after = await b.wait(`(() => { const ids=${domIds};
        return ids.length>${before.length}&&!historyRendering?ids:null; })()`, 'Cursor 展开更早的本地缓存');
      c.equal(await b.read('lastChat.thread'), target.thread, '本地缓存展开保留原生会话身份');
      c.equal(new Set(after).size, after.length, '本地缓存展开没有重复 ID');
      c.check(before.every(id => after.includes(id)), '本地缓存展开保留原有消息');
      c.check(!b.events.slice(start).some(event => event.type === 'history-request'), '本地展开未请求原生分页');
      cached.push({ initial: before.length, after: after.length });
    }
    const before = await b.read(items);
    if (!before.earlier || !before.cursor || !await b.has('#older'))
      throw new Unavailable('所选 Cursor long 样本没有更早的原生页，需登记超出首屏的真实会话');
    c.equal(before.thread, target.thread, '原生分页起点属于指定 Cursor threadId');
    c.equal(before.cursor, first.cursor, '本地展开保持原生游标');
    const start = b.events.length;
    await b.click('#older');
    const requests = () => b.events.slice(start).filter(event => event.type === 'history-request' && event.sel === before.sel);
    const request = await b.wait(() => requests()[0], '真实触控发送 Cursor 原生历史请求');
    const matches = event => event.requestId === request.requestId && event.sel === request.sel && event.socket === request.socket;
    const done = await b.wait(() => b.events.slice(start).find(event => event.type === 'historyDone' && matches(event)), 'Cursor 原生历史结束回执');
    c.check(!done.error && !done.pending, `匹配的 Cursor 原生分页成功${done.error ? '：' + done.error : ''}`);
    const page = b.events.slice(start).find(event => event.type === 'historyPage' && matches(event));
    c.check(!!page?.ids.length, '同一请求收到真实原生历史页');
    c.equal(request.before, before.cursor, '原生请求使用首屏的更早游标');
    c.equal(page.thread, target.thread, '原生返回页归属精确 Cursor threadId');
    c.check(!!page.before && page.before !== before.cursor, '原生返回页推进更早的游标');
    const firstIds = new Set(before.ids), pageIds = new Set(page.ids);
    const olderIds = [...pageIds].filter(id => !firstIds.has(id));
    c.check(olderIds.length > 0, '原生回执携带首屏以外的消息 ID');
    await b.wait(`lastChat?.thread===${attr(target.thread)}&&lastChat.items.length>${before.ids.length}
        &&!historyRequest&&!historyRendering`, '真实 Cursor 历史插入结束');
    const after = await b.read(items);
    c.equal(after.sel, before.sel, '历史插入保持原选择');
    c.equal(after.cursor, page.before, '当前游标更新为原生返回的更早游标');
    c.equal(new Set(after.ids).size, after.ids.length, '原生页与首屏按消息 ID 去重');
    c.check(before.ids.every(id => after.ids.includes(id)), '原生分页保留首屏消息');
    c.check(olderIds.every(id => after.ids.includes(id)), '真实原生页的新增消息进入同一会话');
    c.check(after.ids.filter(id => !firstIds.has(id)).every(id => pageIds.has(id)), '新增消息 ID 全部来自匹配的原生历史页');
    c.check((await b.read(domIds)).some(id => olderIds.includes(id)), '真实页面渲染了更早页的消息');
    c.equal(requests().length, 1, '一次历史触控只发出一个原生分页请求');
    const screenshot = await b.screenshot('cursor-native-history');
    return { source: 'native', thread: target.thread, cached, initial: before.ids.length, after: after.ids.length,
      olderIds, request, page, done, cursor: after.cursor, screenshot };
  } finally { b.traceHistory = false; }
}

async function taskList(c, app) {
  const slots = ['tasks', 'A', 'long'].filter(slot => c.options.targets?.[app]?.[slot]);
  let target, task, receipt, unavailable;
  for (const slot of slots.length ? slots : ['A']) {
    try { target = await c.target(app, slot); }
    catch (error) {
      if (!(error instanceof Unavailable)) throw error;
      unavailable = error;
      continue;
    }
    await c.open(target);
    await c.b.wait(`lastChat?.thread===${attr(target.thread)}&&!chatStale`, '任务样本原生正文已就绪');
    task = await c.b.read(`lastChat?.thread===${attr(target.thread)}&&lastChat.items.findLast(item=>item.k==='tasks')||null`);
    if (task) break;
  }
  if (!task && c.options.suite === 'full' && app === 'codex') {
    target = await c.target(app, 'native-tasks', true);
    await c.ensureCurrent(target);
    const labels = ['Inspect', 'Calculate', 'Verify'].map(step => `${step} ${c.marker}`);
    const prompt = `Use the native update_plan tool now with these exact three steps in order: ${labels.join(', ')}. `
      + 'Initially mark only the first in_progress. Inspect the empty working directory, calculate 17 + 25, and verify the result. '
      + 'Use update_plan again to mark all three steps completed. Do not edit files. Finish with the numeric result.';
    receipt = await c.sendGeneration(target, prompt);
    task = await c.b.read(`lastChat?.thread===${attr(target.thread)}&&lastChat.items.findLast(item=>item.k==='tasks')||null`);
    if (!task) throw new Unavailable('已取得 Codex 原生发送回执，本轮未取得原生任务清单');
    c.equal(JSON.stringify(task.items?.map(item => item.t)), JSON.stringify(labels), '真实原生任务清单保留指定的三个步骤');
    c.equal(task.done, labels.length, '原生计划工具最终标记所有步骤完成');
  }
  if (!task) throw new Unavailable('没有取得原生任务清单，请用 --targets 登记 tasks、A 或 long 会话' + (unavailable ? `。${unavailable.message}` : ''));
  c.check(Array.isArray(task.items) && task.items.length > 0, '原生清单提供实际任务项');
  c.equal(task.done, task.items.filter(item => item.status === 'done').length, '进度与任务状态一致');
  c.equal(task.total, task.items.length, '任务总数与清单一致');
  const { b } = c, selector = '#items details' + by('data-task', task.i);
  const summary = selector + '>summary', open = `document.querySelector(${attr(selector)})?.open`;
  await b.wait(`!!document.querySelector(${attr(summary)})`, '原生任务清单已渲染');
  const original = await b.read(open);
  const verifyItems = async () => {
    const dom = await b.read(`(()=>{const row=document.querySelector(${attr(selector)});return {
      summary:row.querySelector('summary').textContent.trim(),
      items:[...row.querySelectorAll('.tlist>li')].filter(item=>item.checkVisibility()).map(item=>({t:item.querySelector('.tt').textContent,status:item.className}))};})()`);
    c.check(dom.summary.endsWith(` ${task.done}/${task.total}`), '实际标题显示原生 done/total');
    c.equal(JSON.stringify(dom.items), JSON.stringify(task.items.map(({ t, status }) => ({ t, status }))), '展开项数、文本与原生状态一致');
  };
  try {
    if (!original) await b.click(summary);
    await b.wait(open, '实际展开原生任务清单');
    await verifyItems();
    await b.home(); await c.open(target);
    await b.wait(open, '同会话重新进入后保持展开');
    await verifyItems();
    await b.click(summary);
    await b.wait(`${open}===false`, '真实点击折叠原生任务清单');
    await b.home(); await c.open(target);
    await b.wait(`${open}===false`, '同会话重新进入后保持折叠');
  } finally {
    if (await b.has(summary) && await b.read(open) !== original) await b.click(summary);
  }
  if (receipt) c.assertSingleDispatch(receipt);
  return { source: receipt ? 'generated' : 'registered-or-existing', thread: target.thread, task: task.i, done: task.done, total: task.total, receipt };
}

async function devinHistoryPages(c, target) {
  const { b } = c, sample = '({ids:lastChat.items.map(row=>row.i),before:historyCursor,thread:lastChat.thread})';
  let current = await b.read(sample);
  const initial = current;
  const pages = [];
  const trace = b.traceHistory;
  b.traceHistory = true;
  try {
    for (let page = 0; page < 2 && current.before > 0; page++) {
      if (!await b.has('#older')) throw new Unavailable('当前 Devin 正文还没有可点击的原生分页入口');
      const start = b.events.length, sel = await b.read('viewSel');
      const cursor = `acp${current.before}`;
      await b.click('#older');
      const request = await b.wait(() => b.events.slice(start).find(row => row.type === 'history-request' && row.sel === sel
        && row.before === cursor && row.requestId), '同一 Devin 会话的真实历史请求');
      const sameRequest = row => row.sel === sel && row.requestId === request.requestId && row.socket === request.socket;
      const result = await b.wait(() => b.events.slice(start).find(row => row.type === 'historyPage' && sameRequest(row)),
        '原生 Devin 历史页', undefined, () => {
          const failed = b.events.slice(start).find(row => row.type === 'historyDone' && sameRequest(row) && row.error);
          return failed && new Error(failed.error);
        });
      c.equal(result.thread, target.thread, '原生历史页属于同一线程');
      c.check(result.before < current.before && result.ids.length > 0, '原生历史游标倒退并带来真实条目');
      const next = await b.wait(`!historyRequest&&!historyRendering&&historyCursor===${result.before}&&${sample}`, '实际正文已合并原生历史页');
      c.equal(next.thread, target.thread, '正文线程没有改变');
      c.equal(new Set(next.ids).size, next.ids.length, '历史没有重复消息');
      const tail = next.ids.filter(id => current.ids.includes(id));
      c.equal(JSON.stringify(tail), JSON.stringify(current.ids), '加载后保留原尾部身份和顺序');
      c.check(next.ids.length > current.ids.length, '实际可读历史增加');
      pages.push({ request, before: result.before, returned: result.ids.length, total: next.ids.length });
      current = next;
    }
  } finally { b.traceHistory = trace; }
  if (!pages.length) throw new Unavailable('所选真实 Devin 会话的原生历史不足一页');
  return { thread: target.thread, initial: initial.ids.length, pages };
}

async function richNodes(c, native, sample) {
  const { b } = c;
  const { markdown, expected, heading, code, inline, block, url, link } = sample;
  c.check(native.text.includes('```javascript\n' + code + '\n```'), '原生回复保留 JavaScript 语言围栏及完整代码');
  c.check(native.text.includes(`$${inline}$`) && native.text.includes(`$$${block}$$`), '原生回复保留行内和块级公式');
  c.check(native.text.includes(`[${link}](${url})`) && native.text.includes(heading), '原生回复保留 HTTPS 链接和标题');
  for (const [, value] of expected) c.check(native.text.includes(value), `原生回复包含 ${value}`);
  const selector = '#items .msg.assistant' + by('data-i', native.id);
  const nodes = await b.wait(`(()=>{const row=document.querySelector(${attr(selector)});
    if(!row)return null;
    const codeBox=[...row.querySelectorAll('.codebox')].find(box=>box.querySelector('pre')?.textContent.trim()===${attr(code)});
    const pre=codeBox?.querySelector('pre'),copy=codeBox?.querySelector('button.copy');
    return {text:Object.fromEntries(${JSON.stringify(expected)}.map(([tag])=>[tag,
      [...row.querySelectorAll(tag)].map(node=>node.textContent.trim())])),
      table:[...row.querySelectorAll('table')].filter(node=>node.checkVisibility()).map(table=>({
        headers:[...table.querySelectorAll('th')].map(node=>node.textContent.trim()),
        cells:[...table.querySelectorAll('td')].map(node=>node.textContent.trim())})),
      code:pre&&pre.textContent.trim(),copy:!!copy&&copy.type==='button'&&!copy.disabled&&copy.checkVisibility(),
      math:[...row.querySelectorAll('.math[data-tex]')].map(el=>({element:el.localName,tex:el.dataset.tex,
        katex:!!el.querySelector('.katex')&&!el.querySelector('.katex-error')})),
      links:[...row.querySelectorAll('a[href]')].map(a=>({href:a.href,protocol:a.protocol,text:a.textContent,rel:[...a.relList].sort()}))};
  })()`, '同一原生回复的手机正文');
  for (const [tag, value] of expected)
    c.check(nodes.text[tag].includes(value), `手机正文将 ${value} 渲染为 ${tag}`);
  c.check(nodes.table.some(table => table.headers.includes(sample.headingCell) && table.cells.includes(sample.bodyCell)),
    '同一张可见表格包含原生表头与数据单元格');
  c.equal(nodes.code, code, '代码块真实呈现完整代码');
  c.check(nodes.copy, '代码块有可见且启用的复制按钮');
  for (const [element, tex] of [['span', inline], ['div', block]])
    c.check(nodes.math.some(node => node.element === element && node.tex === tex && node.katex), `KaTeX 实际渲染 ${element} 公式 ${tex}`);
  const external = nodes.links.find(node => node.href === url && node.text === link);
  c.check(external?.protocol === 'https:' && external.rel.includes('noopener') && external.rel.includes('noreferrer'),
    '外链使用 HTTPS 且实际包含 noopener 和 noreferrer');
  return { nodes, health: await c.assertRenderedHealth({ rowId: native.id, expectedText: markdown }) };
}

async function exerciseThought(c, thoughts) {
  const think = thoughts.find(item => item.expandable);
  if (!think) return { status: 'not-tested', reason: '本轮没有带正文的原生思考块', native: thoughts.map(item => item.id) };
  const { b } = c, row = '#items .thinking' + by('data-i', think.id), button = row + ' [data-think]';
  const hidden = `document.querySelector(${attr(row + ' .thb')})?.hidden`;
  await b.wait(`!!document.querySelector(${attr(button)})`, '同一轮的原生思考控件');
  const original = await b.read(hidden);
  try {
    if (!original) await b.click(button);
    await b.wait(`${hidden}===true`, '真实点击收起思考正文');
    await b.click(button);
    await b.wait(`${hidden}===false&&!!document.querySelector(${attr(row + ' .thb')}).textContent.trim()
      &&!document.querySelector(${attr(row + ' .thb')}).classList.contains('loading')`, '真实点击展开并呈现思考正文');
  } finally {
    if (await b.read(hidden) !== original) await b.click(button);
  }
  return { status: 'passed', id: think.id };
}

export default [
  { id: 'conversation.codex-empty-reasoning', title: '旧 Codex 会话空思考不占首屏名额，正文及历史保持可见', refs: ['F07', 'F18', 'R07'], mode: 'read', apps: ['codex'], async run(c, app) {
    const target = await c.target(app, 'long'); await c.open(target);
    const first = await c.b.read('({items:lastChat.items.map(i=>({id:i.i,k:i.k,text:i.t,order:i.order})),earlier:lastChat.earlier})');
    if (!first.earlier) throw new Unavailable('该原生会话未超出首屏分页范围，需要真实长会话');
    const extra = Math.max(0, first.items.length - 60);
    c.check(first.items.length >= 60 && first.items.slice(0, extra).every(item => item.k === 'human' && item.order === first.items[extra].order),
      '首屏保留 60 条有效内容，以及同一页首轮次的用户消息');
    c.check(first.items.some(item => item.k === 'assistant' && item.text?.trim()), '旧样本首屏有助手正文');
    c.check(!first.items.some(item => item.k === 'thinking' && !item.text?.replace(/^思考\s*/, '').trim()), '空思考未占分页名额');
    await c.b.wait("document.getElementById('items').textContent.trim().length>0", '旧样本正文实际呈现');
    await c.b.click('#older');
    await c.b.wait(`lastChat?.thread===${attr(target.thread)}&&lastChat.items.length>${first.items.length}&&!historyRequest&&!historyRendering`, '旧样本有效历史呈现完成');
    const after = await c.b.read('({ids:lastChat.items.map(i=>i.i),thread:lastChat.thread})');
    c.equal(after.thread, target.thread, '分页不改变所属会话');
    c.equal(new Set(after.ids).size, after.ids.length, '追加历史没有重复条目');
    c.check(after.ids.length > first.items.length, '追加历史包含更早有效内容');
    return { first: first.items.length, after: after.ids.length };
  } },
  { id: 'conversation.tasks', title: '原生任务清单、完成进度及折叠状态', refs: ['F07', 'F18'], mode: 'read', apps: true, async run(c, app) {
    return taskList(c, app);
  } },
  { id: 'conversation.subtasks', title: '子 Agent 执行内容与父会话归属', refs: ['F07', 'F18'], mode: 'read', apps: true, async run(c, app) {
    return withTools(c, app, async target => {
      const parent = target.thread;
      const child = `lastChat?.thread===${attr(parent)}&&lastChat.items.find(item=>item.children?.length||item.agents?.length||item.childId)||null`;
      let tool = await c.b.read(child);
      while (!tool && await c.b.has('#older')) {
        await c.b.click('#older');
        await c.b.wait(`lastChat?.thread===${attr(parent)}&&!historyRequest&&!historyRendering`, '查找原生子任务历史页');
        tool = await c.b.read(child);
      }
      if (!tool) throw new Unavailable('当前样本没有子 Agent，需登记包含子任务的 long 样本');
      const row = '#items ' + by('data-i', tool.i);
      if (tool.agents?.length && !tool.children?.length) {
        try {
          await c.b.click(row + ' [data-codex-agent]');
          await c.b.wait(`windowReady&&lastChat?.thread===${attr(tool.agents[0].id)}&&!chatStale`, '原生子会话正文');
          c.check(await c.b.read(`lastChat?.thread===${attr(tool.agents[0].id)}&&lastChat.items.length>0`), '子会话确有执行内容');
        } finally { await c.open(target); }
      } else {
        if (tool.lazy && !tool.details) await c.b.click(row + ' [data-ttoggle]');
        await c.b.wait(`document.querySelector(${attr(row)})?.querySelector('.taskChildren details .msg')`, '原生子 Agent 执行内容');
        await c.b.click(row + ' .taskChildren details>summary');
        c.equal(await c.b.read('lastChat.thread'), parent, '查看内嵌子任务不切换父会话');
      }
      return { parent, tool: tool.i };
    });
  } },
  { id: 'conversation.codex-diff', title: 'Codex 原生修改、新建文件的差异区块和行数', refs: ['F07', 'F10', 'F18'], mode: 'generate', apps: ['codex'], async run(c, app) {
    const target = await c.target(app, 'diff', true), file = path.join(target.root, 'existing.txt'), added = path.join(target.root, 'added.txt');
    const lines = Array.from({ length: 30 }, (_, i) => 'unchanged line ' + i); lines[15] = 'old value';
    await fs.writeFile(file, lines.join('\n') + '\n'); await c.open(target);
    if (await c.b.read("document.getElementById('composerFold').getAttribute('aria-expanded')==='false'")) await c.b.click('#composerFold');
    await c.send(target, '我现在确认以下两处测试文件修改，请直接执行。只用 apply_patch 将 existing.txt 的 old value 改成 new value，并新建 added.txt，内容严格为 alpha 和 beta 两行，各以换行结束。不要修改其他文件，不要提交。完成后只回复 DIFF_DONE。');
    const expected = [...lines]; expected[15] = 'new value';
    c.equal(await fs.readFile(file, 'utf8'), expected.join('\n') + '\n', '真实旧文件只修改指定行');
    c.equal(await fs.readFile(added, 'utf8'), 'alpha\nbeta\n', '真实新文件有两行');
    const ids = await c.b.read("lastChat.items.filter(i=>i.kind==='edit'&&i.src==='codex').map(i=>i.i)");
    c.check(ids.length>0, '实际出现原生文件修改条目');
    let adds = 0, dels = 0; const paths = new Set();
    for (const id of ids) {
      const row = '#items ' + by('data-i', id); await c.b.click(row + ' [data-ttoggle] .chev');
      const edit = await c.b.wait(`lastChat.items.find(i=>i.i===${attr(id)}&&i.details)||null`, '原生差异详情');
      c.check(edit.add != null && edit.del != null, '差异行数来自真实原生数据');
      c.check(!edit.diff.some(([, text])=>text==='unchanged line 0'||text==='unchanged line 29'), '未展示远处的未改动代码');
      c.check(await c.b.has(row + ' .tdiff'), '真实页面展示差异区块');
      for (const [kind, text] of edit.diff) if (kind==='…'&&/existing\.txt$|added\.txt$/.test(text)) paths.add(path.basename(text));
      adds += edit.add; dels += edit.del; await c.b.click(row + ' [data-ttoggle] .chev');
    }
    c.equal(adds, 3, '合计三行新增'); c.equal(dels, 1, '合计一行删除');
    c.check(paths.has('existing.txt')&&paths.has('added.txt'), '两份文件都有差异详情');
    c.check(await c.b.read('!lastChat.questions?.requests?.length'), '已完成的修改条目没有被误认作待回答问题');
    return { adds, dels, files: [...paths] };
  } },
  { id: 'conversation.body', title: '正文与原生摘要归属一致', refs: ['F07', 'R06', 'F17'], mode: 'read', apps: true, async run(c, app) {
    const target = await c.target(app); const state = await c.open(target), native = await c.preview(target);
    c.equal(state.thread, target.thread, '正文读取正确会话'); c.equal(native.threadId, target.thread, '原生摘要读取同一会话');
    const ids = await c.b.read("lastChat.items.filter(item=>item.k==='human'||item.k==='assistant').map(item=>item.i)");
    if (!ids.length) throw new Unavailable('所选会话没有正文，需配置包含消息的 A 样本');
    const rendered = await c.b.wait(`Array.from(document.querySelectorAll('#items .msg[data-i]'))
      .find(row=>${JSON.stringify(ids)}.includes(row.dataset.i))?.dataset.i`, '真实正文消息节点属于当前会话');
    return { items: ids.length, rendered, health: await c.assertRenderedHealth() };
  } },
  { id: 'conversation.rich-rendering', title: '真实原生回复的 Markdown 语义节点与渲染健康', refs: ['F07', 'F18'], mode: 'generate', apps: ['codex', 'cursor', 'opencode'], async run(c, app) {
    const target = await c.target(app, 'rich-rendering', true);
    await c.ensureCurrent(target);
    const marker = 'QA' + c.marker.slice(-12).replace(/[^a-z0-9]/gi, '');
    const heading = 'Heading ' + marker, emphasis = 'Strong ' + marker, listing = 'List ' + marker;
    const headingCell = 'Header ' + marker, bodyCell = 'Cell ' + marker, code = `const ${marker} = "<div>";`;
    const inline = 'x^2+1', block = '\\sum_{n=1}^{3} n = 6';
    const link = 'Link ' + marker, url = `https://example.invalid/${marker}`;
    const markdown = [`## ${heading}`, '', `**${emphasis}**`, '', `- ${listing}`, '',
      `| ${headingCell} |`, '| --- |', `| ${bodyCell} |`, '', '```javascript', code, '```', '',
      `Inline: $${inline}$`, '', `$$${block}$$`, '', `[${link}](${url})`].join('\n');
    const prompt = 'Do not use tools or write files. Reply with exactly the Markdown below, without adding prose or wrapping the whole reply in a code fence. Preserve the table and the fenced code block.\n\n' + markdown;
    const receipt = await c.sendGeneration(target, prompt);
    const reply = `(()=>{
      if(lastChat?.thread!==${attr(target.thread)}||chatStale||lastChat.busy)return null;
      const items=lastChat.items, human=items.findIndex(item=>item.k==='human'&&item.i===${attr(receipt.ids[0])});
      if(human<0)return null;
      const turn=items.slice(human+1), reply=turn.findLast(item=>item.k==='assistant'&&item.t?.includes(${attr(marker)}));
      return reply?{id:reply.i,text:reply.t,thoughts:turn.filter(item=>item.k==='thinking')
        .map(item=>({id:item.i,expandable:!!(item.more||item.t?.split('\\n').slice(1).join('').trim())}))}:null;
    })()`;
    const native = await c.b.wait(reply, '同一原生轮次返回带标记的 Markdown');
    const expected = [['h2', heading], ['strong', emphasis], ['ul>li', listing], ['table th', headingCell], ['table td', bodyCell]];
    const sample = { markdown, expected, heading, headingCell, bodyCell, code, inline, block, url, link };
    const live = await richNodes(c, native, sample);
    const thought = await exerciseThought(c, native.thoughts);
    c.b.steps.push({ action: 'rich-rendering-live', reply: native.id, ...live, thought });
    const cold = await c.coldRead(target, native), reopened = await c.b.wait(reply, '冷回读拿到同一轮 Markdown 正文');
    c.equal(reopened.id, native.id, '冷回读保留原生回复 ID');
    c.equal(reopened.text, native.text, '冷回读保留完整原生 Markdown');
    const reloaded = await richNodes(c, reopened, sample);
    c.assertSingleDispatch(receipt);
    return { receipt, reply: native.id, nativeText: native.text, live, thought, cold: { ...cold, ...reloaded } };
  } },
  { id: 'conversation.touch-scroll', title: '竖屏通过触控滚动与回到最新', refs: ['F07', 'F18', 'R07'], mode: 'read', apps: true, async run(c, app) {
    if (!c.options.mobile) throw new Unavailable('需要手机视口与真实页面触控');
    const target = await c.target(app, 'long'); await c.open(target);
    const position = "document.getElementById('list').scrollTop";
    const bottom = await c.b.read(position);
    if (bottom < 100) throw new Unavailable('当前会话没有足够的原生消息可滑动');
    await c.b.swipe('#list', 'down');
    await c.b.wait(`${position}<${bottom}-30`, '竖屏触控确实改变视口位置');
    c.equal(await c.b.read('lastChat.thread'), target.thread, '滑动仍处于同一原生会话');
    const scrollState = '({top:list.scrollTop,max:list.scrollHeight-list.clientHeight,mode:scrollMode,momentum:chatMomentum,animation:!!chatMotionFrame,position:list.style.overflowY})';
    c.b.steps.push({ action: 'before-latest', ...await c.b.read(scrollState) });
    await c.b.click('#toBottom');
    try {
      c.check(await c.b.wait("(()=>{const e=document.getElementById('list');return e.scrollHeight-e.clientHeight-e.scrollTop<=4})()", '点最新后回到底部'), '真实滚动区域已回到底部');
    } finally { c.b.steps.push({ action: 'after-latest', ...await c.b.read(scrollState) }); }
    return { thread: target.thread, bottom };
  } },
  { id: 'conversation.history', title: '历史分页、消息身份及首屏不变', refs: ['F07', 'F18', 'R07', 'S04'], mode: 'read', apps: true, async run(c, app) {
    const target = await c.target(app, 'long');
    if (app === 'cursor') {
      await openCursorHistory(c, target);
      return cursorHistory(c, target);
    }
    await c.open(target);
    while (await c.b.has('#cachedMore')) {
      const ids = "[...document.querySelectorAll('#items > [data-i]')].map(row=>row.dataset.i)";
      const before = await c.b.read(ids);
      await c.b.click('#cachedMore');
      const after = await c.b.wait(`(() => { const ids=${ids}; return ids.length>${before.length}&&!historyRendering?ids:null; })()`, '更早的本地历史呈现');
      c.equal(await c.b.read('lastChat.thread'), target.thread, '本地分页保留原生会话身份');
      c.equal(new Set(after).size, after.length, '本地翻页没有重复条目');
      c.check(before.every(id => after.includes(id)), '本地翻页保留原有消息');
      if (app !== 'devin') return { source: 'cached', initial: before.length, after: after.length };
    }
    if (app === 'devin') return devinHistoryPages(c, target);
    const before = await c.b.read('({ids:lastChat.items.map(i=>i.i),earlier:lastChat.earlier,cursor:lastChat.historyBefore})');
    if (!await c.b.has('#older')) throw new Unavailable('所选会话没有更早历史；需要 --targets 配置 long 会话');
    const backend = app === 'codex' && await c.b.read("viewSel.startsWith('codex|backend|')");
    const backendWindow = async limit => {
      const opening = await c.b.read(`(() => {
        const items=lastChat.items, start=Math.max(0,items.length-${limit});
        return items.slice(0,start).every(item=>item.k==='human'&&item.order===items[start].order);
      })()`);
      c.check(opening, '超出后台分页预算的记录均为页首轮次的用户消息');
    };
    if (backend) {
      c.check(before.ids.length >= 60, 'Codex 后台首屏包含最近 60 条记录');
      await backendWindow(60);
    }
    await c.b.click('#older');
    await c.b.wait(`!historyRequest&&!historyRendering&&lastChat.items.length > ${before.ids.length}`, '新增历史条目');
    const after = await c.b.read('({ids:lastChat.items.map(i=>i.i),thread:lastChat.thread,cursor:historyCursor})');
    c.equal(after.thread, target.thread, '分页不改变会话'); c.equal(new Set(after.ids).size, after.ids.length, '历史按 ID 去重');
    c.check(after.ids.length > before.ids.length, '加载后确实增加历史条目');
    c.check(before.ids.every(id => after.ids.includes(id)), '分页保留原来尾部消息');
    if (backend) await backendWindow(220);
    return { initial: before.ids.length, after: after.ids.length, cursor: after.cursor };
  } },
  { id: 'conversation.details', title: '工具与文件差异实际展开和收起', refs: ['F07', 'F18', 'R08'], mode: 'read', apps: true, async run(c, app) {
    return withTools(c, app, async () => {
      const tools = await c.b.read(`(() => {
        const found = new Map();
        for (const item of lastChat?.items || []) {
          const selector = '#items [data-i="'+CSS.escape(item.i)+'"]';
          const expandable = item.kind==='command'&&(item.lazy||item.cmd||item.output)
            || item.kind==='edit'&&(item.lazy||item.diff?.length||item.output);
          if (expandable && !found.has(item.kind) && document.querySelector(selector+' [data-ttoggle] .chev'))
            found.set(item.kind, {id:item.i,kind:item.kind,row:selector});
        }
        return [...found.values()];
      })()`);
      if (!tools.length) throw new Unavailable('当前首屏没有可展开的命令或差异，需要含对应工具的 long 会话');
      for (const { row } of tools) {
        const toggle = row + ' [data-ttoggle] .chev';
        const details = row + ' .tcmd, ' + row + ' .tdiff', open = `document.querySelector(${attr(row)})?.classList.contains('open')`;
        const initial = await c.b.wait(`(() => {const row=document.querySelector(${attr(row)});return row&&{open:row.classList.contains('open')};})()`, '指定工具行已渲染');
        try {
          if (initial.open) await c.b.click(toggle);
          c.check(await c.b.wait(`${open}===false`, '指定工具收起'), '指定工具确实处于收起状态');
          await c.b.click(toggle);
          await c.b.wait(`${open}&&[...document.querySelectorAll(${attr(details)})].some(el=>el.textContent.trim())`, '指定工具详情实际加载');
          c.check(await c.b.has(details), '指定工具展开后的正文可见');
          await c.b.click(toggle);
          c.check(await c.b.wait(`${open}===false`, '指定工具再次收起'), '指定工具可再次收起');
        } finally {
          if (await c.b.has(toggle) && await c.b.read(open) !== initial.open) await c.b.click(toggle);
        }
      }
      return { items: tools.map(({ id, kind }) => ({ id, kind })) };
    });
  } },
  { id: 'conversation.layout', title: '横竖屏工具与输入区域不越界', refs: ['F07', 'F15', 'R03', 'R08'], mode: 'read', apps: true, async run(c, app) {
    return withTools(c, app, async () => {
    const sizes = [];
    if (!await c.b.has('#items .toolrow')) throw new Unavailable('当前会话没有工具容器，需配置含工具的 long 样本');
    try { for (const [width, height] of [[402, 874], [874, 402]]) {
      await c.b.viewport(width, height);
      await c.b.settled();
      const measured = await c.b.read(`(()=>{const bounds=document.getElementById('items').getBoundingClientRect();return {
        documentOverflow:document.documentElement.scrollWidth-innerWidth,tools:[...document.querySelectorAll('#items .toolrow')].map(e=>({left:e.getBoundingClientRect().left,right:e.getBoundingClientRect().right})),
        composer:(()=>{const r=document.getElementById('text').closest('footer').getBoundingClientRect();return{left:r.left,right:r.right}})(),left:bounds.left,right:bounds.right}})()`);
      c.check(measured.documentOverflow <= 1, '页面没有横向溢出');
      c.check(measured.tools.every(tool => tool.left >= measured.left - 1 && tool.right <= measured.right + 1), '工具调用容器位于正文范围');
      c.check(measured.composer.left >= -1 && measured.composer.right <= width + 1, '输入区域位于视口范围');
      sizes.push({ width, height, tools: measured.tools.length });
    } } finally { await c.b.viewport(c.original.width, c.original.height); await c.b.settled(); }
    return { sizes, evidence: 'Chrome 尺寸模拟，非手机安全区验收' };
    });
  } },
  { id: 'conversation.empty-bubbles', title: 'OpenCode 完成后无空助手气泡', refs: ['F17', 'F18', 'R10'], mode: 'read', apps: ['opencode'], async run(c, app) {
    await c.open(await c.target(app));
    const empty = await c.b.read("lastChat.items.filter(i=>i.k==='assistant'&&!i.live&&!i.t?.trim()&&!i.h?.trim()&&!i.images?.length&&!i.b?.length&&!i.actions?.length).map(i=>i.i)");
    c.equal(empty.length, 0, '纯空且已结束的助手条目被排除'); return { empty: empty.length };
  } },
];
