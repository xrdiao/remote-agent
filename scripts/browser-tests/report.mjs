import fs from 'node:fs/promises';

export function verdict(results) {
  return results.some(row => row.status === 'failed') ? 1
    : results.some(row => ['blocked', 'manual', 'not-run', 'unknown'].includes(row.status)) ? 2 : 0;
}

export function taskStatus(results) {
  return ['failed', 'unknown', 'blocked', 'not-run', 'unsupported', 'manual']
    .find(status => results.some(row => row.status === status)) || 'passed';
}

export function summary(results) {
  return results.reduce((out, row) => { out[row.status] = (out[row.status] || 0) + 1; return out; }, {});
}

export async function report(directory, data) {
  await fs.writeFile(`${directory}/results.json`, JSON.stringify(data, null, 2) + '\n');
  const clean = value => String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const versions = [...new Set((data.runs || []).map(run => run.version).filter(Boolean))];
  const lines = ['# 配对浏览器功能检查', '', `开始：${data.started}；平台：${data.platform}；网页：${data.browser?.version || versions.join(', ') || '未连接'}`,
    '', `统计：${JSON.stringify(summary(data.results))}；退出码：${verdict(data.results)}`,
    '', `证据层次：${data.proof}。浏览器结果仅覆盖所列环境和能力。`, '',
    '| 场景 | 文档编号 | 软件 | Worker | 执行毫秒 | 状态 | 失败分类 | 结果／原因 |', '| --- | --- | --- | --- | --- | --- | --- | --- |'];
  for (const row of data.results) lines.push(`| ${row.id} · ${clean(row.title)} | ${row.refs.join(', ')} | ${row.app || '共用'} | ${row.worker ?? ''} | ${row.durationMs ?? ''} | ${row.status} | ${row.failureKind || ''} | ${clean(row.reason || JSON.stringify(row.evidence || {}))}${row.screenshot ? ` [截图](${row.screenshot})` : ''}${row.workerReport ? ` [原报告](${row.workerReport})` : ''}${row.cleanupError ? '；收尾：' + clean(row.cleanupError) : ''} |`);
  if (data.metrics) {
    const { peakConcurrency, averageConcurrency, utilization, activeWorkerMs, availableWorkerMs, wallClockMs } = data.metrics;
    lines.push('', '## 调度', '', `策略 ${data.scheduler}，实际峰值并发 ${peakConcurrency}，时间加权平均并发 ${averageConcurrency.toFixed(2)}，整轮 ${wallClockMs} ms。`,
      '', `Worker 利用率 ${(100 * utilization).toFixed(1)}%，活跃 ${activeWorkerMs} Worker-ms，可用时间窗口合计 ${availableWorkerMs} Worker-ms。`,
      '', '每个 Worker 的活跃／空闲时间、等待分类、各阶段耗时和清理见 results.json。');
  }
  lines.push('', '编号仅用于追踪文档区块；基础用例通过不代表该区块全部子场景通过。自动化边界和仍待补验的分支见测试目录 README。', '',
    '## 恢复与清理', '', '```json', JSON.stringify(data.cleanup || {}, null, 2), '```', '',
    '原始错误、请求耗时、执行步骤和断言见 results.json。受阻和未执行项目不计通过。');
  await fs.writeFile(`${directory}/report.md`, lines.join('\n') + '\n');
}
