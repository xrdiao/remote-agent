import fs from 'node:fs/promises';
import path from 'node:path';
import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';

// The signed PWA request and the app-server user message have different
// client IDs. The operation ACK is the binding between them.
export function nativeFifoMessage(thread, sent, ack, rows) {
  const prefix = `${thread}:user-message:`;
  if (!sent?.requestId || !sent.operationId || sent.sel !== `codex|backend|${thread}`
      || ack?.sel !== sent.sel || ack.requestId !== sent.requestId || ack.operationId !== sent.operationId
      || !ack.messageId?.startsWith(prefix) || ack.messageId === prefix) return;
  const clientId = ack.messageId.slice(prefix.length);
  const messages = rows.filter(row => row.type === 'event_msg' && row.payload?.type === 'item_completed'
    && row.payload.item?.type === 'UserMessage' && row.payload.item.client_id === clientId);
  if (messages.length > 1) throw new Error('同一原生消息别名出现重复 UserMessage');
  const row = messages[0];
  if (row && ack.turnId && row.payload.turn_id !== ack.turnId)
    throw new Error('原生 UserMessage 轮次与发送回执不一致');
  return row;
}

async function nativeFifoRows(c, target) {
  const env = c.options.registryConfig.relay.env;
  const home = env.CODEX_HOME || path.join(env.HOME, '.codex');
  const day = Number.parseInt(target.thread.slice(0, 13).replace('-', ''), 16);
  const dirs = [path.join(home, 'archived_sessions'), ...[-1, 0, 1].map(offset => {
    const date = new Date(day + offset * 86400000);
    return path.join(home, 'sessions', String(date.getFullYear()),
      String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'));
  })];
  const files = (await Promise.all(dirs.map(async dir => {
    const names = await fs.readdir(dir).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return names.filter(name => name.startsWith('rollout-') && name.endsWith(`-${target.thread}.jsonl`)).map(name => path.join(dir, name));
  }))).flat();
  if (!files.length) return [];
  if (files.length !== 1) throw new Error('测试线程对应多份原生记录');
  const data = await fs.readFile(files[0], 'utf8');
  const lines = data.slice(0, data.lastIndexOf('\n') + 1).trim().split('\n').filter(Boolean).map(JSON.parse);
  if (!lines.length) return [];
  if (lines[0].type !== 'session_meta' || lines[0].payload.id !== target.thread || lines[0].payload.cwd !== target.root)
    throw new Error('原生记录不属于本次测试线程和项目');
  return lines.filter(row => row.type === 'event_msg' && (['task_started','task_complete','turn_aborted','error'].includes(row.payload?.type)
    || row.payload?.type === 'item_completed' && row.payload.item?.type === 'UserMessage'));
}

function observeStop(b, selection) {
  const method = 'Network.webSocketFrameSent', previous = b.cdp.handlers.get(method), rows = [];
  b.cdp.on(method, frame => {
    previous?.(frame);
    if (frame.response.opcode !== 1) return;
    const data = frame.response.payloadData;
    let message;
    try { message = JSON.parse(data.slice(data.indexOf('\n') + 1)); } catch { return; }
    if (message.t === 'stop' && message.sel === selection) {
      const { sel, codexTurnId, operationId } = message;
      rows.push({ at: Date.now(), sel, codexTurnId, operationId });
    }
  });
  return { rows, close: () => previous ? b.cdp.on(method, previous) : b.cdp.handlers.delete(method) };
}

async function executeFifo(c, app, mode) {
  if (!c.options.mobile) throw new Unavailable('需要已签名隔离配置的手机版原生回执');
  const { b } = c, target = await c.target(app, 'native-tasks', true);
  await c.open(target);
  await c.registerNativeSelection(target);
  const selection = await c.verifyNativeSelection(target);
  if (selection !== `codex|backend|${target.thread}`) throw new Unavailable('需要专用 Codex backend 写入者');
  const state = () => b.read(`({sel:viewSel,thread:lastChat?.thread,turn:lastChat?.run?.id,busy:lastChat?.busy,
    queue:lastChat?.queued?.map(q=>({id:q.id,messageId:q.messageId}))||[]})`);
  const initial = await state();
  c.check(initial.sel === selection && initial.thread === target.thread && !initial.busy && !initial.queue.length
    && await b.read("!text.value&&!lastChat.items.some(i=>i.k==='human')"), '新线程无旧草稿、消息或队列');
  const entries = [], trace = [], stop = observeStop(b, selection);
  let observed = [];
  const read = async () => {
    observed = await nativeFifoRows(c, target);
    const failure = observed.find(({ payload }) => payload.type === 'error' && payload.will_retry !== true
      && /quota|rate limit|usage limit|provider|insufficient|capacity|额度/i.test(payload.message || ''));
    if (failure) throw new Unavailable(failure.payload.message);
    return observed;
  };
  const nativeMessage = (rows, item) => nativeFifoMessage(target.thread, item.sent, item.ack, rows);
  const position = (rows, type, turnId) => rows.findIndex(row => row.payload.type === type && row.payload.turn_id === turnId);
  const record = async step => trace.push({ step, at: Date.now(), ...await state() });
  const submit = async (label, activeTurn) => {
    const prompt = label === 'Q3' ? `只回复 ${c.marker}-${label}。不要使用工具。`
      : `验收 ${c.marker}-${label}。不要使用工具，逐行输出 1 到 200，每行一项，不省略。`;
    await read();
    try { await c.draft(prompt); }
    catch (error) {
      if (error.message.startsWith('原生草稿回执超时')) throw new Unavailable(error.message);
      throw error;
    }
    if (activeTurn && !await b.read(`viewSel===${attr(selection)}&&lastChat.busy&&lastChat.run?.id===${attr(activeTurn)}
      &&document.getElementById('send').getAttribute('aria-label')===I18N.tr('排队')`))
      throw new Unavailable('原轮次已退出真实排队窗口');
    const at = b.events.length, dispatch = { events: at, selection };
    c.phaseDispatches.set(target, dispatch);
    await b.click('#send', { settle: false });
    const sent = await b.wait(() => b.events.slice(at).find(row => row.type === 'send' && row.sel === selection
      && row.requestId && row.operationId && (row.when === 'queue') === !!activeTurn), label + ' 签名发送请求');
    const scope = row => row.sel === selection && row.requestId === sent.requestId && row.operationId === sent.operationId;
    const receipt = await b.wait(() => b.events.slice(at).find(row => scope(row) && row.type === 'native-send-ack'
      && row.messageId && !!row.queueId === !!activeTurn), label + ' 同请求与操作的原生回执', c.options.timeout, () => {
      const failed = b.events.slice(at).find(row => scope(row) && row.type === 'native-send-failed');
      if (!failed) return null;
      dispatch.confirmed = !failed.unknown;
      return failed.unknown ? new Unavailable(failed.message || '原发送结果待核对') : new Error(failed.message);
    });
    dispatch.confirmed = true;
    const entry = { label, sent, ack: receipt, prompt };
    entries.push(entry);
    c.check(receipt.messageId?.startsWith(target.thread + ':user-message:') && (!activeTurn || receipt.queueId),
      label + ' 同操作的原生别名及队列回执');
    if (activeTurn) await b.wait(`lastChat.queued?.some(q=>q.id===${attr(receipt.queueId)}
      &&q.messageId===${attr(receipt.messageId)})`, label + ' 原生队列与回执归属');
    await record(label);
    return entry;
  };
  const queueButton = async (id, action) => {
    const button = `#queueBar ${by('data-q', id)}[data-a="${action}"]`;
    if (!await b.has(button)) await b.click('#queueBar [data-qfold]');
    await b.click(button);
  };
  const remove = async id => {
    await queueButton(id, 'remove');
    await b.click('#askOk');
    await b.wait(async () => !(await state()).queue.some(row => row.id === id), '精确队列项删除');
  };
  const awaitTurn = (entry, active) => b.wait(async () => {
    const rows = await read(), user = nativeMessage(rows, entry), view = active ? await state() : null;
    const id = user?.payload.turn_id;
    if (id && position(rows, 'task_started', id) >= 0 && (!active || view.sel === selection && view.busy && view.turn === id)) {
      entry.turn = id;
      entry.nativeMessage = user.payload.item.id;
      return id;
    }
  }, entry.label + ' 精确原生轮次', c.options.generationTimeout);
  try {
    const q1 = await submit('Q1');
    // The first native user item may arrive after the start receipt. Preserve
    // the queue window while still requiring the item in the terminal proof.
    const running = q1.ack.turnId;
    c.check(!!running, 'Q1 返回原生运行轮次');
    await b.wait(async () => {
      const rows = await read(), view = await state();
      return position(rows, 'task_started', running) >= 0 && view.sel === selection && view.busy && view.turn === running;
    }, 'Q1 原生轮次运行');
    const q2 = await submit('Q2', running), q3 = await submit('Q3', running);
    c.equal(JSON.stringify((await state()).queue.map(row => row.id)), JSON.stringify([q2.ack.queueId,q3.ack.queueId]), 'Q2、Q3 原 ID 有序排队');
    const first = await awaitTurn(q1, false);
    const middle = await awaitTurn(q2, mode !== 'natural');
    c.check(position(observed, 'task_complete', first) >= 0 && position(observed, 'task_complete', first) < position(observed, 'task_started', middle),
      'Q1 原生完成后 Q2 才启动');
    if (mode !== 'natural') {
      if (await b.read("document.getElementById('composerFold').getAttribute('aria-expanded')==='false'")) await b.click('#composerFold');
      await b.click('#stop', { settle: false });
      const view = await state();
      if (view.sel !== selection || !view.busy || view.turn !== middle || view.queue.map(row => row.id).join() !== q3.ack.queueId)
        throw new Unavailable('确认前 Q2 轮次或 Q3 队列归属已变化');
      await b.click(mode === 'cancel' ? '#askAlternate' : '#askOk', { settle: false });
      const operation = await b.wait(() => stop.rows.find(row => row.operationId), '同线程签名停止操作');
      c.equal(operation.codexTurnId ?? null, mode === 'cancel' ? middle : null, '确认动作使用准确的停止范围');
      await b.wait(async () => position(await read(), 'turn_aborted', middle) >= 0, 'Q2 原生中断');
      await record('Q2-interrupted');
    }
    if (mode === 'pause') {
      await b.wait(async () => {
        const view = await state();
        return view.sel === selection && !view.busy && view.queue.some(row => row.id === q3.ack.queueId);
      }, '整队停止后 Q3 仍保留');
      await queueButton(q3.ack.queueId, 'edit');
      const text = await b.wait("!document.getElementById('qEdit').disabled && document.getElementById('qEdit').value", '从原队列取回可编辑内容');
      c.equal(text, q3.prompt, '原 ID 返回完整内容');
      await b.dismiss();
      c.check((await state()).queue.some(row => row.id === q3.ack.queueId), '读取队列不启动或移除原排队项');
      await remove(q3.ack.queueId);
      c.check(!nativeMessage(await read(), q3), '已暂停并明确移除的 Q3 没有进入原生轮次');
    } else {
      const last = await awaitTurn(q3, false);
      await b.wait(async () => {
        const rows = await read(), view = await state();
        return position(rows, 'task_complete', last) >= 0 && view.sel === selection && !view.busy && !view.queue.length;
      }, 'Q3 完成并排空队列', c.options.generationTimeout);
      const terminal = mode === 'natural' ? 'task_complete' : 'turn_aborted';
      const end = position(observed, terminal, middle);
      c.check(end >= 0 && end < position(observed, 'task_started', last), 'Q2 原生终态后 Q3 才启动');
      c.equal(JSON.stringify(observed.filter(row => row.payload.type === 'task_started').map(row => row.payload.turn_id)),
        JSON.stringify([first,middle,last]), '三个原生轮次按序各启动一次');
    }
    return { thread: target.thread, entries, trace, stop: stop.rows };
  } finally {
    stop.close();
    try {
      await b.dismiss();
      for (const { ack } of entries.toReversed()) {
        const view = await state();
        if (view.sel === selection && view.queue.some(row => row.id === ack.queueId)) await remove(ack.queueId);
      }
    } catch (error) { c.cleanup.errors.push({ thread: target.thread, queue: error.message }); }
    await fs.writeFile(path.join(c.directory, 'fifo.json'), JSON.stringify({ target, entries, trace, stop: stop.rows, native: observed }, null, 2) + '\n');
  }
}

export default [
  ['execution.codex-native-fifo', 'Codex 原生队列自然 FIFO', 'natural'],
  ['sessions.codex-native-fifo-q1-q2-q3-cancel', 'Codex 原生队列精确中断中间轮次后续接', 'cancel'],
  ['execution.codex-native-fifo-pause', 'Codex 停止并暂停队列、读取与移除原排队项', 'pause'],
].map(([id, title, mode]) => ({ id, title, mode: 'generate', apps: ['codex'], refs: ['F06'], run: (c, app) => executeFifo(c, app, mode) }));
