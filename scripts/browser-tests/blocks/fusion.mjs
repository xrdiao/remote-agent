import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';

async function workspace(c) {
  await c.b.home();
  await c.b.click('#ovTabs [data-v="fusion"]');
  return c.b.wait(`fusionWorkspaces.get(${attr(c.computer)})`, 'Fusion 只读目录');
}

export default [
  { id: 'fusion.catalog', title: 'Fusion 只读工作台目录', refs: ['F19', 'X01', 'X02'], mode: 'read', async run(c) {
    const value = await workspace(c);
    c.check(!value.error && Array.isArray(value.runs), '工作台目录可读');
    c.equal(value.runs.length, new Set(value.runs.map(row => row.id)).size, '工作台身份唯一');
    return { runs: value.runs.length };
  } },
  { id: 'fusion.observe', title: '查看 Agent 工作阶段、Worker 结果和交付', refs: ['F19', 'X08'], mode: 'read', async run(c) {
    const value = await workspace(c);
    const id = c.options.targets.fusion?.runId;
    const run = value.runs.find(row => row.id === id);
    if (!run) throw new Unavailable('请通过 RA MCP 在隔离项目登记待观察的工作台并配置其 runId');
    await c.b.click(`[data-fusion-observe=${attr(run.id)}]${by('data-computer', c.computer)}`);
    const observed = await c.b.wait(`(() => {
      const el = document.querySelector('#sheet .fusion-observer-view');
      if (!el) return null;
      return {
        html: el.innerText, workIds: Array.from(el.querySelectorAll('[data-fusion-work]'), x => x.dataset.fusionWork),
        writes: el.querySelectorAll('form,textarea,input,select,button').length,
      };
    })()`, 'Fusion 工作台只读投影');
    c.check(observed.html.includes(run.title), '显示选定工作台');
    c.check(observed.workIds.length > 0, '显示 Agent 工作项');
    c.equal(observed.writes, 0, '观察页没有执行操作');
    return observed;
  } },
];
