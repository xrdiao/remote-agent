import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { grokExecutable, nativeGrokId } from './client.mjs';

const exec = promisify(execFile);
const ttl = 15_000;
const validCount = value => Number.isSafeInteger(value) && value >= 0;

async function catalogLimit(home, model, maxMode) {
  const cached = JSON.parse(await readFile(path.join(home, '.grok', 'agent-host', 'models_cache.json'), 'utf8'));
  const models = Object.values(cached.models ?? {});
  const direct = models.find(row => row?.name === model || row?.serverModelName === model);
  const aliases = direct ? [] : models.filter(row => Array.isArray(row?.idAliases) && row.idAliases.includes(model));
  const entry = direct ?? (aliases.length === 1 ? aliases[0] : null);
  const limit = entry?.[maxMode ? 'contextTokenLimitForMaxMode' : 'contextTokenLimit'];
  return validCount(limit) && limit > 0 ? limit : null;
}

export function createGrokContextReader({ executable = grokExecutable, run = exec, home = homedir(), now = Date.now } = {}) {
  const cache = new Map();
  return (sessionId, { maxMode = false } = {}) => {
    if (!nativeGrokId(sessionId)) return Promise.resolve(null);
    const key = JSON.stringify([sessionId, maxMode]);
    const prior = cache.get(key);
    if (prior?.until > now()) return prior.request;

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
        // A turn with several model calls aggregates their token counts. It does
        // not establish how full any one context window was.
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
    cache.set(key, { request, until: now() + ttl });
    return request;
  };
}

export const readGrokContext = createGrokContextReader();
