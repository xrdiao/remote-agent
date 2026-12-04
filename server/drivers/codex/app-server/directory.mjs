import { timing } from '../../../task-timing.mjs';
import path from 'node:path';
import { localFilePath } from '../../../../lib/platform.mjs';

export async function codexPages(client, method, params, signal) {
  const generation = client.generation, rows = [], seen = new Set();
  let cursor;
  do {
    signal?.throwIfAborted();
    const page = await client.request(method, { ...params, ...(cursor ? { cursor } : {}) },
      signal ? { timeout: timing('codex_native_directory_rpc') } : undefined);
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
  return { id: thread.id, cwd, title: thread.name || thread.preview || '新会话', name: thread.name,
    createdAt: thread.createdAt || 0, updatedAt: thread.updatedAt || 0, archived,
    source: thread.source, threadSource: thread.threadSource, originator: thread.originator,
    projectId: thread.projectId, status: thread.status };
}

export async function listCodexDirectory(client, { cwd, archived = false, signal } = {}) {
  await client.connect();
  const rows = await codexPages(client, 'thread/list', { archived, limit: 100, sortKey: 'updated_at',
    modelProviders: [], useStateDbOnly: false,
    ...(cwd ? { cwd } : {}) }, signal);
  const directory = new Map();
  for (const thread of rows) {
    const row = codexDirectoryRow(thread, archived);
    if (row && !directory.has(row.id)) directory.set(row.id, row);
  }
  return [...directory.values()];
}

// Full thread/read can recover the exact history when paginated history
// fails. Never return a partial page sequence.
export async function readCodexHistory(client, id, signal) {
  const generation = client.generation, options = signal ? { timeout: timing('codex_native_directory_rpc') } : undefined;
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
    signal?.throwIfAborted();
    if (!client.ready || client.generation !== generation) throw error;
    if (error.message.includes(`thread ${id} is not materialized yet`)
        && error.message.includes('includeTurns is unavailable before first user message')) return { ...metadata, turns: [] };
    try {
      const thread = await read(true);
      if (!Array.isArray(thread.turns) || thread.turns.some(turn => !turn?.id || !Array.isArray(turn.items))
          || new Set(thread.turns.map(turn => turn.id)).size !== thread.turns.length)
        throw new Error('Codex 原生历史无效');
      return thread;
    } catch (failure) {
      if (failure.message.includes(`thread ${id} is not materialized yet`)
          && failure.message.includes('includeTurns is unavailable before first user message')) return { ...metadata, turns: [] };
      throw failure;
    }
  }
}
