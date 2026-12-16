import path from 'node:path';
import fs from 'node:fs/promises';
import { dispatchAvailability, modelAvailability } from '../../agents/executor-availability.mjs';
import { agentReadiness } from './capability-query.mjs';
import { constants } from 'node:fs';
import { computerId, computerName, readConfig } from '../../../lib/auth.mjs';
import { taskAgentIds, taskSessionKey } from '../../agents/definitions.mjs';
import { getFusionProvider } from '../../agents/registry.mjs';
import { dispatchCapacity } from '../../core/driver.mjs';
import { overviewSnapshot } from '../../overview.mjs';
import { assertFusionReady, fusionState } from '../../fusion/state.mjs';
import { discoverNativeApps } from '../../core/mcp.mjs';
import { workspaceAllowsSession } from './workspace.mjs';

import { readHardware } from './host-hardware.mjs';
export { readHardware } from './host-hardware.mjs';

const CACHE_MS = 6000;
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
  const occupancy = { ordinary: { occupied: 0, complete: true },
    fusion_main: { occupied: 0, complete: true }, fusion_workers: { occupied: 0, complete: true },
    historical: { stale_held: 0, expired_unconfirmed: 0 } };
  try { assertFusionReady(); }
  catch { occupancy.fusion_main.complete = false; }
  if ([...fusionState.failures.values()].some(row => row.stage === 'load')) occupancy.fusion_main.complete = false;
  const agents = taskAgentIds.map(app => {
    const capacity = dispatchCapacity(app, { details: true });
    const main = dispatchCapacity(app, { details: true, pool: 'main' });
    const workers = dispatchCapacity(app, { details: true, pool: 'fusion' });
    for (const [summary, result] of [[occupancy.ordinary, capacity], [occupancy.fusion_main, main], [occupancy.fusion_workers, workers]]) {
      summary.occupied += result.inUse;
      summary.complete &&= result.complete;
    }
    occupancy.historical.stale_held += capacity.holders.filter(group => group.some(row => row.source === 'mcp' && row.stale)).length;
    occupancy.historical.expired_unconfirmed += capacity.isolated.filter(row => row.source === 'mcp' && row.expired).length;
    const entry = catalog.apps[app];
    const readiness = entry ? agentReadiness(entry) : { app, ready: null, can_create_task: null };
    const dispatchable = dispatchAvailability(readiness, capacity);
    return { ...readiness, dispatchable, limit: capacity.limit,
      in_use: capacity.inUse, available: capacity.available, active_tasks: new Set(capacity.holders.flat()
        .filter(row => row.taskId || row.attemptId).map(row => row.taskId || row.attemptId)).size, complete: capacity.complete };
  });
  return { observed_at: Date.now(), agents, occupancy, sessions: { active: rows.filter(row => row.busy || row.waiting).length,
    waiting: rows.filter(row => row.waiting).length, source: 'native_overview', partial: catalog.partial || !overview } };
}

export async function nativeModelCatalog(app, provider = getFusionProvider, signal) {
  const driver = provider(app);
  const rows = await within(() => !signal && driver?.explicitResourceModels
    ? driver.explicitResourceModels() : driver?.resourceModels?.(workspaceAllowsSession),
    signal ?? AbortSignal.timeout(driver?.explicitResourceModels ? 10500 : 2000));
  const models = new Map();
  for (const row of rows || []) {
    const id = short(row?.id || row?.value);
    if (id && !models.has(id)) models.set(id, { id, name: short(row.label || row.name) || id,
      ...(Array.isArray(row.efforts) && row.efforts.length && { efforts: row.efforts.slice(0,12) }) });
  }
  return { app, source: models.size ? 'native' : 'unobserved', count: models.size, items: [...models.values()] };
}

export function createHostResourceReader({ hardware = readHardware, applications = applicationSnapshot,
  skills = listLocalSkills, provider = getFusionProvider, identity = () => ({ computer_id: computerId(), name: computerName() }) } = {}) {
  const readHardwareCached = cached(async () => ({ hardware:await hardware(), observed_at:Date.now() }));
  const readApps = cached(applications, 16);
  const readSkills = cached(async () => await within(skills, AbortSignal.timeout(1600)) || []);
  const readModels = cached(async () => {
    const deadline = AbortSignal.timeout(2000);
    return Promise.all(taskAgentIds.map(app => nativeModelCatalog(app, provider, deadline)));
  });
  return async (device, { detail = false, view } = {}, { dispatchSlots } = {}) => {
    if (view === 'resources') return { ...identity(), ...await readHardwareCached() };
    const summary = !detail || Boolean(view);
    const [hardware, software, models, skills, slots] = await Promise.all([
      view === 'occupancy' ? null : readHardwareCached().then(sample => sample.hardware), readApps(device.id), summary ? null : readModels(), summary ? null : readSkills(), dispatchSlots?.(),
    ]);
    const byApp = new Map(slots?.map(row => [row.app, row]));
    const agents = software.agents.map(agent => {
      const counts = byApp.get(agent.app);
      if (!counts) return agent;
      const dispatchable = dispatchAvailability(agent, counts);
      return { ...agent, ...counts, available: counts.remaining_slots, dispatchable };
    });
    const { occupancy: snapshot, ...observed } = software;
    const occupancy = snapshot && { ...snapshot };
    if (occupancy && slots?.length) {
      const aggregate = selector => {
        const rows = slots.map(selector);
        return { occupied: rows.reduce((sum, row) => sum + (row?.in_use ?? 0), 0),
          complete: rows.length === taskAgentIds.length && rows.every(row => row?.complete === true) };
      };
      occupancy.ordinary = aggregate(row => row);
      const occupied = slots.filter(row => row.in_use && row.seat_sources)
        .map(({app,in_use,seat_sources}) => ({app, occupied:in_use, seat_sources}));
      if (occupied.length) occupancy.ordinary.by_app = occupied;
      occupancy.fusion_workers = aggregate(row => row.fusion_workers);
    }
    const dispatch_activity = occupancy && { scope: 'local_host', observed_at: software.observed_at, ...occupancy,
      historical: { ...occupancy.historical, source: 'cached_task_ledger', verification_required: true },
      partial: [occupancy.ordinary, occupancy.fusion_main, occupancy.fusion_workers].some(row => !row.complete) };
    return { ...identity(), hardware, ...observed, agents, ...(dispatch_activity && { dispatch_activity }),
      ...(!summary && { models:models.map(row => modelAvailability(row, byApp.get(row.app)?.recent_inference)), skills }) };
  };
}

export const getHostResources = createHostResourceReader();
