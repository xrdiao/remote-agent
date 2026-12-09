import { listWindows } from './windows.mjs';
import { agentDefinitions, connectionAgentIds, isHeadlessAgent } from './agents/definitions.mjs';

const AGENTS = connectionAgentIds.filter(app => agentDefinitions[app]?.ui?.nativeLauncher);
// An app already being launched never spawns a second process, across sessions too.
// Later callers join the in-flight launch and get its result instead of silence.
const inFlight = new Map();

// Apps whose process this relay just started: the next attach within 3 minutes
// should load the app's most recent session instead of the remembered thread.
const launched = new Map();
export function hasLaunched(app) {
  const at = launched.get(app);
  return !!at && Date.now() - at < 180000;
}
export function takeLaunched(app) {
  const at = launched.get(app);
  launched.delete(app);
  return !!at && Date.now() - at < 180000;
}

// Starts the platform launcher for the requested agents, emits launchResult,
// then re-probes so the connection overlay updates. Never awaits the caller's
// command queue — callers run this detached.
export function launchAgents(s, apps, probe) {
  const requested = (Array.isArray(apps) ? apps : []).map(a => String(a).toLowerCase()).filter(a => AGENTS.includes(a));
  const targets = Array.isArray(apps) && apps.length ? [...new Set(requested)] : AGENTS;
  const fresh = targets.filter(a => !inFlight.has(a));
  if (fresh.length) {
    const p = runLaunchers(fresh).catch(() => fresh.map(app => ({ app, status: 'failed' })));
    for (const a of fresh) inFlight.set(a, p);
    p.finally(() => { for (const a of fresh) inFlight.delete(a); });
  }
  Promise.all(targets.map(a => inFlight.get(a) || Promise.resolve([])))
    .then(batches => targets.map(a => batches.flat().find(r => r.app === a) || { app: a, status: 'failed' }))
    .then(async results => {
      s.emit({ t: 'launchResult', results });
      probe?.();
      // The native service may take a moment to become discoverable.
      const starting = results.filter(r => r.status === 'started').map(r => r.app);
      for (const a of starting) launched.set(a, Date.now());
      for (let i = 0; starting.length && i < 10; i++) {
        await new Promise(r => setTimeout(r, 2000));
        const found = new Set((await listWindows().catch(() => [])).map(w => w.app));
        probe?.();
        if (starting.every(a => found.has(a))) break;
      }
    })
    .catch(() => {});
}

// A headless agent starts per turn through its own runtime; there is nothing to launch.
async function headlessAgents() {
  const { getUiAdapter } = await import('./agents/registry.mjs');
  return Promise.all(connectionAgentIds.filter(app => isHeadlessAgent(app) && !agentDefinitions[app]?.ui?.nativeLauncher).map(async app => {
    const report = [];
    const found = await getUiAdapter(app).discover(report).catch(() => []);
    return { app, status: found.length ? 'running' : 'missing', installed: found.length > 0, running: found.length > 0,
      launchSupported: false, ...(found.length ? {} : { reason: report[0]?.error || '未找到命令行' }) };
  }));
}

let detecting = null;
// Installation checks reuse the launcher resolvers, without starting applications.
export function detectAgents() {
  if (!detecting) detecting = runLaunchers(AGENTS, true).then(async results => {
    return results.map(r => {
      return { ...r,
      installed: r.status === 'missing' ? false : ['installed', 'running', 'reused'].includes(r.status) ? true : null,
      running: ['running', 'reused'].includes(r.status),
      launchSupported: r.launchSupported ?? true,
    }; }).concat(await headlessAgents());
  }).finally(() => { detecting = null; });
  return detecting;
}

async function runLaunchers(apps, probe = false) {
  const { getUiAdapter } = await import('./agents/registry.mjs');
  return Promise.all(apps.map(app => getUiAdapter(app).adapter.launch(probe)));
}
