import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { agentReadiness } from './capability-query.mjs';
import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { computerId, computerName, readConfig } from '../../../lib/auth.mjs';
import { taskAgentIds, taskSessionKey } from '../../agents/definitions.mjs';
import { getFusionProvider } from '../../agents/registry.mjs';
import { dispatchCapacity } from '../../agent/dispatch-capacity.mjs';
import { overviewSnapshot } from '../../overview.mjs';
import { discoverNativeApps } from './native-apps.mjs';
import { workspaceAllowsSession, workspaceRoot } from './workspace.mjs';

const CACHE_MS = 6000;
const execute = promisify(execFile);
const short = (value, max = 160) => typeof value === 'string' ? value.trim().slice(0, max).toWellFormed() : '';

function cached(read, limit = 1) {
  const entries = new Map();
  return key => {
    const hit = entries.get(key);
    if (hit && hit.until > Date.now()) return hit.promise;
    const entry = { until: Infinity, promise: Promise.resolve().then(() => read(key)).finally(() => {
      entry.until = Date.now() + CACHE_MS;
    }) };
    entries.delete(key);
    if (entries.size >= limit) entries.delete(entries.keys().next().value);
    entries.set(key, entry);
    return entry.promise;
  };
}

function cpuTicks(cpus) {
  return cpus.reduce(([idle, total], { times }) => [idle + times.idle, total + Object.values(times).reduce((a, b) => a + b, 0)], [0, 0]);
}

async function readGpu(exec) {
  try {
    const { stdout } = await exec('nvidia-smi', ['--query-gpu=name,memory.total,memory.used,utilization.gpu', '--format=csv,noheader,nounits'],
      { timeout: 1100, maxBuffer: 32768, windowsHide: true, encoding: 'utf8' });
    const number = text => /^\d+$/.test(text || '') ? Number(text) : null;
    return stdout.trim().split(/\r?\n/).slice(0, 16).flatMap(line => {
      const columns = line.split(',').map(value => value.trim());
      if (columns.length < 4) return [];
      const [memory_total_mib, memory_used_mib, utilization_pct] = columns.splice(-3).map(number);
      const name = short(columns.join(', '));
      return name ? [{ name, memory_total_mib, memory_used_mib, utilization_pct }] : [];
    });
  } catch { return []; }
}

async function memoryAvailable(system) {
  if (system.platform() === 'linux') {
    const info = await fs.readFile('/proc/meminfo', 'utf8').catch(() => '');
    const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(info);
    if (match) return Number(match[1]) * 1024;
  }
  return system.freemem();
}

export async function readHardware({ system = os, exec = execute, statfs = fs.statfs, root = workspaceRoot } = {}) {
  const cpus = system.cpus(), [idle, total] = cpuTicks(cpus);
  const [gpu, disk, sample, available_bytes] = await Promise.all([
    readGpu(exec),
    Promise.resolve().then(() => statfs(root())).then(info => ({ total_bytes: info.blocks * info.bsize,
      available_bytes: info.bavail * info.bsize }), () => null),
    delay(100).then(() => cpuTicks(system.cpus())),
    memoryAvailable(system),
  ]);
  const load = sample[1] > total ? Math.round(100 * (1 - (sample[0] - idle) / (sample[1] - total))) : null;
  return { cpu: { logical_cores: cpus.length, available_cores: system.availableParallelism(),
    utilization_pct: load == null ? null : Math.max(0, Math.min(100, load)), load_average: system.platform() === 'win32' ? null : system.loadavg() },
    memory: { total_bytes: system.totalmem(), available_bytes }, disk, gpu };
}

async function skillRecord(file, fallback) {
  let handle;
  try {
    const info = await fs.lstat(file);
    if (!info.isFile()) return null;
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    const actual = await handle.stat();
    if (!actual.isFile() || actual.ino !== info.ino || actual.dev !== info.dev) return null;
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer);
    const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(buffer.toString('utf8', 0, bytesRead))?.[1] || '';
    const field = name => new RegExp(`^${name}:[ \\t]*(.+)$`, 'm').exec(front)?.[1]?.trim().replace(/^["']|["']$/g, '');
    return { name: short(field('name') || fallback), path: path.dirname(file), description: short(field('description'), 240) };
  } catch { return null; }
  finally { await handle?.close(); }
}

export async function listLocalSkills(config = readConfig()) {
  const roots = Array.isArray(config.skillDirectories) ? config.skillDirectories : [];
  const result = new Map();
  for (const root of [...new Set(roots)].slice(0, 8)) {
    if (typeof root !== 'string' || !path.isAbsolute(root) || !workspaceAllowsSession({ workspace: root })) continue;
    const directory = await fs.realpath(root).catch(() => null);
    if (!directory) continue;
    const direct = await skillRecord(path.join(directory, 'SKILL.md'), path.basename(directory));
    if (direct) { result.set(direct.path, direct); continue; }
    const handle = await fs.opendir(directory).catch(() => null);
    if (!handle) continue;
    let checked = 0;
    for await (const item of handle) {
      if (++checked > 64 || result.size >= 32) break;
      if (!item.isDirectory()) continue;
      const entry = await skillRecord(path.join(directory, item.name, 'SKILL.md'), item.name);
      if (entry) result.set(entry.path, entry);
    }
    if (result.size >= 32) break;
  }
  return [...result.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function within(probe, signal) {
  let abort;
  try {
    return await Promise.race([Promise.resolve().then(probe).catch(() => null), new Promise(resolve => {
      abort = () => resolve(null);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}

async function applicationSnapshot(id) {
  const timeoutMs = 2000;
  const [catalog, overview] = await Promise.all([
    discoverNativeApps({ id }, workspaceAllowsSession, undefined, undefined,
      { view: 'summary', includeSessions: true, timeoutMs, rememberStatus: false }),
    within(() => overviewSnapshot(id, undefined, null, { headless: true, rememberStatus: false }), AbortSignal.timeout(timeoutMs)),
  ]);
  const visible = new Map();
  const accept = row => {
    if (row.host || row.dormant || !row.threadId || !workspaceAllowsSession(row)) return;
    const key = `${row.app}:${taskSessionKey(row.app, row)}`;
    if (!visible.has(key)) visible.set(key, row);
  };
  for (const row of overview?.sessions || []) accept(row);
  for (const app of Object.values(catalog.apps)) for (const row of app.sessions || [])
    accept({ ...row, threadId: row.thread_id, windowId: row.window_id });
  const rows = [...visible.values()];
  const agents = taskAgentIds.map(app => {
    const capacity = dispatchCapacity(app, { details: true });
    const entry = catalog.apps[app];
    const readiness = entry ? agentReadiness(entry) : { app, ready: null, can_create_task: null };
    const dispatchable = readiness.can_create_task === false || readiness.ready === false ? false
      : readiness.can_create_task === true && readiness.ready === true && Number.isInteger(capacity.available)
        ? capacity.available > 0 : null;
    return { ...readiness, dispatchable, limit: capacity.limit,
      in_use: capacity.inUse, available: capacity.available, active_tasks: new Set(capacity.holders.flat()
        .filter(row => row.taskId || row.attemptId).map(row => row.taskId || row.attemptId)).size, complete: capacity.complete };
  });
  return { observed_at: Date.now(), agents, sessions: { active: rows.filter(row => row.busy || row.waiting).length,
    waiting: rows.filter(row => row.waiting).length, source: 'native_overview', partial: catalog.partial || !overview } };
}

export function createHostResourceReader({ hardware = readHardware, applications = applicationSnapshot,
  skills = listLocalSkills, provider = getFusionProvider, identity = () => ({ computer_id: computerId(), name: computerName() }) } = {}) {
  const readHardwareCached = cached(hardware), readApps = cached(applications, 16);
  const readSkills = cached(async () => await within(skills, AbortSignal.timeout(1600)) || []);
  const readModels = cached(async () => {
    const deadline = AbortSignal.timeout(2000);
    return Promise.all(taskAgentIds.map(async app => {
      const rows = await within(() => provider(app)?.resourceModels?.(workspaceAllowsSession), deadline);
      const models = new Map();
      for (const row of rows || []) {
        const id = short(row?.id || row?.value);
        if (id && !models.has(id)) models.set(id, { id, name: short(row.label || row.name) || id });
      }
      return { app, source: models.size ? 'native' : 'unobserved', count: models.size, items: [...models.values()].slice(0, 12) };
    }));
  });
  return async (device, { detail = false } = {}) => {
    const summary = !detail;
    const [hardware, software, models, skills] = await Promise.all([
      readHardwareCached(), readApps(device.id), summary ? null : readModels(), summary ? null : readSkills(),
    ]);
    return { ...identity(), hardware, ...software,
      ...(!summary && { models, skills }) };
  };
}

export const getHostResources = createHostResourceReader();
