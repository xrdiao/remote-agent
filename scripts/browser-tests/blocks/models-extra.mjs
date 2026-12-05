import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';

// 只观察已配对页面的已签名请求与中继回包，复用 Browser 原有监听器。
export async function withWire(b, action) {
  const names = ['Network.webSocketFrameSent', 'Network.webSocketFrameReceived'];
  const previous = names.map(name => b.cdp.handlers.get(name));
  const tracked = [new Set(['openMenu', 'pickMenu', 'settings', 'closeDesktopSettings',
    'send', 'stop', 'question', 'codexRequest', 'opencodeQuestion']), new Set(['menu', 'settings', 'operation'])];
  const sent = [], received = [];
  names.forEach((name, index) => b.cdp.on(name, event => {
    previous[index]?.(event);
    if (event.response.opcode !== 1) return;
    const frame = event.response.payloadData;
    let message;
    try { message = JSON.parse(index === 0 ? frame.slice(frame.indexOf('\n') + 1) : frame); }
    catch { return; }
    if (tracked[index].has(message.t)) (index === 0 ? sent : received).push({ socket: event.requestId, message });
  }));
  const mark = () => ({ sent: sent.length, received: received.length });
  const request = (since, match, label) => b.wait(() => sent.slice(since.sent)
    .find(row => match(row.message)), label);
  const replies = (since, from) => received.slice(since.received).filter(row => row.socket === from.socket).map(row => row.message);
  const reply = (since, from, match, label) => b.wait(() => replies(since, from).find(match), label);
  async function operation(since, match, type, label) {
    const from = await request(since, m => m.operationId && m.requestId != null && match(m), `${label}请求`);
    const expected = from.message;
    b.steps.push({ action: 'native-operation-request', kind: expected.t, operationId: expected.operationId, requestId: expected.requestId, sel: expected.sel });
    const done = await reply(since, from, m => m.t === 'operation' && m.done && m.id === expected.operationId
      && m.kind === expected.t && m.requestId === expected.requestId && m.sel === expected.sel, `${label}操作终态`);
    const result = done.events.find(({ message: m }) => m.t === type && m.sel === expected.sel && m.requestId === expected.requestId)?.message;
    if (!result) throw new Error(`${label}未收到原生回执，原操作 ${expected.operationId}`);
    return { request: expected, result, operationId: done.id };
  }
  try { return await action({ mark, request, reply, operation }); }
  finally {
    names.forEach((name, index) => {
      if (previous[index]) b.cdp.on(name, previous[index]);
      else b.cdp.handlers.delete(name);
    });
  }
}

async function readMenu(c, wire, sel, kind) {
  const readKind = kind === 'effort' && sel.startsWith('codex|') ? 'model' : kind;
  const since = wire.mark();
  await c.menu(readKind);
  const from = await wire.request(since, m => m.t === 'openMenu' && m.kind === readKind && m.sel === sel, '读取指定会话的原生菜单');
  const menu = await wire.reply(since, from, m => m.t === 'menu' && m.kind === readKind && m.sel === sel
    && m.requestId === from.message.requestId, '同一请求的原生菜单回包');
  c.check(!menu.error, menu.error || '原生菜单读取成功');
  await c.b.wait(`!menuPending&&menuSheetKind===${attr(readKind)}`, '新鲜原生菜单已渲染');
  if (readKind === kind) return menu;
  if (!menu.effortItems?.length) return { ...menu, items: [] };
  await c.b.click('#sheet [data-effort-open]');
  await c.b.wait(`!menuPending&&menuSheetKind===${attr(kind)}`, '新鲜原生菜单已渲染');
  return { ...menu, items: menu.effortItems };
}

async function pick(c, wire, sel, kind, label, selector) {
  const since = wire.mark();
  await c.b.click(selector);
  const ack = await wire.operation(since, m => m.t === 'pickMenu' && m.kind === kind && m.label === label && m.sel === sel,
    'menuPicked', `设置 ${kind} ${label}`);
  c.check(ack.result.kind === kind && ack.result.label === label, '回执匹配原设置和选项');
  await c.b.wait('!modelSwitchRequest', '界面已处理对应设置回执');
  return ack;
}

async function roundTrip(c, app, kind) {
  const target = await c.target(app, `settings-${kind}`, true);
  await c.ensureCurrent(target);
  const { sel } = await c.nativeSelection(target);
  if (kind === 'effort') {
    const capability = await c.b.read("capabilityState('effort')");
    if (!capability.available) throw new Unavailable(capability.reason || '当前原生会话没有可操作的思考强度');
  }
  return withWire(c.b, async wire => {
    const fast = kind === 'fast';
    const menuKind = fast ? 'model' : kind;
    const read = () => readMenu(c, wire, sel, menuKind);
    const selected = menu => fast ? menu.fast?.on : menu.items.find(row => row.checked)?.label;
    const initial = await read();
    const original = selected(initial);
    const alternate = fast ? !original : initial.items.find(row => !row.checked && !row.disabled)?.label;
    if (original == null || alternate == null) {
      await c.b.dismiss();
      throw new Unavailable('所选原生模型没有可往返的设置选项');
    }
    const apply = async value => {
      const label = fast ? (value ? 'on' : 'off') : value;
      const selector = fast ? `#sheet ${by('data-fast', label)}` : `#sheet ${by('data-kind', kind)}${by('data-label', label)}`;
      return pick(c, wire, sel, kind, label, selector);
    };
    const check = (menu, value) => {
      c.equal(selected(menu), value, '独立原生菜单回读确认设置');
      return c.b.wait(fast
        ? `document.querySelector('#sheet [data-fast]')?.dataset.fast===${attr(value ? 'off' : 'on')}`
        : `!!document.querySelector(${attr(`#sheet ${by('data-kind', kind)}${by('data-label', value)}.cur`)})`, '原生选中状态渲染');
    };
    const operations = [];
    let readback;
    try {
      await check(initial, original);
      const ack = await apply(alternate);
      operations.push(ack);
      readback = await read();
      if (!ack.result.ok) {
        await check(readback, original);
        throw new Error(`原生拒绝切换 ${kind}，原选项已回读，操作 ${ack.operationId}`);
      }
      await check(readback, alternate);
    } finally {
      try {
        readback ??= await read();
        if (selected(readback) !== original) {
          const restore = await apply(original);
          operations.push(restore);
          c.check(restore.result.ok === true, '原生确认恢复初始设置');
          readback = await read();
        }
        await check(readback, original);
      } finally { await c.b.dismiss(); }
    }
    return { thread: target.thread, original, alternate, operations };
  });
}

export default [
  { id: 'models.fast-roundtrip', title: '原生 Fast 开关往返与签名回读', refs: ['F08', 'W04'], mode: 'write',
    apps: ['cursor', 'devin'], run: (c, app) => roundTrip(c, app, 'fast') },
  { id: 'models.effort-roundtrip', title: '思考强度往返与原生回执', refs: ['F08', 'W04'], mode: 'write',
    apps: true, run: (c, app) => roundTrip(c, app, 'effort') },
  { id: 'models.opencode-permission-roundtrip', title: 'OpenCode 会话审批设置往返与原生回读', refs: ['F08', 'W03'], mode: 'write',
    apps: ['opencode'], run: (c, app) => roundTrip(c, app, 'permission') },
  { id: 'models.native-settings-navigation', title: '原生设置只读导航和返回', refs: ['F08', 'W03'], mode: 'write', apps: ['codex', 'cursor', 'devin'], async run(c, app) {
    const target = await c.target(app, 'settings-navigation', true);
    await c.ensureCurrent(target);
    const { sel } = await c.nativeSelection(target);
    const b = c.b;
    const sheet = app === 'codex' ? 'codex-settings' : 'settings';
    const nav = '#sheet .codexSettingsNav';
    const navAttr = 'data-settings-nav';
    return withWire(b, async wire => {
      if (app === 'codex') {
        const since = wire.mark();
        await b.menu('settings');
        const from = await wire.request(since, m => m.sel === sel && m.t === 'settings' && m.requestId != null, 'App Server 设置读取请求');
        const data = await wire.reply(since, from, m => m.t === 'settings' && m.codex && m.requestId === from.message.requestId, 'App Server 设置回包');
        await b.wait(`sheetKind===${attr(sheet)}&&document.querySelector('#codexInstructions')?.value===${attr(data.instructions.value)}`, '展示 App Server 指令');
        await b.dismiss();
        c.equal((await c.nativeSelection(target)).sel, sel, '关闭设置后仍是同一 QA 会话');
        return { thread: target.thread, requestIds: [data.requestId] };
      }
      const read = async row => {
        const since = wire.mark();
        if (row) await b.click(`${nav} ${by(navAttr, row.id)}`);
        else await b.menu('settings');
        const from = await wire.request(since, m => m.sel === sel && m.t === 'settings' && m.section === row?.label, '原生设置读取请求');
        const data = await wire.reply(since, from, m => m.t === 'settings' && !m.codex, '原生设置回包');
        const sections = data.nav.map(label => ({ id: label, label, current: label === data.current }));
        const current = sections.find(item => item.current);
        c.check(current && sections.filter(item => item.current).length === 1, '原生设置提供唯一当前栏目');
        c.check(data.sections.length > 0, '原生回包包含当前设置栏目的正文');
        await b.wait(`sheetKind===${attr(sheet)}&&document.querySelector(${attr(`${nav} .cur`)})?.getAttribute(${attr(navAttr)})===${attr(current.id)}`, '展示原生设置的当前栏目');
        return { current, sections, requestId: data.requestId };
      };
      let original, current;
      try {
        original = current = await read();
        const next = original.sections.find(row => !row.current && !row.disabled);
        if (!next) throw new Unavailable('原生设置未提供可导航的第二栏目');
        current = await read(next);
        c.equal(current.current.label, next.label, '原生设置切换到实际点击的栏目');
      } finally {
        try {
          if (original && await b.has(nav)) {
            const restore = current.sections.find(row => row.label === original.current.label);
            c.check(restore, '原栏目仍可定位');
            const restored = await read(restore);
            c.equal(restored.current.label, original.current.label, '原生设置恢复原栏目');
            b.steps.push({ action: 'settings-restore', requestId: restored.requestId, section: restored.current.label });
          }
        } finally {
          if (await b.read(`sheetKind===${attr(sheet)}`)) {
            const since = wire.mark();
            await b.dismiss();
            await wire.request(since, m => m.t === 'closeDesktopSettings' && m.sel === sel, '原生设置关闭请求');
          }
          c.equal((await c.nativeSelection(target)).sel, sel, '关闭设置后仍是同一 QA 会话');
        }
      }
      return { thread: target.thread, initial: original.current, visited: current.current, requestIds: [original.requestId, current.requestId].filter(id => id != null) };
    });
  } },
];
