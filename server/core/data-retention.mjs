#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { archiveUnknownFile, dayMs, eligibleUnknown, readTaskRows, sha256, UNKNOWN_ARCHIVE, unknownPolicy } from './legacy-task-retention.mjs';

const source = fileURLToPath(new URL('../../', import.meta.url));
const retentionScript = 'scripts/data-retention.mjs';
const ledger = 'ra-mcp-tasks-v1';
const benchmark = 'opencode-2080-32k-20261119';
const recoverable = /^(?:[^/]+\.gguf|[^/]+\.tar\.gz)$/;
const purposes = {
  asr: '语音模型、环境和配置', 'chat-images': '原生会话图片', uploads: '用户上传与暂存',
  'ra-mcp-operations': '在途及待确认操作回执', 'ra-mcp-operations-archive-v1': '原操作收据与去重围栏',
  'ra-mcp-request-ids-v2': '请求 ID 绑定', 'ra-mcp-request-ids-archive-v2': '旧请求 ID 去重绑定',
  'ra-mcp-tasks-v1': '任务台账和 UNKNOWN 归档', 'fusion.json.runs': 'Fusion 工作历史',
  'control-log': '控制操作审计', 'peer-workspaces': 'peer 工作区授权', 'peer-jobs': 'peer 作业',
  'peer-workspace-trust': 'peer 设备及工作区信任',
};
const policy = Object.freeze({ shotsDays: 30, shotsNewest: 20, downloadDays: 14, disabledAsrDays: 30,
  imageReviewDays: 90, imageCountReview: 20000, operationCountReview: 10000, operationBytesReview: 256 * 1024 * 1024 });
const byName = (a, b) => a.name.localeCompare(b.name);

function entries(directory) {
  try { return fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function measure(file, rootDevice, visited = new Set()) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat || stat.dev !== rootDevice) return { bytes: 0, mtime: 0, files: 0, skipped: 1 };
  let bytes = stat.blocks * 512;
  let files = Number(stat.isFile()), mtime = stat.mtimeMs;
  let skipped = Number(stat.isSymbolicLink());
  if (stat.isFile() && stat.nlink > 1) {
    if (visited.has(stat.ino)) bytes = 0;
    else visited.add(stat.ino);
  }
  if (stat.isDirectory()) for (const entry of entries(file)) {
    const child = measure(path.join(file, entry.name), rootDevice, visited);
    bytes += child.bytes;
    mtime = Math.max(mtime, child.mtime);
    files += child.files;
    skipped += child.skipped;
  }
  return { bytes, mtime, files, skipped };
}

function withoutLinks(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || fs.realpathSync(directory) !== directory) throw Error('expected real directory: ' + directory);
  return stat.dev;
}

function readDocs(roots) {
  const docs = new Map();
  function add(file, root) {
    if (/\/data-retention\.md$/.test(file)) return;
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
    const label = path.join(path.basename(root), path.relative(root, file));
    docs.set(label, fs.readFileSync(file, 'utf8'));
  }
  function walk(directory, root) {
    for (const entry of entries(directory)) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file, root);
      else if (entry.isFile() && entry.name.endsWith('.md')) add(file, root);
    }
  }
  for (const root of roots) {
    add(path.join(root, 'HANDOFF.md'), root);
    walk(path.join(root, 'docs'), root);
  }
  return terms => {
    // A complete path component or ID avoids pinning unrelated similarly named runs.
    const matches = terms.map(term => {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return [term, new RegExp('(?:^|[^A-Za-z0-9_-])' + escaped + '(?=$|[^A-Za-z0-9_-])', 'm')];
    });
    return [...docs].filter(([, text]) => matches.some(([term, pattern]) => text.includes(term) && pattern.test(text)))
      .map(([label]) => label);
  };
}

function trackedWorktrees(shots) {
  try {
    return execFileSync('git', ['-C', path.dirname(shots), 'worktree', 'list', '--porcelain'],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
  } catch { return []; }
}

function inventory(root) {
  const dev = withoutLinks(root), visited = new Set();
  return entries(root).filter(entry => entry.isDirectory()).sort(byName).map(entry => {
    const target = path.join(root, entry.name);
    return { name: entry.name, path: target, ...measure(target, dev, visited) };
  });
}

async function digestFile(file) {
  const digest = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

async function downloadCandidates(shots, docs, now, verify) {
  const assets = path.join(shots, benchmark, 'assets');
  const sums = path.join(assets, 'SHA256SUMS');
  const parent = path.dirname(assets);
  if (!fs.lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()
      || !fs.lstatSync(assets, { throwIfNoEntry: false })?.isDirectory()
      || !fs.lstatSync(sums, { throwIfNoEntry: false })?.isFile()) return [];
  const rows = [];
  for (const line of fs.readFileSync(sums, 'utf8').split('\n')) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!match || !recoverable.test(match[2]) || match[2].includes('..')) continue;
    const file = path.join(assets, match[2]);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    const references = docs([benchmark, match[2]]);
    const result = { path: file, bytes: stat.blocks * 512, mtime: stat.mtimeMs, references };
    if (references.length || stat.nlink !== 1 || now - stat.mtimeMs < policy.downloadDays * dayMs)
      rows.push({ ...result, decision: 'keep', reason: references.length ? 'documented_evidence'
        : stat.nlink !== 1 ? 'shared_file' : 'recent_asset' });
    else {
      const verified = verify && await digestFile(file) === match[1];
      rows.push({ ...result, sha256: match[1], verified, decision: verified ? 'delete_review' : 'keep',
        reason: verified ? 'verified_reproducible_download' : 'checksum_not_verified' });
    }
  }
  return rows;
}

function unknownCandidates(data, docs, now) {
  const directory = path.join(data, ledger);
  const errors = [];
  const rows = readTaskRows(directory, name => errors.push(name));
  const archived = readTaskRows(path.join(directory, UNKNOWN_ARCHIVE), name => errors.push(name));
  const counts = {};
  for (const { row } of rows) counts[row.state] = (counts[row.state] || 0) + 1;
  const unknown = rows.filter(({ row }) => row.state === 'UNKNOWN')
    .sort((a, b) => (b.row.updated || b.row.created || 0) - (a.row.updated || a.row.created || 0)
      || a.row.task_id.localeCompare(b.row.task_id));
  const ranks = new Map(), candidates = [];
  let pinned = 0;
  for (const { row, bytes } of unknown) {
    const rank = ranks.get(row.device) || 0;
    ranks.set(row.device, rank + 1);
    if (docs([row.task_id]).length) { pinned++; continue; }
    if (eligibleUnknown(row, now, rank)) candidates.push({ task_id: row.task_id, rank,
      bytes: bytes.length, sha256: sha256(bytes), updated: row.updated ?? row.created });
  }
  return { hot_states: counts, archived_unknown: archived.filter(({ row }) => row.state === 'UNKNOWN').length,
    oldest_unknown: unknown.at(-1)?.row.updated ?? unknown.at(-1)?.row.created ?? null,
    pinned, invalid_record_count: errors.length, candidates };
}

export async function planRetention({ data, shots, docsRoot = source, now = Date.now(), verify = false }) {
  const docs = readDocs(new Set([path.resolve(docsRoot), path.dirname(shots)]));
  const roots = { data, shots };
  const dataRows = inventory(data);
  const worktrees = trackedWorktrees(shots);
  const shotRows = inventory(shots).sort((a, b) => b.mtime - a.mtime || byName(a, b))
    .map((row, index) => {
      const references = docs([row.name]);
      const linked = worktrees.some(tree => tree === row.path || tree.startsWith(row.path + path.sep))
        || fs.existsSync(path.join(row.path, '.git'));
      const hold = linked ? 'git_worktree' : references.length ? 'documented_evidence'
        : index < policy.shotsNewest || now - row.mtime < policy.shotsDays * dayMs ? 'recent_or_newest'
          : row.name === benchmark ? 'benchmark_evidence' : null;
      return { ...row, references, purpose: linked ? 'Git 工作树'
        : row.name === benchmark ? 'OpenCode 性能验收和下载资产' : '验收、夹具或历史测试证据',
        decision: hold ? 'keep' : 'archive_review', reason: hold || 'older_undocumented_qa' };
    });
  const asrRoot = path.join(data, 'asr');
  const asr = fs.lstatSync(asrRoot, { throwIfNoEntry: false })?.isDirectory()
    ? inventory(asrRoot).map(row => {
      const disabled = row.name === 'qwen' && !fs.lstatSync(path.join(asrRoot, 'qwen.json'), { throwIfNoEntry: false })
        && entries(asrRoot).some(entry => entry.isFile() && /^qwen\.disabled.*\.json$/.test(entry.name));
      const references = docs(['asr/' + row.name]);
      const archive = disabled && !references.length && now - row.mtime >= policy.disabledAsrDays * dayMs;
      return { ...row, references, purpose: '语音模型或运行环境', decision: archive ? 'archive_review' : 'keep',
        reason: archive ? 'disabled_asr_verify_runtime_first' : 'keep_configured_or_unconfirmed_asr' };
    }) : [];

  const imageRows = dataRows.find(row => row.name === 'chat-images');
  const images = path.join(data, 'chat-images');
  const coldImages = imageRows ? entries(images).filter(entry => entry.isFile()).filter(entry =>
    now - fs.lstatSync(path.join(images, entry.name), { throwIfNoEntry: false })?.mtimeMs >= policy.imageReviewDays * dayMs).length : 0;
  const archives = dataRows.filter(row => /-archive-v/.test(row.name) && row.name.startsWith('ra-mcp-'));
  return { version: 1, roots, docsRoot, observed_at: now, policy: { ...policy, unknown: unknownPolicy },
    data: dataRows.map(row => ({ ...row, purpose: purposes[row.name] || '运行时状态或备份，待核归属', decision: 'keep', reason: 'runtime_state_or_user_data' })),
    shots: shotRows, asr, downloads: await downloadCandidates(shots, docs, now, verify),
    images: { cold_file_count: coldImages, review_count_exceeded: (imageRows?.files || 0) >= policy.imageCountReview },
    archive_review: archives.map(row => ({ name: row.name, files: row.files,
      size_review: row.files >= policy.operationCountReview || row.bytes >= policy.operationBytesReview })),
    tasks: unknownCandidates(data, docs, now) };
}

function textReport(report) {
  const lines = ['# 数据留存 dry-run', '', '时间 ' + new Date(report.observed_at).toISOString(), '',
    '| 路径 | 分配字节 | 文件数 | 最新 mtime（UTC） | 用途 | 判定／理由 |', '| --- | ---: | ---: | --- | --- | --- |'];
  for (const row of [...report.data, ...report.asr, ...report.shots, ...report.downloads]) {
    const suffix = row.references?.length ? ' · ' + row.references.join(', ') : '';
    const label = row.path.replaceAll('|', '\\|').replace(/[\r\n]/g, ' ');
    lines.push('| ' + [label, row.bytes, row.files ?? 1, new Date(row.mtime).toISOString(), row.purpose ?? '可校验的下载产物',
      row.decision + ' / ' + row.reason + suffix].join(' | ') + ' |');
  }
  return lines.concat('', 'UNKNOWN ' + JSON.stringify(report.tasks), '', '未移动或删除任何源文件。', '').join('\n');
}

export async function runRetentionCli() {
  const { values } = parseArgs({ options: {
    'dry-run': { type: 'boolean' }, data: { type: 'string', default: path.join(os.homedir(), '.agent-remote') },
    shots: { type: 'string' },
    'docs-root': { type: 'string', default: source }, output: { type: 'string' }, 'verify-assets': { type: 'boolean' },
    'archive-unknown': { type: 'string' }, confirm: { type: 'string' }, 'relay-unit': { type: 'string' },
    'relay-source': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('Usage: node ' + retentionScript + ' --dry-run --shots DIR [--output NEW_PRIVATE_DIR] [--verify-assets]');
    return;
  }
  if (!values.shots?.trim()) throw Error('explicit --shots is required');
  const data = path.resolve(values.data), shots = path.resolve(values.shots), docsRoot = path.resolve(values['docs-root']);
  if (values['archive-unknown'] && !values['dry-run']) {
    const bytes = fs.readFileSync(values['archive-unknown']);
    const reviewed = JSON.parse(bytes);
    if (reviewed.version !== 1 || sha256(bytes) !== values.confirm || reviewed.roots?.data !== data
        || reviewed.roots?.shots !== shots || path.resolve(reviewed.docsRoot) !== docsRoot)
      throw Error('reviewed archive plan or digest does not match');
    const wanted = reviewed.tasks?.candidates;
    if (!Array.isArray(wanted) || !wanted.length) { console.log('no reviewed UNKNOWN candidates'); return; }
    const unit = values['relay-unit'], relay = values['relay-source'];
    if (!/^[\w.-]+\.service$/.test(unit || '') || !relay
        || ['server/core/task-store.mjs', 'server/integrations/ra-mcp/task-store.mjs'].every(file =>
          !fs.statSync(path.join(relay, file), { throwIfNoEntry: false })?.isFile() ||
          !fs.readFileSync(path.join(relay, file), 'utf8').includes('unknownArchivePath')))
      throw Error('the deployed relay must support read-only task archives');
    const state = () => execFileSync('systemctl', ['--user', 'show', unit, '-p', 'LoadState', '-p', 'ActiveState', '-p', 'WorkingDirectory'],
      { encoding: 'utf8', timeout: 5000 });
    const assertOffline = () => {
      const lines = state().split('\n');
      if (!lines.includes('LoadState=loaded') || !lines.includes('ActiveState=inactive')
          || !lines.includes('WorkingDirectory=' + fs.realpathSync(relay)))
        throw Error('archive requires the specified relay service to be inactive');
    };
    withoutLinks(data);
    const assertLegacyWriter = () => {
      if (fs.existsSync(path.join(data, 'core.sqlite'))) throw Error('the JSON task ledger is read-only');
      let gate;
      try { gate = JSON.parse(fs.readFileSync(path.join(data, 'kernel-cutover-v1.json'), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (gate?.storage_generation || gate?.storage_frozen) throw Error('the legacy task directory is retired');
    };
    assertOffline();
    assertLegacyWriter();
    withoutLinks(path.join(data, ledger));
    const now = Date.now();
    const eligible = new Map(unknownCandidates(data, readDocs(new Set([docsRoot, path.dirname(shots)])), now)
      .candidates.map(row => [row.task_id, row]));
    for (const row of wanted) {
      const fresh = eligible.get(row.task_id);
      if (fresh?.sha256 !== row.sha256) throw Error('archive candidates changed; rerun dry-run');
    }
    for (const row of wanted) {
      assertOffline();
      assertLegacyWriter();
      if (archiveUnknownFile(path.join(data, ledger), row.task_id, row.sha256, now, eligible.get(row.task_id).rank))
        console.log('ARCHIVED', row.task_id);
    }
    return;
  }
  if (!values['dry-run'] || values['archive-unknown']) throw Error('explicit --dry-run is required');
  const report = await planRetention({ data, shots, docsRoot, verify: values['verify-assets'] });
  const result = JSON.stringify(report, null, 2) + '\n';
  if (values.output) {
    const dir = path.resolve(values.output);
    const real = path.join(fs.realpathSync(path.dirname(dir)), path.basename(dir));
    if ([data, shots].some(root => real === root || real.startsWith(root + path.sep)))
      throw Error('dry-run reports must be outside data and shot directories');
    fs.mkdirSync(real, { mode: 0o700 });
    fs.writeFileSync(path.join(real, 'plan.json'), result, { mode: 0o600 });
    fs.writeFileSync(path.join(real, 'report.md'), textReport(report), { mode: 0o600 });
    console.log('plan SHA-256 ' + sha256(result));
    console.log(real);
  } else process.stdout.write(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  runRetentionCli().catch(error => { console.error(error.message); process.exitCode = 1; });
