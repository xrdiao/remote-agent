import { readFusionAcceptanceRecord } from '../../../server/core/maintenance.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';

const workbench = (c, id) => `[data-fusion-open=${attr(id)}]${by('data-computer', c.computer)}`;

async function subscribed(c, sample) {
  const { b } = c, expr = `fusionWorkspaces.get(${attr(c.computer)})`;
  await b.home();
  const prior = await b.read(`${expr}?.requestId||''`);
  await b.click('#ovTabs [data-v="fusion"]');
  await b.wait(`!!${expr}?.requestId&&${expr}.requestId!==${attr(prior)}&&Array.isArray(${expr}.apps)`, '正式电脑工作台真实新目录请求');
  const run = await b.read(`${expr}.runs.find(row=>row.id===${attr(sample.runId)})||null`);
  if (!run) throw new Unavailable('明确登记的自有工作台不在当前电脑目录');
  c.equal(run.project.root, sample.project, '工作台目录精确命中自有 QA 项目');
  c.equal(run.main.target.threadId, sample.mainThread, '工作台主绑定命中登记的原生线程');
  return run;
}

async function sampleLedger(c, expected) {
  if (!expected || !/^[a-f0-9-]{36}$/.test(expected.runId || '') || !/^[a-f0-9]{64}\.json$/.test(expected.shard || '')
      || typeof expected.project !== 'string' || !expected.mainThread)
    throw new Unavailable('需要登记本轮或前一批自有工作台的 ID、分片文件名、项目和主线程');
  if (!/^\/home\/rong\/atest\/remote-agent\/_shots\/browser-tests\/[^/]+\/worker-\d+\/[^/]+\/qa-work\/projects\/fusion[^/]*$/.test(expected.project))
    throw new Unavailable('只读取本机浏览器 QA 登记的专用测试工作台');
  const run = readFusionAcceptanceRecord(c.options.registryConfig.relay.dataDir, expected.shard);
  c.equal(run.id, expected.runId, '落盘记录的工作台 ID 和登记一致');
  c.equal(run.project.root, expected.project, '落盘项目范围和登记一致');
  const main = run.bindings.find(row => row.id === run.main.bindingId);
  c.equal(main?.threadId, expected.mainThread, '落盘的原生主线程和登记一致');
  if (run.removedAt) throw new Unavailable('工作台已正常清理，需要可回读的自有工作台样本');
  return run;
}

function durableIdentity(run) {
  return {
    bindings: run.bindings.map(({ id, role, app, threadId }) => [id, role, app, threadId]),
    attempts: run.attempts.filter(row => row.endedAt && row.nativeTerminal?.completed).map(row =>
      [row.id, row.workId || null, row.bindingId, row.native?.threadId, row.native?.turnId,
        row.native?.messageId, row.endedAt, row.status]),
    deliveries: run.works.flatMap(work => work.deliveries.map(row => [work.id, row.planId, row.mainAttemptId, row.nativeTurnId, row.endedAt])),
  };
}

export default [
  { id: 'fusion.extra.unknown-creation-protected', title: '历史未决创建保留原归属并拒绝删除工作台',
    refs: ['F19', 'X05', 'X10', 'X12'], mode: 'write', async run(c) {
      const { b } = c, sample = c.options.targets?.fusion?.unknownCreation;
      const before = await sampleLedger(c, sample);
      const pending = before.agents.flatMap(agent => agent.creations || []).find(row => row.id === sample.creationId);
      if (pending?.status !== 'unknown' || before.attempts.some(row => !row.endedAt))
        throw new Unavailable('登记的结束工作台已经没有旧 UNKNOWN 创建，或还有真实活动执行');
      c.check(!before.removal && !pending.nativeThreadId && !!pending.requestedThreadId, '记录明确是缺精确原生创建回执的既有样本');
      await subscribed(c, sample);
      const offset = b.events.length;
      await b.hold(workbench(c, sample.runId));
      await b.click('#sheet [data-agent-action="remove"]');
      await b.wait("!!document.querySelector('#sheet.open #askOk:not(:disabled)')", '显示精确工作台的删除确认');
      const confirming = await sampleLedger(c, sample);
      c.equal(confirming.revision, before.revision, '执行前自有工作台仍是同一未核对快照');
      await b.click('#sheet.open #askOk');
      const command = await b.wait(() => b.events.slice(offset).find(row => row.type === 'overview-manage-request' &&
        row.action === 'remove' && row.computer === c.computer && row.thread === sample.runId && row.operationId), '真实删除操作绑定到指定工作台');
      const response = await b.wait(() => b.events.slice(offset).find(row => row.type === 'overview-manage-ack' &&
        row.operationId === command.operationId), '正式工作台删除返回同一 operation ID');
      c.check(!response.ok && /未结束|待核对|unsettled|pending/i.test(response.error || ''), '服务器明确拒绝未知创建未核对的工作台删除');
      const after = await sampleLedger(c, sample);
      const current = after.agents.flatMap(agent => agent.creations || []).find(row => row.id === pending.id);
      c.equal(JSON.stringify(current), JSON.stringify(pending), 'UNKNOWN 创建 ID、归属和原始回执未被改写');
      c.equal(JSON.stringify(durableIdentity(after)), JSON.stringify(durableIdentity(before)), '拒绝后原绑定和已结束执行未被释放');
      c.check(!after.removal && !after.removedAt, '拒绝发生在建立删除清单或改写原生资源前');
      return { runId: sample.runId, creationId: pending.id, operationId: command.operationId, response, recovery: 'BLOCKED_NO_NATIVE_RECEIPT' };
    } },
  { id: 'fusion.extra.restart-baseline', title: '真实重载前登记同一工作台原生持久化证据',
    refs: ['F19', 'X08', 'X10'], mode: 'read', async run(c) {
      const sample = c.options.targets?.fusion?.restartSample;
      const run = await sampleLedger(c, sample);
      if (run.attempts.some(row => !row.endedAt)
          || [run.main, ...run.agents].flatMap(owner => owner.creations || []).some(row => ['creating', 'unknown'].includes(row.status)))
        throw new Unavailable('重载基线要求自有 QA 工作台已有终态且没有未决创建');
      const identity = durableIdentity(run);
      if (!identity.attempts.length || !identity.deliveries.length) throw new Unavailable('需要真实带原生完成和正式交付的自有样本');
      const runtime = JSON.parse(await fs.readFile('_shots/mobile-v533-official/cutover.json', 'utf8'));
      const visible = await subscribed(c, sample);
      c.equal(visible.main.bindingId, run.main.bindingId, '重载前真实目录与持久主绑定一致');
      const evidence = { sample, product: runtime.diffSha256, pid: runtime.pid, revision: run.revision, identity, at: new Date().toISOString() };
      await fs.writeFile(path.join(c.directory, 'fusion-restart-before.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
      return evidence;
    } },
  { id: 'fusion.extra.restart-readback', title: '已正式重载后读取既有工作台同一原生执行和交付',
    refs: ['F19', 'X08', 'X10'], mode: 'read', async run(c) {
      const file = c.options.targets?.fusion?.restartBefore;
      if (typeof file !== 'string' || !file.endsWith('/fusion-restart-before.json'))
        throw new Unavailable('需要实际重载前由 fusion.extra.restart-baseline 原地保存的记录');
      const before = JSON.parse(await fs.readFile(file, 'utf8'));
      const runtime = JSON.parse(await fs.readFile('_shots/mobile-v533-official/cutover.json', 'utf8'));
      if (before.pid !== runtime.oldPid || runtime.pid === before.pid)
        throw new Unavailable('未观察到主控真实重载之前登记的正式 relay。测试不会自行重载');
      const run = await sampleLedger(c, before.sample);
      const summary = await subscribed(c, before.sample);
      c.equal(summary.main.bindingId, run.main.bindingId, '重载后目录命中原主绑定');
      c.check(run.revision >= before.revision && before.identity.attempts.length && before.identity.deliveries.length,
        '重载前有真实终态，重载后用同一个持久工作台');
      c.equal(JSON.stringify(durableIdentity(run)), JSON.stringify(before.identity), '重载前后绑定、原生请求和自然终态交付逐项相同');
      await c.b.click(workbench(c, before.sample.runId));
      await c.b.wait(`windowReady&&currentFusionRun()?.id===${attr(run.id)}&&lastChat?.thread===${attr(before.sample.mainThread)}`, '重载后从真实工作台进入原生主会话首屏');
      c.check(await c.b.read('!chatStale&&!selectedConversation.navigation'), '重载后的主控正文来自当前绑定');
      return { runId: run.id, beforePid: before.pid, pid: runtime.pid, identity: before.identity };
    } },
];
