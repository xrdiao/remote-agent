import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';
import { withWire } from './models-extra.mjs';

const card = '#qnBar .qnCard';
const scope = (target, sel) => `authed&&windowReady&&!chatStale&&viewSel===${attr(sel)}
  &&currentComputer()?.id===${attr(target.comp)}&&lastChat?.thread===${attr(target.thread)}`;
const codexRequest = id => `lastChat.questions?.requests?.some(row=>row.id===${attr(id)})`;
const actionButton = (id, index) => `#qnBar ${by('data-request', id)}${by('data-action', index)}`;

async function answer(c, wire, sel, match, type, label, selector) {
  const since = wire.mark();
  await c.b.click(selector);
  const ack = await wire.operation(since, m => m.sel === sel && match(m), type, label);
  c.b.steps.push({ action: 'question-native-receipt', operationId: ack.operationId, type,
    requestId: ack.request.requestId, nativeQuestion: ack.request.id, ok: ack.result.ok, error: ack.result.error });
  return ack;
}

async function sendCodexQuestion(c, wire, target, marker, prompt) {
  await c.ensureCurrent(target);
  const { sel } = await c.nativeSelection(target);
  if (sel.split('|')[1] !== 'backend') throw new Unavailable('该用例需要 Codex 原生后台线程与轮次 ID');
  const b = c.b;
  if (!await b.read('lastChat.codex?.plan')) {
    if (await b.read("document.getElementById('composerFold').getAttribute('aria-expanded')==='false'")) await b.click('#composerFold');
    await b.click('#add');
    if (!await b.has('#sheet [data-add="plan"]')) throw new Unavailable('独立 Codex 会话没有原生 Plan 入口');
    await b.click('#sheet [data-add="plan"]');
    await b.wait(`${scope(target, sel)}&&lastChat.codex?.plan===true`, '原生 Plan 模式回读');
  }
  const since = wire.mark();
  const send = await c.sendGeneration(target, prompt, { complete: false });
  const ack = await wire.operation(since, m => m.t === 'send' && m.sel === sel && m.requestId === send.native.requestId,
    'sent', 'Codex 原生发送');
  const turn = ack.result.turnId;
  c.check(turn && ack.result.messageId === send.native.messageId, '请求来源精确匹配原生用户消息和轮次');
  const request = await b.wait(`(${scope(target, sel)})&&lastChat.run?.id===${attr(turn)}&&(
    lastChat.questions?.requests?.find(r=>r.id.startsWith('async:')&&r.text.includes(${attr(marker)}))
    ||(!lastChat.busy?'completed':null))`, '原生轮次产生带标记的请求或自然结束', c.options.generationTimeout);
  if (request === 'completed') throw new Unavailable('该轮原生模型结束时未产生指定请求');
  const [threadId, turnId, requestId] = JSON.parse(request.id.slice('async:'.length));
  c.check(threadId === target.thread && turnId === turn && requestId != null, '问题 ID 包含原生线程、轮次和请求');
  return { sel, request, turn, send };
}

function codexButton(request, role) {
  const index = request.buttons.findIndex(button => button.role === role);
  if (index < 0) throw new Unavailable('本轮原生问题没有 ' + role + ' 动作');
  const button = request.buttons[index];
  return { ...button, n: button.n ?? index };
}

function answerCodex(c, wire, { sel, request }, button) {
  return answer(c, wire, sel, m => m.t === 'codexRequest' && m.id === request.id && m.n === button.n,
    'questionDone', `Codex ${button.label}`, actionButton(request.id, button.n));
}

function waitReply(c, target, sel, humanId, marker) {
  return c.b.wait(`(()=>{
    if(!(${scope(target, sel)})||lastChat.busy)return null;
    const at=lastChat.items.findIndex(i=>i.k==='human'&&i.i===${attr(humanId)});
    if(at<0)return null;
    const row=lastChat.items.slice(at+1).findLast(i=>i.k==='assistant'&&i.t?.includes(${attr(marker)}));
    return row?{id:row.i,text:row.t}:null;
  })()`, '签名会话回读同一轮的原生回答结果', c.options.generationTimeout);
}

export default [
  { id: 'questions.codex-multi-send', title: 'Codex 多题保留原生选项、校验后提交自由回答', refs: ['F09', 'X06'], mode: 'generate', apps: ['codex'], async run(c, app) {
    const target = await c.target(app, 'questions-multi-send', true);
    const marker = c.marker + '-MULTI', one = c.marker + '-FIRST', two = c.marker + '-SECOND';
    return withWire(c.b, async wire => {
      const sample = await sendCodexQuestion(c, wire, target, marker,
        `请仅调用一次原生 request_user_input 工具，必须在同一次调用中包含两道题。题目分别为「${marker} 第一题」和「${marker} 第二题」，每题均设 isOther:true，并提供三个供选择的短选项 A、B、C。等待两题的回答后，逐字输出工具返回的两条用户答案。不要搜索工具、运行命令或改文件。`);
      const { request, sel, turn, send } = sample;
      const submit = codexButton(request, 'submit');
      if (request.fields.length !== 2 || request.fields.some(field => field.type === 'password'))
        throw new Unavailable('本轮原生工具没有生成两道文本问题');
      c.check(request.fields.every(field => field.allowCustom === true && field.options?.length === 3), 'isOther 两题都保留原生选项和自定义输入');
      const field = index => `#qnBar ${by('data-request', request.id)}${by('data-field', index)} [data-question-custom]`;
      const draft = selector => `document.querySelector(${attr(selector)})?.value`;
      await c.b.fill(field(0), one);
      const beforeInvalid = wire.mark();
      await c.b.click(actionButton(request.id, submit.n));
      await c.b.wait(`(${scope(target, sel)})&&lastChat.run?.id===${attr(turn)}&&${codexRequest(request.id)}
        &&!questionSubmissions.size&&${draft(field(0))}===${attr(one)}
        &&document.querySelector('#qnBar [data-native-status][data-status="error"]')?.textContent.includes('请完成必填项')`,
      '空答案在问题卡校验，原问题和第一题草稿保留');
      c.equal(wire.mark().sent, beforeInvalid.sent, '缺失必填项时没有发送原生提交请求');
      await c.b.fill(field(1), two);
      const accepted = await answerCodex(c, wire, sample, submit);
      c.check(accepted.result.ok === true && !accepted.result.advanced && !accepted.result.selectionOnly, '精确原生请求收到最终 Send 回执');
      c.equal(JSON.stringify(accepted.request.fields), JSON.stringify([{ n: 0, value: one }, { n: 1, value: two }]), '两个自由答案按原生字段序号提交');
      await c.b.wait(`(${scope(target, sel)})&&!(${codexRequest(request.id)})&&!questionSubmissions.size`, '原生解决后清除该请求');
      const reply = await waitReply(c, target, sel, send.ids[0], two);
      c.check(reply.text.includes(one), '模型从同一轮工具回包读取到两个自定义答案');
      c.equal(await c.b.read('lastChat.run?.id'), turn, '结束的原生轮次与问题一致');
      const cold = await c.coldRead(target, reply);
      return { thread: target.thread, turn, nativeQuestionId: request.id, localValidation: true, accepted, cold };
    });
  } },
  { id: 'questions.codex-request-isolation', title: 'Codex 同文异请求、折叠及过期后独立跳过', refs: ['F09', 'M07'], mode: 'generate', apps: ['codex'], async run(c, app) {
    const a = await c.target(app, 'questions-expire', true), b = await c.target(app, 'questions-skip', true);
    const marker = c.marker + '-SAME', report = 'QA_SKIP_CONFIRMED';
    const title = `${marker} 选哪个？`;
    const prompt = `只调用原生 request_user_input。原样使用「${title}」作为问题正文，并给出 QA_ONE、QA_TWO、QA_THREE。等待回答。如果工具返回空答案表示跳过，只回复 ${report}。不要运行其他工具，不要改文件。`;
    return withWire(c.b, async wire => {
      const first = await sendCodexQuestion(c, wire, a, marker, prompt);
      const second = await sendCodexQuestion(c, wire, b, marker, prompt);
      if (first.request.text !== title || second.request.text !== title) throw new Unavailable('两个原生样本未按要求生成同文问题');
      c.equal(second.request.text, first.request.text, '两个会话原生问题文案完全相同');
      c.check(first.request.id !== second.request.id && first.turn !== second.turn, '相同文案仍属于两个不同原生轮次和请求');
      const skip = codexButton(second.request, 'skip');
      const summary = `${card} > summary`, control = actionButton(second.request.id, skip.n);
      await c.b.click(summary);
      await c.b.wait(`document.querySelector(${attr(card)})?.open===false&&(${codexRequest(second.request.id)})`, '折叠时原生问题仍待回答');
      const paintedControl = `document.querySelector(${attr(control)})?.checkVisibility({visibilityProperty:true})`;
      c.equal(await c.b.read(paintedControl), false, '折叠的原生请求动作不可见');
      await c.b.click(summary);
      await c.b.wait(`document.querySelector(${attr(card)})?.open===true&&${paintedControl}`, '展开恢复同一请求的 Skip');
      await c.b.position(control);

      await c.open(a);
      await c.b.wait(`(${scope(a, first.sel)})&&lastChat.run?.id===${attr(first.turn)}&&${codexRequest(first.request.id)}`, '确认中止目标仍是 A 的待回答轮次');
      if (!await c.b.has('#stop')) await c.b.click('#composerFold');
      const cutoff = wire.mark();
      await c.b.click('#stop');
      await c.b.click('#askOk');
      const stop = await wire.request(cutoff, m => m.t === 'stop' && m.sel === first.sel && m.operationId, 'A 的原生停止请求');
      await c.b.wait(`(${scope(a, first.sel)})&&lastChat.run?.id===${attr(first.turn)}&&lastChat.run.status==='stopped'
        &&!lastChat.busy&&!(${codexRequest(first.request.id)})`, '原生中断使精确 A 请求过期');
      c.check(!await c.b.has(`#qnBar ${by('data-request', first.request.id)}`), '过期请求已从页面撤下');

      await c.open(b);
      await c.b.wait(`(${scope(b, second.sel)})&&lastChat.run?.id===${attr(second.turn)}&&${codexRequest(second.request.id)}`, 'B 的同文请求仍然独立待答');
      const skipped = await answerCodex(c, wire, second, skip);
      c.check(skipped.result.ok === true && !skipped.result.advanced && !skipped.result.selectionOnly, '原生确认 B 跳过');
      c.equal(skipped.request.fields.length, 0, '跳过不提交任何答案字段');
      await c.b.wait(`(${scope(b, second.sel)})&&!(${codexRequest(second.request.id)})`, 'B 的 Skip 请求已解决');
      const reply = await waitReply(c, b, second.sel, second.send.ids[0], report);
      return { expired: { thread: a.thread, turn: first.turn, id: first.request.id, stopOperation: stop.message.operationId },
        skipped: { thread: b.thread, turn: second.turn, id: second.request.id, ack: skipped, reply: reply.id } };
    });
  } },
  { id: 'questions.opencode-custom-sync', title: 'OpenCode 多题自定义答案与桌面和手机视口同步', refs: ['F09', 'X06'], mode: 'generate', apps: ['opencode'], async run(c, app) {
    const target = await c.target(app, 'questions-custom-sync', true);
    const b = c.b;
    await c.ensureCurrent(target);
    const { sel } = await c.nativeSelection(target);
    const marker = c.marker + '-FORM', extra = c.marker + '-EXTRA', custom = c.marker + '-CUSTOM';
    const original = await b.read('({width:innerWidth,height:innerHeight,touch:navigator.maxTouchPoints})');
    const originalMobile = b.mobile;
    try {
      await b.phoneViewport();
      const send = await c.sendGeneration(target, `只调用一次 OpenCode 原生 question 工具，传入两道题：第一题正文「${marker} 多选」，multiple:true；第二题正文「${marker} 单选」，multiple:false。两题均设置 custom:true，并各有 QA_ONE、QA_TWO、QA_THREE 选项。等待用户填写后，逐字列出工具回包里的全部答案，不要运行其它工具或改文件。`, { complete: false });
      const request = await b.wait(`(${scope(target, sel)})&&(
        lastChat.items.find(i=>i.k==='opencodeQuestion'&&i.questions.some(q=>q.question.includes(${attr(marker)})))
        ||(!lastChat.busy&&lastChat.items.some(i=>i.k==='assistant'&&i.t)?'completed':null))`, 'OpenCode 原生问卷或自然结束', c.options.generationTimeout);
      const options = ['QA_ONE', 'QA_TWO', 'QA_THREE'];
      if (request === 'completed' || request.questions.length !== 2 || request.questions[0].multiple !== true
        || request.questions[1].multiple === true || request.questions.some(q => q.custom === false
          || !options.every(label => q.options.some(option => option.label === label))))
        throw new Unavailable('本轮 OpenCode 模型没有产生指定的双题、自定义问卷');
      c.check(request.requestID, '问卷提供原生请求 ID');
      const form = `#qnBar ${by('data-opencode-question', request.requestID)}`;
      const multi = `${form} fieldset[data-multiple="true"]`, single = `${form} fieldset[data-multiple="false"]`;
      c.check(await b.has(form), '手机视口收到精确原生问卷');
      await b.restoreViewport({ width: 1280, height: 800, touch: 0 });
      c.check(await b.has(form), '桌面视口展示同一原生请求 ID');
      for (const option of ['QA_ONE', 'QA_TWO']) await b.click(`${multi} label:has(input${by('value', option)})`);
      await b.fill(`${multi} [data-opencode-custom]`, extra);
      await b.click(`${single} label:has(input[value="QA_THREE"])`);
      await b.fill(`${single} [data-opencode-custom]`, custom);
      const expected = JSON.stringify([['QA_ONE', 'QA_TWO', extra], [custom]]);
      const submit = `${form} button[type="submit"]:not([name])`;
      const accepted = await withWire(b, wire => answer(c, wire, sel,
        m => m.t === 'opencodeQuestion' && m.id === request.requestID && !m.reject, 'opencodeQuestionDone', '原生问卷提交', submit));
      c.check(accepted.result.ok === true && accepted.result.id === request.requestID, '原生确认接受该问卷');
      c.equal(JSON.stringify(accepted.request.answers), expected, '多选合并自定义项，单选由自定义覆盖');
      await b.wait(`(${scope(target, sel)})&&!lastChat.items.some(i=>i.k==='opencodeQuestion'&&i.requestID===${attr(request.requestID)})`, '服务器状态移除已回答问卷');
      const reply = await waitReply(c, target, sel, send.ids[0], custom);
      c.check(reply.text.includes(extra) && ['QA_ONE', 'QA_TWO'].every(value => reply.text.includes(value)) && !reply.text.includes('QA_THREE'), '原生轮次消费了准确的两个问题答案');
      await b.phoneViewport();
      const cold = await c.coldRead(target, reply);
      c.check(!await b.has(form) && await b.read(`!lastChat.items.some(i=>i.k==='opencodeQuestion'&&i.requestID===${attr(request.requestID)})`), '手机冷回读显示原生结果且不再显示已回答问卷');
      return { thread: target.thread, originalSend: send.native, nativeQuestionId: request.requestID, accepted, cold };
    } finally {
      if (originalMobile && !b.mobile) await b.phoneViewport();
      await b.restoreViewport(original);
    }
  } },
  { id: 'questions.cursor-custom-selection', title: 'Cursor 原生多选、自定义与最终提交', refs: ['F09', 'X06'], mode: 'generate', apps: ['cursor'], async run(c, app) {
    const target = await c.target(app, 'questions-cursor-custom', true);
    await c.ensureCurrent(target);
    const { sel } = await c.nativeSelection(target), b = c.b;
    const plan = (await c.menu('mode')).find(item => /^plan$/i.test(item.label) && !item.disabled);
    if (!plan) throw new Unavailable('独立 Cursor 会话没有原生 Plan 模式');
    if (!plan.checked) await b.click(`#sheet [data-kind="mode"]${by('data-label', plan.label)}`);
    await b.wait(`(${scope(target, sel)})&&lastChat.mode===${attr(plan.label)}`, 'Cursor 原生 Plan 回读');
    await b.dismiss();
    const marker = c.marker + '-CURSOR-QUESTION', custom = c.marker + '-CURSOR-ANSWER';
    const previous = await b.read('lastChat.performance?.runId||""');
    const send = await c.sendGeneration(target, `立即调用 Cursor 内置 AskQuestion（ask_question）问一道多选题「${marker} 选哪些？」，设置 allowMultiple:true，选项是 QA_ONE、QA_TWO、QA_THREE。等待回答后逐字输出工具收到的所有选项和自定义文字。如果工具不可用，只回复 TOOL_UNAVAILABLE 并结束。不要搜索工具、调用 MCP、运行终端或改文件。`, { complete: false });
    const sample = await b.wait(`(${scope(target, sel)})&&(
      (lastChat.questions?.id&&lastChat.questions.list.some(q=>q.text.includes(${attr(marker)}))&&lastChat.questions)
      ||(!lastChat.busy&&lastChat.performance?.runId&&lastChat.performance.runId!==${attr(previous)}?'completed':null))`, 'Cursor 原生问卷或本轮结束', c.options.generationTimeout);
    const question = sample.list?.[0];
    if (sample.list?.length !== 1 || !question.id || !question.multi || !question.options.some(o => o.label === 'QA_ONE' && o.id))
      throw new Unavailable('本轮没有提供带原生字段 ID 的 Cursor 多选样本');
    const normal = question.options.findIndex(o => o.label === 'QA_ONE');
    const free = question.options.findIndex(o => o.free);
    c.check(free >= 0, '原生样本有自定义答案入口');
    return withWire(b, async wire => {
      const select = async (index, optionId, selector, text) => {
        const ack = await answer(c, wire, sel, m => m.t === 'question' && m.nativeQuestionId === sample.id
          && m.part === 'option' && m.questionId === question.id && m.optionId === optionId,
        'questionDone', 'Cursor 原生选项', selector);
        c.check(ack.result.ok === true && ack.result.selectionOnly === true, '选项回执仅确认选择');
        if (text) c.equal(ack.request.text, text, '自定义文字属于精确原生问题');
        await b.wait(`(${scope(target, sel)})&&!questionSubmissions.size&&lastChat.questions?.id===${attr(sample.id)}
          &&lastChat.questions.list[0]?.options[${index}]?.sel`, '同一原生问题回读已选选项');
        return ack;
      };
      const label = await select(normal, question.options[normal].id, `#qnBar [data-list-option][data-qi="0"]${by('data-oi', normal)}`);
      await b.fill(`#qnBar input[data-qi="0"]${by('data-oi', free)}`, custom);
      const other = await select(free, '__freeform_other__', `#qnBar button[data-question-list][data-part="option"][data-qi="0"]${by('data-oi', free)}`, custom);
      c.check(await b.read(`lastChat.questions?.list[0].options[${normal}].sel&&lastChat.questions.list[0].options[${free}].value===${attr(custom)}`), '原生多选同时保留普通选项和自由文字');
      const submitted = await answer(c, wire, sel, m => m.t === 'question' && m.nativeQuestionId === sample.id && m.part === 'submit',
        'questionDone', 'Cursor 最终提交', '#qnBar [data-question-list][data-part="submit"]');
      c.check(submitted.result.ok === true && !submitted.result.selectionOnly, '最终回执确认原生提交');
      await b.wait(`(${scope(target, sel)})&&lastChat.questions?.id!==${attr(sample.id)}&&!questionSubmissions.size`, '精确原生问题已解决');
      const reply = await waitReply(c, target, sel, send.ids[0], custom);
      c.check(reply.text.includes('QA_ONE'), '原生工具消费了两种答案');
      return { thread: target.thread, originalSend: send.native, nativeQuestionId: sample.id, label, other, submitted, reply: reply.id };
    });
  } },
  { id: 'questions.devin-native-pager', title: 'Devin 原生问卷下一题、上一题和自由回答', refs: ['F09', 'X06'], mode: 'generate', apps: ['devin'], async run(c, app) {
    const target = await c.target(app, 'questions-pager', true);
    await c.ensureCurrent(target);
    const { sel } = await c.nativeSelection(target), b = c.b;
    const first = c.marker + '-PAGE1', next = c.marker + '-PAGE2', custom = c.marker + '-PAGER-ANSWER';
    const send = await c.sendGeneration(target, `用 Devin 原生问卷工具创建一个有两页的问卷，第一题必须含 ${first}，第二题必须含 ${next}，每题给出三个候选并支持其他文字回答。等待用户回答后输出收到的自定义答案，不要执行其他操作。`, { complete: false });
    const sample = await b.wait(`(${scope(target, sel)})&&(
      (lastChat.questions?.devin&&lastChat.questions.list[0]?.text.includes(${attr(first)})&&lastChat.questions)
      ||(lastChat.questions?.src==='devin'&&lastChat.questions.requests?.some(r=>r.text.includes(${attr(first)}))?'elicitation':null)
      ||(!lastChat.busy&&lastChat.items.some(i=>i.k==='assistant'&&i.t)?'completed':null))`, 'Devin 原生分页样本或本轮结束', c.options.generationTimeout);
    if (!sample.textKey || sample.pager?.cur !== 1 || sample.pager.total < 2 || !sample.canNext)
      throw new Unavailable('本轮没有提供带原生事件 ID 和 Next 控件的 Devin 分页问卷');
    const visible = (page, marker) => `(${scope(target, sel)})&&lastChat.questions?.devin&&lastChat.questions.pager?.cur===${page}
      &&lastChat.questions.list[0]?.text.includes(${attr(marker)})&&document.querySelector('#qnBar [data-list-field] legend')?.textContent.includes(${attr(marker)})`;
    return withWire(b, async wire => {
      const pageAction = async (part, page, marker) => {
        const ack = await answer(c, wire, sel, m => m.t === 'question' && m.part === part,
          'questionDone', `Devin ${part}`, `#qnBar [data-question-list]${by('data-part', part)}`);
        c.check(ack.result.ok === true, '原生确认分页动作');
        await b.wait(visible(page, marker), '原生分页和页面题目一致');
        const event = await b.read('lastChat.questions.textKey');
        c.check(event, '本页仍绑定原生问卷事件');
        return { operationId: ack.operationId, requestId: ack.request.requestId, event, page };
      };
      const pages = [await pageAction('next', 2, next), await pageAction('prev', 1, first), await pageAction('next', 2, next)];
      if (!await b.has('#qnBar [data-qtext]')) throw new Unavailable('第二道原生题目未提供自由回答控件');
      const event = await b.read('lastChat.questions.textKey');
      await b.fill('#qnBar [data-qtext]', custom);
      const ack = await answer(c, wire, sel, m => m.t === 'question' && m.part === 'text' && m.text === custom,
        'questionDone', 'Devin 原生自由回答', '#qnBar [data-question-list][data-part="text"]');
      c.check(ack.result.ok === true && !ack.result.advanced, '原生接受自由回答');
      const reply = await waitReply(c, target, sel, send.ids[0], custom);
      c.check(!await b.has(card), '已回答的原生分页问卷从界面移除');
      return { thread: target.thread, originalSend: send.native, nativeEvent: event, pages, ack, reply: reply.id };
    });
  } },
];
