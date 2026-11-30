import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';

export default [
  { id: 'questions.answer', title: '真实问题、切换保留和回答', refs: ['F09', 'X06'], mode: 'generate', apps: true, async run(c, app) {
    const a = await c.target(app, 'questions', true), b = await c.target(app, 'B', true); await c.open(a);
    if (app === 'cursor') {
      const modes = await c.menu('mode');
      const plan = modes.find(item => /^plan$/i.test(item.label) && !item.disabled);
      if (!plan) throw new Unavailable('独立 Cursor 会话的原生模式菜单没有 Plan');
      if (!plan.checked) await c.b.click(`#sheet [data-kind="mode"]${by('data-label', plan.label)}`);
      await c.b.wait(`lastChat?.thread===${attr(a.thread)}&&lastChat.mode===${attr(plan.label)}`, 'Cursor 原生 Plan 模式回执');
      await c.b.dismiss();
    }
    if (app === 'codex' && !await c.b.read('lastChat.codex?.plan')) {
      if (await c.b.read("document.getElementById('composerFold').getAttribute('aria-expanded')==='false'")) await c.b.click('#composerFold');
      await c.b.click('#add');
      if (!await c.b.has('#sheet [data-add="plan"]')) throw new Unavailable('当前 Codex 会话没有 Plan 入口');
      await c.b.click('#sheet [data-add="plan"]');
      await c.b.wait('lastChat.codex?.plan===true', '原生计划模式回执');
    }
    const previousRun = app === 'cursor' ? await c.b.read('lastChat?.performance?.runId||""') : '';
    const sent = await c.send(a, app === 'cursor'
      ? `立即调用 Cursor 内置 AskQuestion（ask_question）询问「${c.marker} 选择哪个测试值？」选项 QA_ONE 和 QA_TWO，随后等待回答。若当前模式未提供该工具，只回复 TOOL_UNAVAILABLE 并结束。不要搜索工具或文件，不要尝试 MCP、终端或其他工具。`
      : `请调用原生提问工具问一个问题：${c.marker} 选择哪个测试值？选项为 QA_ONE 和 QA_TWO。调用提问工具后等待回答。不要运行其他工具或修改文件。`, { complete: false });
    const outcome = await c.b.wait(app === 'cursor'
      ? `lastChat?.thread===${attr(a.thread)}&&(lastChat.questions?.id&&lastChat.questions.list?.some(q=>q.text.includes(${attr(c.marker)}))
        ?'question':!lastChat.busy&&lastChat.performance?.runId&&lastChat.performance.runId!==${attr(previousRun)}?'completed':null)`
      : app === 'devin'
        ? `lastChat.questions?.requests?.some(r=>r.id.startsWith('devin-elicitation:')&&r.text.includes(${attr(c.marker)}))
          ? 'question' : !lastChat.busy ? 'completed' : null`
        : "(lastChat.questions?.requests?.length||lastChat.questions?.list?.length||lastChat.items.some(i=>i.k==='opencodeQuestion'))?'question':!lastChat.busy?'completed':null", '原生问题或本轮结束', c.options.generationTimeout);
    if (outcome === 'completed') throw new Unavailable('模型已完成但没有产生原生问题；普通文本问句不能计为问题卡片通过');
    if (app !== 'opencode') c.check(await c.b.has('#qnBar .qnCard'), '原生问题卡片实际可见');
    const draft = '#qnBar input[data-request^="async:"][data-field]:not([type="password"]):not(:disabled)';
    const edited = await c.b.has(draft);
    if (edited) await c.b.fill(draft, 'QA_ONE');
    const choiceValues = "JSON.stringify([...document.querySelectorAll('#qnBar .qnChoices')].map(el=>[el.dataset.field,questionFieldValue(el)]))";
    let selectedChoices;
    if (app === 'devin') {
      const groups = await c.b.read("[...document.querySelectorAll('#qnBar .qnChoices')].map(el=>({n:el.dataset.field,values:[...el.querySelectorAll('input')].map(input=>input.value)}))");
      if (!groups.length) throw new Unavailable('本轮 Devin 原生问题没有枚举字段，不能验收平铺选项');
      c.check(!await c.b.has('#qnBar select[data-field]'), 'Devin 选项直接显示，无需打开下拉框');
      for (const group of groups) {
        const value = group.values.find(value => value === 'QA_ONE') || group.values[0];
        await c.b.click(`#qnBar .qnChoices[data-field=${attr(group.n)}] label:has(input[value=${attr(value)}])`);
      }
      selectedChoices = await c.b.read(choiceValues);
    }
    const identity = `JSON.stringify(lastChat?.questions?.requests?.map(r=>r.id)
      ||lastChat?.questions?.list?.map(r=>[r.text,r.options.map(o=>o.label)])
      ||lastChat?.items?.filter(i=>i.k==='opencodeQuestion').map(i=>i.requestID)||[])`;
    const before = await c.b.read(identity);
    const nativeQuestionId = app === 'cursor' ? await c.b.read('lastChat.questions?.id') : '';
    c.check(before !== '[]', '已读取实际原生问题身份');
    if (app === 'codex') {
      const card = await c.expand(a);
      await c.b.wait(`ovRecs().find(r=>r.comp===${attr(a.comp)}&&r.threadId===${attr(a.thread)})?.state==='wait'`, '问题卡片待确认状态');
      const badge = await c.b.read(`document.querySelector(${attr(card + ' .ov-badge')}).textContent`);
      c.check(!/\d{1,2}:\d{2}|上次|Last:/.test(badge), '卡片状态不附带时间');
    }
    await c.open(b); await c.open(a);
    c.check(await c.b.wait(`${identity}===${attr(before)}`, '返回 A 后恢复原生问题'), 'A 的问题身份没有被 B 替换');
    if (nativeQuestionId) c.equal(await c.b.read('lastChat.questions?.id'), nativeQuestionId, 'Cursor 原生问题 ID 在导航后保持');
    if (selectedChoices) c.equal(await c.b.read(choiceValues), selectedChoices, '返回后保留 Devin 已选答案');
    if (edited) c.equal(await c.b.read(`document.querySelector(${attr(draft)}).value`), 'QA_ONE', '返回后保留本轮问题的未发答案');
    if (await c.b.has('#qnBar [data-request][data-action="0"]')) {
      const request = await c.b.read(app === 'devin'
        ? `lastChat.questions.requests.find(r=>r.id.startsWith('devin-elicitation:')&&r.text.includes(${attr(c.marker)})).id`
        : "document.querySelector('#qnBar [data-request][data-action]').dataset.request");
      if (app === 'devin') {
        const fields = await c.b.read("[...document.querySelectorAll('#qnBar [data-field]')].map(e=>({n:e.dataset.field,tag:e.tagName,options:e.tagName==='SELECT'?[...e.options].map(o=>o.value).filter(Boolean):null}))");
        for (const field of fields) {
          const selector = `#qnBar [data-field="${field.n}"]`;
          if (field.tag === 'FIELDSET') continue;
          if (field.options) await c.b.select(selector, field.options.find(value => value === 'QA_ONE') || field.options[0]);
          else await c.b.fill(selector, 'QA_ONE');
        }
      }
      const answerStart = c.b.events.length;
      const sel = await c.b.read('viewSel');
      await c.b.click(`#qnBar [data-request=${attr(request)}][data-action="0"]`);
      if (app === 'devin') {
        const sent = await c.b.wait(() => c.b.events.slice(answerStart).find(row => row.type === 'devin-question-request'
          && row.sel === sel && row.nativeRequest === request && row.choice === 0), '真实 Devin 原生回答请求');
        const answer = await c.b.wait(() => c.b.events.slice(answerStart).find(row => row.type === 'devin-question-result'
          && row.sel === sel && row.requestId === sent.requestId && row.operationId === sent.operationId), '同一原生回答请求的回执');
        c.check(answer.ok === true && !answer.unknown, answer.error || '原生回答已明确接受');
      }
      if (request.startsWith('async:')) {
        const submit = await c.b.read(`[...document.querySelectorAll('#qnBar [data-request][data-action]')].filter(e=>e.dataset.request===${attr(request)}&&!e.disabled).at(-1)?.dataset.action`);
        if (submit != null) await c.b.click(`#qnBar [data-request=${attr(request)}][data-action=${attr(submit)}]`);
      }
      await c.b.wait('!questionSubmissions.size', '原生回答回执', c.options.timeout);
      await c.b.wait(`!lastChat.questions?.requests?.some(r=>r.id===${attr(request)})`, '原生问题处理后移除', c.options.timeout);
      c.check(await c.b.read(`!lastChat.questions?.requests?.some(r=>r.id===${attr(request)})`), '原生问题回答后移除');
    } else if (await c.b.has('#qnBar [data-qi][data-oi]')) {
      const choices = await c.b.read('lastChat.questions.list.map(q=>q.options.map(o=>o.label))');
      for (const [i, options] of choices.entries()) {
        const choice = app === 'cursor' ? options.indexOf('QA_ONE') : 0;
        c.check(choice >= 0, '原生问题提供所需的 QA_ONE 选项');
        await c.b.click(`#qnBar button[data-qi="${i}"][data-oi="${choice}"]`);
        if (app === 'cursor') await c.b.wait(`!qnPending&&lastChat.questions?.id===${attr(nativeQuestionId)}
            &&lastChat.questions?.list[${i}]?.options[${choice}]?.sel`, '原生选项已选回执');
      }
      if (await c.b.has('#qnBar [data-qpart="submit"]')) await c.b.click('#qnBar [data-qpart="submit"]');
      await c.b.wait('!lastChat.questions?.list?.length&&!questionSubmissions.size', '原生选项提交回执');
      c.check(await c.b.read('!lastChat.questions?.list?.length'), '原生问题已经提交');
    } else if (app === 'opencode' && await c.b.has('[data-opencode-question]')) {
      const request = await c.b.read("document.querySelector('[data-opencode-question]').dataset.opencodeQuestion");
      const count = await c.b.read("document.querySelectorAll('[data-opencode-question] fieldset').length");
      for (let i = 0; i < count; i++) await c.b.click(`[data-opencode-question] fieldset:nth-of-type(${i + 1}) input[type="radio"], [data-opencode-question] fieldset:nth-of-type(${i + 1}) input[type="checkbox"]`);
      await c.b.click('[data-opencode-question] button[type="submit"]:not([name])');
      await c.b.wait(`!openCodeQuestionSubmissions.size&&!lastChat.items.some(i=>i.k==='opencodeQuestion'&&i.requestID===${attr(request)})`, 'OpenCode 问题回执');
      c.check(!await c.b.has(`[data-opencode-question=${attr(request)}]`), 'OpenCode 原生问题回答后移除');
    } else throw new Unavailable('当前原生问题不使用已实现的单选或 OpenCode 问卷入口，需补充该软件真实问卷样本');
    return { thread: a.thread, native: sent.native, nativeQuestionId, answer: 'QA_ONE', textDraftExercised: edited };
  } },
  { id: 'questions.multi', title: '真实 OpenCode 多选问卷与原生提交回执', refs: ['F09', 'X06'], mode: 'generate', apps: ['opencode'], async run(c, app) {
    const target = await c.target(app, 'questions-multi', true); await c.open(target);
    await c.send(target, `用原生 question 工具提出多选测试 ${c.marker}，multiple 必须为 true，提供 QA_ONE、QA_TWO、QA_THREE 三个选项。等待回答。`, { complete: false });
    const request = await c.b.wait("lastChat.items.find(i=>i.k==='opencodeQuestion')||(!lastChat.busy?'completed':null)", '原生问卷或本轮结束', c.options.generationTimeout);
    if (request === 'completed' || request.questions.length !== 1 || request.questions[0].multiple !== true
        || request.questions[0].options.length < 2) throw new Unavailable('本轮模型没有产生所需的原生多选样本');
    const form = `[data-opencode-question=${attr(request.requestID)}]`;
    await c.b.click(`${form} label:nth-of-type(1)`);
    await c.b.click(`${form} label:nth-of-type(2)`);
    c.equal(await c.b.read(`document.querySelector(${attr(form)}).querySelectorAll('input:checked').length`), 2, '两个不同原生选项同时选中');
    await c.b.click(`${form} button[type="submit"]:not([name])`);
    await c.b.wait(`!openCodeQuestionSubmissions.size&&!lastChat.items.some(i=>i.k==='opencodeQuestion'&&i.requestID===${attr(request.requestID)})`, '多选收到同一原生请求的回答回执');
    c.check(!await c.b.has(form), '原生已处理的多选问卷移除');
    return { thread: target.thread, requestId: request.requestID };
  } },
  { id: 'questions.opencode-permission', title: 'OpenCode 同一会话原生权限仅授权一次', refs: ['F09'], mode: 'generate', apps: ['opencode'], async run(c, app) {
    const target = await c.target(app, 'permission', true); await c.open(target);
    const marker = c.marker + '-PERMISSION';
    const shown = await c.b.read('executionRecordsShown()');
    try {
      if (!shown) { await c.b.menu('executionToggle'); await c.b.dismiss(); }
      const sent = await c.send(target, `请调用原生 bash 工具跑 printf '${marker}'，等待单次许可。不要执行其他工具。`, { complete: false });
      const result = await c.b.wait(`lastChat.items.find(i=>i.i?.startsWith('permission:')&&i.cmd?.includes(${attr(marker)}))||(!lastChat.busy?'completed':null)`, '本轮标记的原生权限请求', c.options.generationTimeout);
      if (result === 'completed') throw new Unavailable('本轮没有产生标记命令的原生权限请求');
      const button = `#items button${by('data-item', result.i)}[data-action-id="once"]`, events = c.b.events.length;
      await c.b.click(button);
      await c.b.wait(() => c.b.events.slice(events).find(row => row.type === 'native-permission-ack' && row.item === result.i
        && row.actionId === 'once' && row.sel?.split('|').at(-1) === target.thread), '同一会话和请求的原生允许一次回执');
      if (c.options.mobile) {
        const tool = await c.b.wait(async () => {
          const messages = await c.isolatedOpenCodeMessages(target);
          return messages.filter(row => row.info?.sessionID === target.thread && row.info.parentID === sent.native.messageId)
            .flatMap(row => row.parts || []).find(part => part.type === 'tool' && part.tool === 'bash'
              && part.state?.status === 'completed' && part.state.output?.includes(marker))?.callID;
        }, '已许可命令的原生输出', c.options.generationTimeout);
        c.check(!!tool, '同一原生轮次的 bash 执行后确实返回标记');
      } else {
        const tool = await c.b.wait("lastChat.items.findLast(i=>i.k==='tool'&&i.kind==='command'&&i.status==='completed')", '原生命令完成', c.options.generationTimeout);
        if (!tool.details) await c.b.click(`#items ${by('data-i', tool.i)} [data-ttoggle]`);
        await c.b.wait(`lastChat.items.some(i=>i.i===${attr(tool.i)}&&i.output?.includes(${attr(marker)}))`, '已许可命令的真实输出');
      }
      c.check(!await c.b.has(button), '原生接受后移除同一权限请求');
      await c.finishGeneration(target, '单次权限许可后生成完成');
      return { thread: target.thread, requestId: result.i.slice('permission:'.length) };
    } finally { if (!shown) { await c.b.menu('executionToggle'); await c.b.dismiss(); } }
  } },
  { id: 'questions.approval', title: '原生审批、过期操作及折叠问题', refs: ['F09', 'M07'], mode: 'manual',
    reason: '其余 Agent 和过期／折叠分支需本轮隔离原生请求样本。既有真实生成场景仅审批自身测试会话中的带标记命令。' },
  { id: 'questions.retry', title: '原生容量不足与手动重试', refs: ['F09'], mode: 'manual',
    reason: '需原生真实容量错误；不重复生成制造容量限制。' },
];
