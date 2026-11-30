import { attr } from '../context.mjs';
import { browserDeadline, Unavailable } from '../browser.mjs';
import { distribution } from './stress.mjs';

const sampleResources = async b => {
  const metrics = Object.fromEntries((await b.cdp.send('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]));
  return {
    heap: metrics.JSHeapUsedSize, nodes: metrics.Nodes, listeners: metrics.JSEventListeners,
    ...await b.read(`({requests:performance.getEntriesByType('resource').length,
      connected:[...computerSockets.values()].filter(link=>link.socket?.readyState===1).length,
      pending:pendingSends.size, navigation:!!selectedConversation.navigation})`),
  };
};

async function idleSurface(c, target, round) {
  const { b } = c;
  const state = await b.wait(async () => {
    const current = await b.snapshot();
    return current.ready && !current.opening && !current.sheet && !current.pending && current;
  }, `第 ${round} 轮视图完成加载`);
  c.equal(state.computer, c.computer, `第 ${round} 轮仍在已签名的同一电脑`);
  c.equal(state.thread, target.thread, `第 ${round} 轮正文属于实际选择的原生线程`);
  c.check(state.ready && !state.opening && !state.sheet && !state.pending, `第 ${round} 轮无遗留加载、抽屉或发送`);
}

export default [
  { id: 'stress.browser-resume', title: '短时前后台往返与原生会话恢复',
    refs: ['F01', 'F15', 'R12', 'S06'], mode: 'stress', apps: true, async run(c, app) {
      const { b, options } = c;
      const target = await c.target(app); await c.open(target);
      if (target.state === 'wait' || await b.read('lastChat.busy')) throw new Unavailable('需要已登记的空闲原生会话');
      const initial = await b.read('({app:currentApp,sel:viewSel,thread:lastChat.thread})');
      const { targetId } = await b.cdp.send('Target.createTarget', { url: 'about:blank', background: false });
      const samples = [];
      try {
        await b.cdp.send('Page.bringToFront');
        await browserDeadline(options.stressTimeout, '短时前后台压力总时限', async () => {
          for (let i = 1; i <= options.iterations; i++) {
            const start = performance.now();
            await b.cdp.send('Target.activateTarget', { targetId });
            await b.wait('document.hidden', '实际浏览器进入后台');
            await b.cdp.send('Page.bringToFront');
            await b.wait(`!document.hidden&&authed&&windowReady&&ws?.readyState===1&&lastChat?.thread===${attr(target.thread)}`, '实际浏览器回到前台并保留原生会话');
            c.equal(await b.read('viewSel'), initial.sel, `第 ${i} 轮前后台没有切换窗口或会话`);
            await idleSurface(c, target, i);
            samples.push(Math.round(performance.now() - start));
          }
        });
      } finally {
        await b.cdp.send('Target.closeTarget', { targetId });
        await b.cdp.send('Page.bringToFront');
      }
      return { thread: target.thread, samples, timingMs: distribution(samples), scope: 'Chrome 短时间可见性往返' };
    } },
  { id: 'stress.mixed-local', title: '长时间混合操作、跨项目切换与资源采样',
    refs: ['R01', 'R08', 'S02', 'S03', 'S07'], mode: 'stress', apps: true, async run(c, app) {
      const { b, options } = c;
      const first = await c.target(app, 'A'), secondApp = options.targets?.stress?.secondApp || app;
      if (!['codex', 'cursor', 'devin', 'opencode'].includes(secondApp))
        throw new Unavailable('stress.secondApp 必须是已有的实际适配器');
      const second = await c.target(secondApp, 'B');
      if (first.thread === second.thread || !first.root || !second.root || first.root === second.root
          || first.state === 'wait' || second.state === 'wait') throw new Unavailable('需要 --targets 指定两个不同项目的空闲只读会话');
      const duration = Number(options.targets?.stress?.mixedDurationMs || 0);
      if (!Number.isFinite(duration) || duration < 0 || duration + options.timeout >= options.stressTimeout)
        throw new Unavailable('压力时长应小于 --stress-timeout，并为最终回读预留时间');
      await b.cdp.send('Performance.enable');
      const started = performance.now(), rounds = [], samples = [];
      try {
        samples.push({ phase: 'start', ...await sampleResources(b) });
        await browserDeadline(options.stressTimeout, '混合操作压力总时限', async () => {
          for (let i = 0; i < options.iterations || performance.now() - started < duration; i++) {
            const target = i % 2 ? second : first;
            const opened = await c.open(target);
            const choices = await c.menu('model');
            c.check(choices.length > 0, '真实模型目录有候选');
            await b.dismiss();
            c.check(await b.read(`currentApp===${attr(target.app)}&&lastChat?.thread===${attr(target.thread)}`), '模式菜单读取保持应用和线程归属');
            await idleSurface(c, target, i + 1);
            rounds.push({ i, thread: target.thread, elapsedMs: opened.elapsedMs });
            if (i % 5 === 4) {
              samples.push({ phase: 'active', round: i + 1, ...await sampleResources(b) });
              await c.stressProgress({ phase: 'mixed-local', round: i + 1, elapsedMs: Math.round(performance.now() - started) });
            }
            await b.home();
          }
        });
        samples.push({ phase: 'end', ...await sampleResources(b) });
        await b.wait("!selectedConversation.navigation&&!pendingSends.size&&!document.querySelector('#sheet.open')", '总览完成清理');
        samples.push({ phase: 'settled', ...await sampleResources(b) });
        return { rounds, samples, timingMs: distribution(rounds.map(row => row.elapsedMs)),
          elapsedMs: Math.round(performance.now() - started), configuredDurationMs: duration,
          note: '只报告实际资源采样和关页归属，堆增长由独立证据判断' };
      } finally {
        await b.cdp.send('Performance.disable');
      }
    } },
];
