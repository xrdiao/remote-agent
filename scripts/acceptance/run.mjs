#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { openTransport, writeJson } from './transport.mjs';
import { apps, cases, gate, runSuite } from './suite.mjs';

const help = `Usage: node scripts/acceptance/run.mjs --target URL --computer-id ID
  --apps codex,cursor,devin,claude,opencode,agy --project /host/path/_shots/mcp-acceptance
  --run-id RUN --output DIR [--timeout 150] [--cases new,settings] [--core new,continue,queue,approval,cancel,settings,history,capacity]
  [--token-file PATH | --bridge PRIVATE-NEW-DIR] [--resume]
  [--phase run|before-restart|after-restart --boot-id ID]
The project parent must already contain <run-id>/<app> on the target. For agy use ~/atest/agy-accept/<directory> as an absolute path.
Exit 0: core PASS. 1: core FAIL. 2: core BLOCKED. 3: runner/configuration failure.
See scripts/acceptance/README.md for the deployment contract.
`;

const optionNames = ['target', 'computer-id', 'apps', 'project', 'timeout', 'output', 'run-id', 'core', 'cases', 'token-file', 'bridge', 'phase', 'boot-id'];
const parse = () => parseArgs({
  options: {
    ...Object.fromEntries(optionNames.map(key => [key, { type: 'string' }])),
    help: { type: 'boolean', short: 'h' }, resume: { type: 'boolean' },
  },
}).values;
const cleanCell = value => String(value ?? '').replace(/[\r\n]+/g, ' ').replaceAll('|', '\\|');
const csv = value => [...new Set(value.split(',').map(x => x.trim()).filter(Boolean))];

function markdown(report) {
  const header = ['# MCP 原生实机验收', '', `- 中继 ${report.target}（${report.computer_id}）`,
    `- Run ID ${report.run_id}`, `- 隔离项目 ${report.project}`, `- 最近阶段 ${report.phase}`,
    `- 核心项 ${report.core.join(', ')}`, `- 退出码 ${report.exit_code ?? '运行中'}`,
    ...(report.fatal ? [`- Runner 错误 ${cleanCell(report.fatal)}`] : []), '',
    '| 阶段 | 软件 | 用例 | 结果 | 耗时 | 任务 ID | 证据 / 原因 |',
    '| --- | --- | --- | --- | ---: | --- | --- |'];
  for (const row of report.results) header.push('| ' + [row.phase, row.app, row.case, row.status,
    row.elapsed_ms + ' ms', row.task_ids.join(', '), typeof row.detail === 'object' ? JSON.stringify(row.detail) : row.detail,
  ].map(cleanCell).join(' | ') + ' |');
  return header.join('\n') + '\n\n逐次关键回执见 [results.json](results.json)。\n';
}

async function main() {
  const options = parse();
  if (options.help) { process.stdout.write(help); return 0; }
  const selected = csv(options.apps || '');
  const phase = options.phase || 'run';
  const project = options.project || '';
  const isolationRoot = selected.includes('agy')
    ? /^\/(?:[^/\0\r\n]+\/)*atest\/agy-accept\/[^\0\r\n]+$/
    : /^\/(?:[^/\0\r\n]+\/)*_shots\/[^\0\r\n]+$/;
  const bootId = options['boot-id'];
  const timeout = Number(options.timeout || 150);
  if (!options.target || !/^[a-z0-9.-]{1,64}$/i.test(options['computer-id'] || '')
      || !options.output || !/^[a-z0-9][a-z0-9-]{2,50}$/i.test(options['run-id'] || '')
      || !selected.length || selected.some(app => !apps.includes(app))
      || !['run', 'before-restart', 'after-restart'].includes(phase)
      || phase !== 'run' && !/^[a-z0-9:._-]{1,100}$/i.test(bootId || '')
      || !Number.isSafeInteger(timeout) || timeout < 10 || timeout > 1200
      || !isolationRoot.test(project)
      || options.project.split('/').some(part => part === '.' || part === '..'))
    throw Error('invalid_acceptance_arguments');
  const selectedCases = options.cases ? csv(options.cases) : [...cases];
  if (options.cases && (!selectedCases.length || selectedCases.some(name => !cases.includes(name))
      || !selectedCases.includes('new') && selectedCases.some(name => !['cleanup', 'capacity', 'restart'].includes(name))))
    throw Error('invalid_acceptance_case_selection');
  for (const always of ['cleanup', 'capacity']) if (!selectedCases.includes(always)) selectedCases.push(always);
  const core = csv(options.core || (phase === 'run' ? selectedCases.filter(name => !['cleanup', 'restart'].includes(name)).join(',') : 'restart'));
  if (!core.length || core.some(name => !cases.includes(name)
      && !selected.some(app => cases.some(item => name === app + '.' + item))))
    throw Error('invalid_core_cases');
  if (core.some(name => phase === 'run' ? !selectedCases.includes(name.split('.').at(-1)) : name.split('.').at(-1) !== 'restart'))
    throw Error('core_case_not_selected');
  const base = options.project.replace(/\/+$/, '');
  const output = path.resolve(options.output);
  if (phase === 'run' && !options.resume) await fs.mkdir(output, { mode: 0o700 });
  const reportFile = path.join(output, 'results.json');
  const journalFile = path.join(output, 'journal.json');
  const context = {
    schema: 1, run_id: options['run-id'], target: options.target, computer_id: options['computer-id'], project: base, apps: selected, selected_cases: selectedCases,
  };
  let report = { ...context, started_at: new Date().toISOString(), results: [] };
  let journal = { ...context, tasks: {}, operations: {} };
  if (options.resume || phase !== 'run') {
    report = JSON.parse(await fs.readFile(reportFile, 'utf8'));
    journal = JSON.parse(await fs.readFile(journalFile, 'utf8'));
    if (Object.keys(context).some(key => JSON.stringify(context[key]) !== JSON.stringify(journal[key])
        || JSON.stringify(context[key]) !== JSON.stringify(report[key]))) throw Error('acceptance_run_context_mismatch');
    if (phase !== 'run') report.results = report.results.filter(row => row.phase !== phase);
  }
  Object.assign(report, { phase, core, fatal: undefined, exit_code: undefined });
  const persist = async () => {
    await writeJson(journalFile, journal);
    await writeJson(reportFile, report);
  };
  await persist();
  let transport;
  try {
    transport = await openTransport({ ...options, timeoutMs: timeout * 1000 });
    await runSuite({ transport, report, journal, persist, phase, bootId, timeoutMs: timeout * 1000 });
    report.exit_code = gate({ ...report, results: report.results.filter(row => row.phase === phase) }, new Set(core));
  } catch (error) {
    // Avoid leaking URLs, secrets or headers through transport exception messages.
    const message = error.message || '';
    report.fatal = /^[a-zA-Z0-9_.:-]{1,120}$/.test(message) ? message : 'acceptance_transport_or_runtime_error';
    report.exit_code = 3;
  } finally {
    await transport?.close().catch(() => {});
    report.finished_at = new Date().toISOString();
    await persist();
    await fs.writeFile(path.join(output, 'report.md'), markdown(report), { mode: 0o600 });
  }
  process.stdout.write(JSON.stringify({ exit_code: report.exit_code, output, run_id: report.run_id }) + '\n');
  return report.exit_code;
}

main().then(code => { process.exitCode = code; }).catch(error => {
  const message = error.message || '';
  process.stderr.write((/^[a-zA-Z0-9_.:-]{1,120}$/.test(message) ? message : error.code || 'acceptance_configuration_error') + '\n');
  process.exitCode = 3;
});
