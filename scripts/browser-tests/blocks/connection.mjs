import { attr } from '../context.mjs';
import { runPairingDevice } from '../pairing-device.mjs';

export default [
  { id: 'connection.ready', title: '原配对认证及实时连接', refs: ['F01', 'F02', 'W01'], mode: 'read', async run(c) {
    const state = await c.b.read(`({authed,open:ws?.readyState===1,computer:currentComputer()?.id,version:APP_VERSION,gate:document.getElementById('gate')?.classList.contains('show')})`);
    c.check(state.authed && state.open, '既有配对已认证且 WebSocket 打开');
    c.equal(state.computer, c.computer, '执行电脑身份一致'); c.check(!state.gate, '现有配对不要求重新授权');
    return state;
  } },
  { id: 'connection.devices', title: '设备与配对管理入口', refs: ['F02'], mode: 'read', async run(c) {
    await c.b.menu('devices');
    await c.b.wait("sheetKind==='devices'&&!!document.querySelector('#sheet .deviceRows details')", '设备列表加载当前配对');
    const count = await c.b.read("document.querySelectorAll('#sheet .deviceRows details').length");
    c.check(count > 0, '设备列表包含当前配对'); await c.b.dismiss(); return { groups: count };
  } },
  { id: 'connection.reconnect', title: '主动重连保持原会话和草稿', refs: ['F01', 'R12', 'S06'], mode: 'write', apps: true, async run(c, app) {
    const target = await c.target(app, 'A', true); await c.open(target);
    const draft = c.marker + '-reconnect'; await c.draft(draft); await c.b.menu('reconnect');
    await c.b.wait(`authed&&windowReady&&lastChat?.thread===${attr(target.thread)}`, '重连首屏', c.options.timeout);
    c.equal(await c.b.read('text.value'), draft, '重连保留当前草稿'); await c.draft('');
    return { thread: target.thread, ...await c.b.snapshot() };
  } },
  { id: 'connection.unauthorized', title: '未授权读取不能访问配对数据', refs: ['F21'], mode: 'read', async run(c) {
    const response = await fetch(new URL('/api/overview', c.options.appUrl));
    c.check([401, 403].includes(response.status), '无配对签名的目录请求被拒绝');
    return { status: response.status };
  } },
  { id: 'connection.pairing-device', title: '机主批准临时设备配对、签名重放拒绝与撤销', refs: ['F02', 'F21'],
    mode: 'write', run: c => runPairingDevice(c) },
  { id: 'connection.pairing-device.2fa', title: '2FA 启用时新设备验证及机主批准', refs: ['F02', 'F21'],
    mode: 'write', run: c => runPairingDevice(c, 'secondFactor') },
  { id: 'connection.pairing-device.online-invitation', title: '在线邀请的一次性消费、批准及撤销', refs: ['F02', 'F21'],
    mode: 'write', run: c => runPairingDevice(c, 'onlineInvitation') },
];
