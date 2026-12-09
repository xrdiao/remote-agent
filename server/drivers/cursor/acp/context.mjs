import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { grokExecutable, nativeGrokId, rawId } from './client.mjs';

const exec = promisify(execFile);
const ttl = 15_000;
const validCount = value => Number.isSafeInteger(value) && value >= 0;

function modelLimit(entry, maxMode) {
  if (!entry) return null;
  if (maxMode) {
    if (validCount(entry.contextTokenLimitForMaxMode) && entry.contextTokenLimitForMaxMode > 0)
      return entry.contextTokenLimitForMaxMode;
    const windows = Array.isArray(entry.context_windows)
      ? entry.context_windows.filter(value => validCount(value) && value > 0) : [];
    return windows.length ? Math.max(...windows) : null;
  }
  const limit = entry.contextTokenLimit ?? entry.context_window;
  return validCount(limit) && limit > 0 ? limit : null;
}

function cacheLimit(cached, model, maxMode) {
  const entries = Object.entries(cached?.models ?? {}).map(([key, row]) => ({
    key, wrapped: Boolean(row?.info && typeof row.info === 'object'),
    info: row?.info && typeof row.info === 'object' ? row.info : row,
  }));
  const direct = entries.find(({ key, wrapped, info }) =>
    info?.name === model || info?.serverModelName === model || info?.id === model || info?.model === model
    || (wrapped && key === model));
  const aliases = direct ? [] : entries.filter(({ info }) =>
    Array.isArray(info?.idAliases) && info.idAliases.includes(model));
  const entry = direct?.info ?? (aliases.length === 1 ? aliases[0].info : null);
  return modelLimit(entry, maxMode);
}

async function catalogLimit(home, model, maxMode) {
  const directory = path.join(home, '.grok');
  for (const file of [path.join(directory, 'agent-host', 'models_cache.json'), path.join(directory, 'models_cache.json')]) {
    try {
      const limit = cacheLimit(JSON.parse(await readFile(file, 'utf8')), model, maxMode);
      if (limit) return limit;
    } catch {}
  }
  return null;
}

export function createGrokContextReader({ executable = grokExecutable, run = exec, home = homedir(), now = Date.now } = {}) {
  const cache = new Map();
  return (threadId, { maxMode = false, refresh = false } = {}) => {
    const sessionId = rawId(threadId) ?? (nativeGrokId(threadId) ? threadId : null);
    if (!sessionId) return Promise.resolve(null);
    const key = JSON.stringify([sessionId, maxMode]);
    const prior = cache.get(key);
    if (prior?.until > now() && (!refresh || prior.refreshing)) return prior.request;

    const request = (async () => {
      try {
        const { file } = await executable();
        const { stdout } = await run(file, ['usage', sessionId], {
          cwd: home, timeout: 5_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
        });
        const data = JSON.parse(stdout);
        if (data?.sessionId !== sessionId || !Array.isArray(data.turns)) return null;
        const turn = data.turns.reduce((latest, row) =>
          validCount(row?.turnNumber) && (!latest || row.turnNumber > latest.turnNumber) ? row : latest, null);
        // usage.json and modelUsage aggregate calls. The local turnModel stores the
        // selected alias (often 'default'), and transcript labels do not pair an
        // exact call's token count with a resolved model. Leave those turns unknown.
        if (turn?.modelCalls !== 1 || !validCount(turn.inputTokens) || !validCount(turn.outputTokens)
          || typeof turn.primaryModelId !== 'string') return null;
        const model = turn.primaryModelId;
        const limit = await catalogLimit(home, model, turn.maxMode === true || maxMode);
        if (!limit) return null;
        // Grok's cached-read count is part of inputTokens, and reasoning is part of outputTokens.
        const used = turn.inputTokens + turn.outputTokens;
        return { source: 'grok-cli/usage', basis: 'used', model, used, limit,
          pct: Math.round(used / limit * 1000) / 10, updated: Date.parse(turn.endedAt) || null };
      } catch { return null; }
    })();
    if (cache.size >= 64) cache.delete(cache.keys().next().value);
    const entry = { request, until: now() + ttl, refreshing: refresh };
    cache.set(key, entry);
    void request.then(() => { entry.refreshing = false; });
    return request;
  };
}

export const readGrokContext = createGrokContextReader();
