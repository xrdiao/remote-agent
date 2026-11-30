import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';

const exec = promisify(execFile);

async function captureProcesses(pid) {
  const cmd = await exec('ps', ['-eo', 'pid=,ppid=,args=']);
  return cmd.stdout.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return match && Number(match[2]) === pid && /(?:-f (?:x11grab|gdigrab) |visual\/linux\.py capture )/.test(match[3])
      ? [{ pid: Number(match[1]), windowId: /-window_id\s+(\S+)/.exec(match[3])?.[1] || null }] : [];
  });
}

function visualFrames(b) {
  const frames = [], commands = [];
  const listeners = {};
  for (const direction of ['Received', 'Sent']) {
    const method = 'Network.webSocketFrame' + direction;
    listeners[method] = b.cdp.handlers.get(method);
    b.cdp.on(method, event => {
      listeners[method]?.(event);
      if (event.response.opcode !== 1) return;
      const wire = event.response.payloadData;
      try {
        const message = JSON.parse(direction === 'Sent' ? wire.slice(wire.indexOf('\n') + 1) : wire);
        if (direction === 'Sent') commands.push(message.t);
        else if (message.t === 'frame' && message.visual === true)
          frames.push({ width: message.w, height: message.h, sha256: createHash('sha256').update(message.data, 'base64').digest('hex') });
      } catch { /* unrelated frame */ }
    });
  }
  return { frames, commands, close() {
    for (const [method, previous] of Object.entries(listeners)) {
      if (previous) b.cdp.on(method, previous);
      else b.cdp.handlers.delete(method);
    }
  } };
}

async function pinch(b) {
  const spot = await b.read(`(() => {
    const r=document.querySelector('#screen').getBoundingClientRect();
    const left=Math.max(r.left,0), right=Math.min(r.right,innerWidth);
    const top=Math.max(r.top,0), bottom=Math.min(r.bottom,innerHeight);
    return {x:(left+right)/2,y:(top+bottom)/2,radius:Math.min(45,(right-left)/5,(bottom-top)/5)};
  })()`);
  const points = scale => [-1, 1].map((sign, id) => ({ x: spot.x + sign * spot.radius * scale, y: spot.y, id }));
  await b.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(.6) });
  try { await b.cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(1.4) }); }
  finally { await b.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }
}

export default [
  { id: 'client.visual-window-lifecycle', title: '真实窗口切换、只读触控、刷新和捕获释放',
    refs: ['F14', 'F21', 'S07'], mode: 'write', async run(c) {
      const { b, options } = c, configured = options.targets?.client?.visualWindows;
      if (!b.mobile || !Array.isArray(configured) || configured.length !== 2
          || configured.some(title => typeof title !== 'string' || !title.startsWith('RAQA ')) || configured[0] === configured[1])
        throw new Unavailable('需要两个明确登记的自有 RAQA 绘图窗口，首个是已保存的恢复目标');
      const dataDir = options.registryConfig.relay.dataDir;
      const cutover = JSON.parse(await fs.readFile('_shots/mobile-v533-official/cutover.json', 'utf8'));
      if (process.platform !== 'linux' || options.appUrl !== 'http://127.0.0.1:3939/')
        throw new Unavailable('此处从正式 Linux/X11 回读捕获资源');
      const savedFile = path.join(dataDir, 'visual.json');
      const savedBytes = await fs.readFile(savedFile, 'utf8').catch(error => {
        if (error.code === 'ENOENT') throw new Unavailable('没有现成的自有画面恢复目标。先从正式专用 QA 标签选择登记的首个窗口并退出画面');
        throw error;
      });
      const read = JSON.parse(savedBytes);
      const { visualWindows } = await import('../../../server/visual/capture.mjs');
      const nativeWindows = await visualWindows().catch(error => { throw new Unavailable('读取本机窗口失败：' + error.message); });
      const targets = configured.map(title => nativeWindows.filter(row => row.title === title));
      if (targets.some(rows => rows.length !== 1) || String(read.id) !== String(targets[0][0].id))
        throw new Unavailable('X11 实际窗口与登记标题或已保存的恢复目标不一致。Wayland 需要真实门户授权及不同取证。');
      if ((await captureProcesses(cutover.pid)).length) throw new Unavailable('当前正式绘图捕获已有查看者，需要在本轮窗口可独占时执行');
      const [first, second] = targets.map(rows => rows[0]);
      await c.open(await c.target('opencode', 'visual', true));
      const wire = visualFrames(b);
      const selectWindow = async target => {
        await b.click('#visualChoose');
        const listed = await b.wait(`visualWindows.find(w=>w.id===${attr(target.id)}&&w.title===${attr(target.title)})`, '新鲜目录命中登记的自有窗口');
        c.equal(listed.id, target.id, '手机窗口目录返回确切的本机窗口 ID');
        const offset = wire.frames.length;
        await b.click(`#sheet ${by('data-visual-id', target.id)}`);
        await b.wait(`mode==='screen'&&visualState.state==='live'&&visualState.title===${attr(target.title)}&&screen.complete&&screen.naturalWidth>0`, '当前窗口的真实帧');
        const frame = await b.wait(() => wire.frames.slice(offset).at(-1), '实际收到 JPEG 帧');
        const process = await b.wait(async () => (await captureProcesses(cutover.pid)).find(row => row.windowId === String(target.id)), '本机捕获进程指向所选窗口');
        const dimensions = await b.read('({width:screen.naturalWidth,height:screen.naturalHeight})');
        c.equal(dimensions.width, frame.width, '页面实际加载帧的原生宽度');
        c.equal(dimensions.height, frame.height, '页面实际加载帧的原生高度');
        return { windowId: target.id, ...frame, capturePid: process.pid };
      };
      let changed = false;
      try {
        await b.menu('screen');
        await b.wait("mode==='screen'&&!document.querySelector('#visualCaption').hidden", '进入真实画面');
        const a = await selectWindow(first);
        const start = wire.commands.length;
        c.check(await b.has('#visualCaption .visualReadOnly'), '画面明确为只读');
        c.check(!await b.has('#screenKeys button'), '未提供桌面键盘注入控件');
        await pinch(b);
        await b.wait('zoom>1.2&&parseInt(document.querySelector("#visualZoom").textContent,10)>120', '真实双指放大');
        await b.swipe('#screen', 'down');
        await b.click('#zoom');
        c.equal(await b.read('zoom'), 1, '适应按钮恢复原比例');
        c.check(!wire.commands.slice(start).some(t => ['click', 'tap', 'key', 'wheel', 'scroll', 'drag', 'input'].includes(t)), '画面手势未发桌面输入命令');
        changed = true;
        const z = await selectWindow(second);
        c.check(z.windowId !== a.windowId && z.capturePid !== a.capturePid, '切换到独立的实际窗口及捕获进程');
        c.check(z.sha256 !== a.sha256, '两个登记窗口的帧包含不同像素');
        const frames = wire.frames.length, commands = wire.commands.length;
        await b.click('#refresh');
        await b.wait(() => wire.commands.slice(commands).includes('refresh') && wire.frames.length > frames, '刷新发出真实命令并收到后续帧');
        c.equal(await b.read('visualState.title'), second.title, '刷新属于当前窗口');
        return { windows: [a, z], readOnly: true };
      } finally {
        try {
          await b.dismiss();
          if (await b.read("mode==='screen'")) {
            if (changed) await selectWindow(first);
            await b.click('#visualBack');
            await b.wait("mode==='chat'", '退出画面恢复对话');
          }
          await b.wait(async () => !(await captureProcesses(cutover.pid)).length, '退出后回收本轮捕获进程');
          c.equal(await fs.readFile(savedFile, 'utf8'), savedBytes, '既有画面首选窗口记录逐字节恢复');
        } finally { wire.close(); }
      }
    } },
];
