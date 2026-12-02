import path from 'node:path';
import { localFilePath } from '../../lib/platform.mjs';

const interactiveSources = ['cli', 'vscode', 'appServer', 'exec', 'unknown'];

export async function codexPages(client, method, params, signal) {
  const generation = client.generation, rows = [], seen = new Set();
  let cursor;
  do {
    signal?.throwIfAborted();
    const page = await client.request(method, { ...params, ...(cursor ? { cursor } : {}) },
      signal ? { timeout: 3000 } : undefined);
    signal?.throwIfAborted();
    if (!client.ready || client.generation !== generation || !Array.isArray(page?.data))
      throw new Error('Codex 原生分页连接已变化或返回无效');
    rows.push(...page.data);
    cursor = page.nextCursor;
    if (cursor != null && (typeof cursor !== 'string' || !cursor || seen.has(cursor)))
      throw new Error('Codex 原生分页游标无效');
    seen.add(cursor);
  } while (cursor);
  return rows;
}

export function codexDirectoryRow(thread, archived) {
  const cwd = localFilePath(thread?.cwd || '');
  if (typeof thread?.id !== 'string' || !thread.id || !path.isAbsolute(cwd)
      || thread.ephemeral || thread.parentThreadId || thread.attachedToThreadId
      || thread.source?.subAgent) return null;
  return { id: thread.id, cwd, title: thread.name || thread.preview || '新会话',
    createdAt: thread.createdAt || 0, updatedAt: thread.updatedAt || 0, archived,
    source: thread.source, threadSource: thread.threadSource, originator: thread.originator,
    projectId: thread.projectId, status: thread.status };
}

export async function listCodexDirectory(client, { cwd, archived = false, signal } = {}) {
  await client.connect();
  const rows = await codexPages(client, 'thread/list', { archived, limit: 100, sortKey: 'updated_at',
    modelProviders: [], sourceKinds: interactiveSources, useStateDbOnly: true,
    ...(cwd ? { cwd } : {}) }, signal);
  return rows.map(thread => codexDirectoryRow(thread, archived)).filter(Boolean);
}

// Old servers may expose only full thread/read. This fallback is for an
// unsupported method, never a missing thread or a partial page.
export async function readCodexHistory(client, id, signal) {
  const generation = client.generation, options = signal ? { timeout: 3000 } : undefined;
  const read = async includeTurns => {
    signal?.throwIfAborted();
    const { thread } = await client.request('thread/read', { threadId: id, includeTurns }, options);
    signal?.throwIfAborted();
    if (!client.ready || client.generation !== generation || thread?.id !== id)
      throw new Error('Codex 原生历史绑定已变化');
    return thread;
  };
  const metadata = await read(false);
  try {
    const turns = await codexPages(client, 'thread/turns/list', {
      threadId: id, limit: 100, sortDirection: 'asc', itemsView: 'full',
    }, signal);
    if (turns.some(turn => !turn?.id || !Array.isArray(turn.items)) || new Set(turns.map(turn => turn.id)).size !== turns.length)
      throw new Error('Codex 原生历史包含无效或重复轮次');
    return { ...metadata, turns };
  } catch (error) {
    if (error.code !== -32601 && !(error.message.includes(`thread ${id} is not materialized yet`)
        && error.message.includes('includeTurns is unavailable before first user message'))) throw error;
    if (error.code !== -32601) return { ...metadata, turns: [] };
    try {
      const thread = await read(true);
      if (!Array.isArray(thread.turns)) throw new Error('Codex 原生历史无效');
      return thread;
    } catch (failure) {
      if (failure.message.includes(`thread ${id} is not materialized yet`)
          && failure.message.includes('includeTurns is unavailable before first user message')) return { ...metadata, turns: [] };
      throw failure;
    }
  }
}
