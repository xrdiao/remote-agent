import { Unavailable } from '../browser.mjs';
import { attr, by } from '../context.mjs';

export default [
  { id: 'claude.session', title: 'Claude 配对目录打开原生会话', refs: ['F04', 'F05'], mode: 'read',
    apps: ['claude'], async run(c, app) {
      if (!c.options.targets?.claude?.A) throw new Unavailable('需要登记 QA 专用 Claude 会话 targets.claude.A');
      const target = await c.target(app);
      await c.open(target);
      const selection = await c.b.read('({app:currentApp,comp:currentComputer()?.id,thread:lastChat?.thread})');
      c.equal(selection.app, app, '当前页面绑定 Claude');
      c.equal(selection.comp, target.comp, '当前页面绑定目标配对设备');
      c.equal(selection.thread, target.thread, '目录和原生对话使用同一 UUID');
      return selection;
    } },
  { id: 'claude.native-next', title: 'Claude PWA 追加与原生同轮终态', refs: ['F06', 'F17'], mode: 'generate',
    apps: ['claude'], async run(c, app) {
      if (!c.options.targets?.claude?.A) throw new Unavailable('需要登记 QA 专用 Claude 会话 targets.claude.A');
      const b = c.b, target = await c.target(app, 'native-next', true);
      const marker = c.marker, probe = `printf '%s\\n' '${marker}'`;
      const first = await c.send(target, `Use the Bash tool exactly once to run this read-only command: ${probe}. Then reply BASE.`,
        { complete: false });
      const project = await c.verifyProject(target);
      const { selection, messageId } = first.native;
      const boundary = await b.wait(`viewSel===${attr(selection)}&&(!lastChat.busy ? {ended:true} :
        lastChat.claudeCanAppend&&lastChat.items.find(i=>i.i.startsWith('permission:')&&i.cmd===${attr(probe)}))`,
      '本轮隔离会话的指定只读命令正在等待单次批准', c.options.generationTimeout);
      if (boundary.ended) throw new Unavailable('原生轮次已完成，本轮未产生指定工具批准边界');
      const permission = boundary.i;
      const append = `Include KIWI-${marker} in the answer. Do not run any more tools.`;
      await c.input(append);
      const start = b.events.length;
      await b.click('#sendNow');
      await b.click('#askOk');
      const send = await b.wait(() => b.events.slice(start).find(event => event.type === 'send' && event.sel === selection
        && event.requestId && event.operationId), '同一页面的原生追加操作');
      const permissionButton = `#items button${by('data-item', permission)}[data-action-id="once"]`;
      await b.wait(() => b.events.slice(start).find(event => event.type === 'native-send-ack' && event.sel === selection
        && event.requestId === send.requestId && event.operationId === send.operationId && event.queueId === send.requestId),
      '原生已接收精确追加 UUID', b.timeout, () => {
        const failure = b.events.slice(start).find(event => event.type === 'native-send-failed'
          && event.sel === selection && event.requestId === send.requestId && event.operationId === send.operationId);
        return failure && new Error(failure.message || 'Claude 拒绝原生追加');
      });
      const approveAt = b.events.length;
      await b.click(permissionButton);
      await b.wait(() => b.events.slice(approveAt).some(event => event.type === 'native-permission-ack'
        && event.sel === selection && event.item === permission && event.actionId === 'once'), '原生单次批准回执');
      const result = await b.wait(`viewSel===${attr(selection)}&&!lastChat.busy&&
        lastChat.appendNotices?.find(i=>i.id===${attr(send.requestId)}&&i.native_result_id)`,
      '原生追加的最终 result 回执', c.options.generationTimeout);
      const evidence = { project, original: first.native, append: send, result };
      b.steps.push({ action: 'claude-native-next-result', ...evidence });
      c.equal(result.disposition, 'same_turn', '原生结果确认追加落在同一轮');
      c.equal(result.state, 'COMPLETED', '原生结果为成功终态');
      c.equal(result.original_native_message_id, messageId, '追加准确绑定原用户消息');
      c.equal(result.native_message_id, send.requestId, '追加使用独立且不变的原生消息 UUID');
      c.equal(result.native_turn_id, messageId, '同轮结果归属于原生原轮次');
      c.check(result.user_message_uuids?.includes(messageId) && result.user_message_uuids?.includes(send.requestId),
        '同一个原生 result 同时列出原消息和追加消息');
      c.equal(b.events.slice(start).filter(event => event.type === 'send' && event.sel === selection).length, 1,
        '追加从页面只提交一次');
      c.check(await b.read(`lastChat.items.some(i=>i.k==='assistant'&&i.t?.includes(${attr('KIWI-' + marker)}))`),
        '原生回复反映追加内容');
      return evidence;
    } },
];
