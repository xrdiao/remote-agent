import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { attr, by } from '../context.mjs';

const commands = new Set(['newTerminal', 'openTerminal', 'closeTerminal', 'terminals', 'termSend', 'termComplete', 'termHistory', 'termWrite']);
const results = new Set(['termCreated', 'termSnapshot', 'termClosed', 'termRemoved', 'terminals', 'termSent', 'termInput', 'termHistory', 'termWritten', 'termError']);

function traceTerminal(cdp) {
  const sent = [], received = [], closed = [], restore = [];
  const listen = (method, observe) => {
    const previous = cdp.handlers.get(method);
    cdp.on(method, event => { previous?.(event); observe(event); });
    restore.push(() => previous ? cdp.on(method, previous) : cdp.handlers.delete(method));
  };
  listen('Network.webSocketFrameSent', ({ requestId: socket, response }) => {
    if (response.opcode !== 1) return;
    const separator = response.payloadData.indexOf('\n');
    if (separator < 0) return;
    let msg;
    try { msg = JSON.parse(response.payloadData.slice(separator + 1)); } catch { return; }
    if (!commands.has(msg.t)) return;
    sent.push({ type: msg.t, socket, id: msg.id, subscription: msg.subscription, requestId: msg.requestId,
      operationId: msg.operationId, revision: msg.revision, interrupt: msg.t === 'termWrite' && msg.data === '\x03' });
  });
  listen('Network.webSocketFrameReceived', ({ requestId: socket, response }) => {
    if (response.opcode !== 1) return;
    let packet;
    try { packet = JSON.parse(response.payloadData); } catch { return; }
    for (const msg of packet.t === 'operation' ? packet.events.map(row => row.message) : [packet]) {
      if (!results.has(msg.t)) continue;
      // Retain only correlation metadata. Shell data, input values and history never enter evidence.
      received.push({ type: msg.t, socket, id: msg.id || msg.terminal?.id, pid: msg.pid || msg.terminal?.pid,
        subscription: msg.subscription, requestId: msg.requestId, operationId: packet.t === 'operation' ? packet.id : undefined,
        revision: msg.revision, seq: msg.seq, action: msg.action, ids: msg.t === 'terminals' ? msg.list.map(row => row.id) : undefined });
    }
  });
  listen('Network.webSocketClosed', ({ requestId }) => closed.push(requestId));
  return { sent, received, closed, stop: () => restore.forEach(fn => fn()) };
}

const active = `({id:currentTerminalId,subscription:terminalSubscription,seq:terminalSequence,
  ready:terminalReady,source:terminalSource?.isCurrent()??false})`;
const owns = (row, terminal) => row.id === terminal.id && row.subscription === terminal.subscription;
const terminalText = `(()=>{
  const buffer=raTerminal?.buffer.active;
  if(!buffer)return '';
  return Array.from({length:buffer.length},(_,i)=>buffer.getLine(i)?.translateToString(true)||'').join('\\n');
})()`;
const lineVisible = marker => `${terminalText}.split('\\n').includes(${attr(marker)})`;

async function receipt(b, trace, boundary, type, result, match = () => true) {
  const request = await b.wait(() => trace.sent.slice(boundary).find(row => row.type === type && match(row)), `${type} 原始请求`);
  return b.wait(() => trace.received.find(row => row.type === result && row.socket === request.socket
    && row.requestId === request.requestId && row.operationId === request.operationId
    && (request.id === undefined || row.id === request.id)
    && (request.subscription === undefined || row.subscription === request.subscription)
    && (request.revision === undefined || result === 'termError' || row.revision === request.revision)
    && (result !== 'termError' || row.action === type)), `${type} 与原请求对应的 ${result} 回执`);
}

async function snapshot(b, trace, boundary, id) {
  const subscription = await b.wait(`terminalReady&&authed&&currentTerminalId===${attr(id)}&&terminalSubscription`, '指定 PTY 的真实快照装载');
  const request = await b.wait(() => trace.sent.slice(boundary).find(row => row.type === 'openTerminal' && owns(row, { id, subscription })), '指定终端的订阅请求');
  return b.wait(() => trace.received.find(row => row.type === 'termSnapshot' && row.socket === request.socket
    && owns(row, request)), '指定终端同一订阅的原生快照');
}

async function newTerminal(c, trace, target) {
  const { b } = c;
  await c.terminalMenu();
  const boundary = trace.sent.length;
  await b.click('#sheet [data-act="newTerm"]');
  const created = await receipt(b, trace, boundary, 'newTerminal', 'termCreated');
  const resource = { id: created.id, app: target.app, thread: target.thread };
  c.terminals.push(resource);
  await c.persistResources();
  c.check(created.operationId && created.requestId && created.id && created.pid > 0, '新建回执含独立操作、请求、终端和原生进程标识');
  const opened = await snapshot(b, trace, boundary, created.id);
  c.equal(opened.pid, created.pid, '快照属于刚创建的原生 PTY 进程');
  await b.wait('terminalPrompt&&!terminalExited', '新建终端进入交互提示符');
  return { resource, opened, createOperationId: created.operationId };
}

async function closeOwned(c, trace, terminal, attempted) {
  const { b } = c, { id } = terminal.resource;
  attempted.add(id);
  await c.terminalMenu();
  c.check(await b.has(by('data-term-del', id)), '删除入口与登记的本轮终端一致');
  const current = await b.read(active);
  const boundary = trace.sent.length, eventBoundary = trace.received.length;
  await b.click(by('data-term-del', id));
  await b.click('#askOk');
  const removed = await receipt(b, trace, boundary, 'closeTerminal', 'termRemoved', row => row.id === id);
  c.check(removed.operationId && removed.requestId, '删除得到同终端的原生操作和请求回执');
  const listBoundary = trace.sent.length;
  await c.terminalMenu();
  const listing = await receipt(b, trace, listBoundary, 'terminals', 'terminals');
  c.check(!listing.ids.includes(id) && !(await b.has(by('data-term', id))), '删除后新的原生列表和界面均无该终端');
  c.terminals.splice(c.terminals.indexOf(terminal.resource), 1);
  c.cleanup.terminals.push({ id, ok: true, operationId: removed.operationId, requestId: removed.requestId });
  await c.persistResources();
  if (current.id === id) {
    const closed = await b.wait(() => trace.received.slice(eventBoundary).find(row => row.type === 'termClosed'
      && row.socket === removed.socket && owns(row, current)), '已删除终端的同订阅关闭事件');
    try {
      await b.wait("!currentTerminalId&&!terminalReady&&!terminalSubscription&&!terminalSource&&!raTerminal", '删除后当前界面释放终端订阅与渲染器');
    } finally {
      b.steps.push({ action: 'terminal-close-state', before: current, closed, after: await b.read(active) });
    }
  }
  await b.dismiss();
  return { id, operationId: removed.operationId, requestId: removed.requestId, listRequestId: listing.requestId };
}

async function withTerminals(c, app, run) {
  const { b } = c;
  const target = await c.target(app, 'terminal', true);
  await c.open(target);
  await b.click('#tabTerm');
  const trace = traceTerminal(b.cdp), terminals = [], attempted = new Set();
  const create = async () => {
    const terminal = await newTerminal(c, trace, target);
    terminals.push(terminal);
    return terminal;
  };
  const close = terminal => closeOwned(c, trace, terminal, attempted);
  try { return await run({ b, trace, target, create, close }); }
  finally {
    try {
      for (const terminal of terminals.slice().reverse()) if (!attempted.has(terminal.resource.id)) await close(terminal);
    } finally { trace.stop(); }
  }
}

async function sendInput(c, trace, terminal, value) {
  const { b } = c, boundary = trace.sent.length;
  await c.input(value);
  await b.click('#send');
  const ack = await receipt(b, trace, boundary, 'termSend', 'termSent', row => owns(row, terminal));
  await b.wait("document.getElementById('text').value===''", '发送回执清空该终端输入');
  return ack.requestId;
}

function marker() {
  const id = randomBytes(5).toString('hex');
  return { line: 'RA_QA_' + id, args: `'RA_QA_' '${id}'` };
}

const print = sample => `printf '%s%s\\n' ${sample.args}`;
const promptLine = (b, sample, label) => b.wait(`terminalPrompt&&${lineVisible(sample.line)}`, label);

export default [
  { id: 'terminal.tab-history', title: '真实 Bash 补全、命令历史与草稿恢复', refs: ['F13', 'W10'], mode: 'write', apps: true, run: (c, app) =>
    withTerminals(c, app, async ({ b, trace, target, create }) => {
      const { opened: terminal } = await create();
      c.equal(await b.read('terminalCwd'), target.root, 'Bash 补全使用本轮专用项目');
      const sample = marker(), prefix = 'qa_completion_' + randomBytes(5).toString('hex'), name = prefix + '.txt';
      const file = path.join(target.root, name);
      await fs.writeFile(file, sample.line + '\n', { flag: 'wx' });
      try {
        const command = 'cat -- ' + name;
        await sendInput(c, trace, terminal, command);
        await promptLine(b, sample, '新建 PTY 读到本轮专用项目的真实文件');
        const complete = command + ' ';
        await c.input('cat -- ' + prefix);
        const completeBoundary = trace.sent.length;
        await b.click('#termTab');
        const completion = await receipt(b, trace, completeBoundary, 'termComplete', 'termInput', row => owns(row, terminal));
        await b.wait(`document.getElementById('text').value===${attr(complete)}`, '真实 Readline 补全文件名');
        c.equal(await b.read("document.getElementById('text').selectionStart"), complete.length, '补全后的光标在完整文件名之后');
        const draft = 'qa-draft-to-preserve';
        await c.input(draft);
        const historyBoundary = trace.sent.length;
        await b.click('[data-termkey="ArrowUp"]');
        const history = await receipt(b, trace, historyBoundary, 'termHistory', 'termHistory', row => owns(row, terminal));
        await b.wait(`document.getElementById('text').value===${attr(command)}`, '原生历史回读刚提交的完整命令');
        await b.click('[data-termkey="ArrowDown"]');
        c.equal(await b.read("document.getElementById('text').value"), draft, '下一条恢复原未发草稿');
        c.equal(await b.read("document.getElementById('text').selectionStart"), draft.length, '历史浏览恢复原光标');
        await c.input('');
        return { id: terminal.id, subscription: terminal.subscription, completion: completion.requestId, history: history.requestId, marker: sample.line };
      } finally { await fs.unlink(file); }
    }) },
  { id: 'terminal.interactive-interrupt', title: '真实 PTY 前台交互、运行中拒绝补全和 Ctrl+C', refs: ['F13', 'W10'], mode: 'write', apps: true, run: (c, app) =>
    withTerminals(c, app, async ({ b, trace, create }) => {
      const { opened: terminal } = await create();
      const ready = marker(), answered = marker(), busy = marker(), exit = marker();
      const start = await sendInput(c, trace, terminal, `${print(ready)}; IFS= read -r qa_answer; if [[ "$qa_answer" == qa-answer ]]; then ${print(answered)}; fi; unset qa_answer`);
      await b.wait(`!terminalPrompt&&${lineVisible(ready.line)}`, '前台 Bash read 已实际等待输入');
      const input = await sendInput(c, trace, terminal, 'qa-answer');
      await promptLine(b, answered, '前台程序收到输入并完成');
      const job = await sendInput(c, trace, terminal, `${print(busy)}; sleep 30`);
      await b.wait(`!terminalPrompt&&${lineVisible(busy.line)}`, '独立前台进程已运行');
      c.check(await b.read("[...document.querySelectorAll('[data-termkey]')].every(button=>button.disabled)"),
        '前台程序运行时补全和历史按钮禁用');
      await c.input('cat -- 未发送');
      const boundary = trace.sent.length;
      await b.key('Tab');
      const rejection = await receipt(b, trace, boundary, 'termComplete', 'termError', row => owns(row, terminal));
      await b.wait("document.getElementById('termStatus').classList.contains('err')&&document.getElementById('text').value==='cat -- 未发送'", '运行中的补全被原生拒绝且草稿保留');
      const interruptBoundary = trace.sent.length;
      await b.click('#termInt');
      const interrupt = await b.wait(() => trace.sent.slice(interruptBoundary).find(row => row.type === 'termWrite' && owns(row, terminal) && row.interrupt), '同一 PTY 订阅发送 Ctrl+C 控制字节');
      c.equal(interrupt.socket, terminal.socket, '中断和前台命令使用同一配对连接');
      await b.wait('terminalPrompt&&!terminalExited', '前台进程中断后回到同一 PTY 提示符');
      const readExit = await sendInput(c, trace, terminal, `printf '%s%s:%s\\n' ${exit.args} "$?"`);
      await b.wait(`terminalPrompt&&${lineVisible(exit.line + ':130')}`, '真实 Bash 返回 SIGINT 对应状态 130');
      return { id: terminal.id, subscription: terminal.subscription, start, input, job, rejection: rejection.requestId, readExit, marker: exit.line };
    }) },
  { id: 'terminal.private-password', title: '密码输入送达真实前台程序，只保留验证标记', refs: ['F13', 'W10'], mode: 'write', apps: true, run: (c, app) =>
    withTerminals(c, app, async ({ b, trace, create, close }) => {
      const owned = await create(), terminal = owned.opened;
      const ready = marker(), accepted = marker();
      // The synthetic value is held only in memory and is never sent as a shell command.
      const secret = randomBytes(12).toString('hex');
      const digest = createHash('sha256').update(secret).digest('hex');
      try {
        const start = await sendInput(c, trace, terminal, `IFS= read -rsp "$(printf '%s%s' ${ready.args}) " qa_secret; printf '\\n'; if [[ $(printf %s "$qa_secret" | sha256sum | cut -d' ' -f1) == ${digest} ]]; then ${print(accepted)}; fi; unset qa_secret`);
        await b.wait(`!terminalPrompt&&${terminalText}.includes(${attr(ready.line)})`, '前台已进入不回显输入');
        if (!(await b.has('[data-terminal-action="password"]'))) await b.click('#composerFold');
        await b.click('#termTools [data-terminal-action="password"]');
        c.equal(await b.read("document.getElementById('termPassword').type"), 'password', '真实密码输入控件遮盖文本');
        c.check(await b.read(`terminalPasswordTarget?.id===${attr(terminal.id)}&&terminalPasswordTarget.subscription===${attr(terminal.subscription)}`),
          '密码输入绑定本轮终端和订阅');
        await b.fill('#termPassword', secret);
        const boundary = trace.sent.length;
        await b.click('#termPasswordSend');
        const ack = await receipt(b, trace, boundary, 'termWrite', 'termWritten', row => owns(row, terminal) && !!row.requestId);
        await promptLine(b, accepted, '前台按实际收到的字节校验成功');
        c.check(await b.read("document.getElementById('termPasswordBox').hidden&&!document.getElementById('termPassword').value"), '提交后密码控件关闭并清空');
        c.check(!(await b.read(terminalText)).includes(secret), '真实 PTY 缓冲区无明文回显');
        c.check(!JSON.stringify({ steps: b.steps, events: b.events }).includes(secret), '自动化步骤和事件证据未保存明文');
        return { id: terminal.id, subscription: terminal.subscription, start, requestId: ack.requestId, marker: accepted.line };
      } finally {
        try { await close(owned); }
        finally {
          // Leave terminal mode before the runner can capture diagnostics for a failed privacy check.
          if (await b.has('#tabChat')) await b.click('#tabChat');
        }
      }
    }) },
  { id: 'terminal.multi-reconnect-close', title: '两个独立 PTY 切换、重连恢复同一进程并定向关闭', refs: ['F13', 'W10', 'R03'], mode: 'write', apps: true, run: (c, app) =>
    withTerminals(c, app, async ({ b, trace, create, close }) => {
      const a = await create(), first = marker(), second = marker(), after = marker();
      await sendInput(c, trace, a.opened, print(first));
      await promptLine(b, first, '终端甲完成真实输出');
      const other = await create();
      c.check(a.opened.id !== other.opened.id && a.opened.pid !== other.opened.pid, '两次真实新建取得不同终端 ID 与 PTY PID');
      await sendInput(c, trace, other.opened, print(second));
      await promptLine(b, second, '终端乙完成真实输出');
      c.check(!(await b.read(lineVisible(first.line))), '乙的缓冲区不含甲的输出');
      const switchTo = async terminal => {
        await c.terminalMenu();
        const boundary = trace.sent.length;
        await b.click(by('data-term', terminal.id));
        return snapshot(b, trace, boundary, terminal.id);
      };
      const reopened = await switchTo(a.opened);
      await promptLine(b, first, '切回甲恢复其原有输出');
      c.equal(reopened.pid, a.opened.pid, '切换时甲仍是原来的 PTY 进程');
      c.check(!(await b.read(lineVisible(second.line))), '甲的缓冲区不含乙的输出');
      const identity = await b.read('({computer:currentComputer().id,device:currentComputer().device})');
      const reconnectBoundary = trace.sent.length;
      await b.read('(()=>{ws.close();return true;})()');
      await b.wait(() => trace.closed.includes(reopened.socket), '当前配对 WebSocket 真实关闭');
      const newOpen = await b.wait(() => trace.sent.slice(reconnectBoundary).find(row =>
        row.type === 'openTerminal' && row.id === a.opened.id && row.socket !== reopened.socket), '自动重连后再次订阅原终端');
      const reconnected = await snapshot(b, trace, reconnectBoundary, a.opened.id);
      c.equal(reconnected.socket, newOpen.socket, '恢复快照来自新配对 WebSocket');
      c.check(reconnected.subscription !== reopened.subscription && reconnected.seq >= reopened.seq, '恢复使用新订阅且输出序列未倒退');
      c.equal(reconnected.pid, a.opened.pid, '重连恢复原 PTY PID');
      c.check(await b.read(`currentComputer().id===${attr(identity.computer)}&&currentComputer().device===${attr(identity.device)}`), '自动重连保持同一电脑和配对设备');
      await promptLine(b, first, '真实重连后恢复甲的历史输出');
      const removed = await close(a);
      const remaining = await switchTo(other.opened);
      c.equal(remaining.pid, other.opened.pid, '关闭甲后乙仍是原 PTY');
      await promptLine(b, second, '关闭甲没有清除乙的原有输出');
      await sendInput(c, trace, remaining, print(after));
      await promptLine(b, after, '关闭甲后乙仍可运行真实新命令');
      return { terminals: [a, other].map(({ opened, createOperationId }) => ({ id: opened.id, pid: opened.pid, createOperationId })),
        previousSubscription: reopened.subscription, renewedSubscription: reconnected.subscription, removed, marker: after.line };
    }) },
];
