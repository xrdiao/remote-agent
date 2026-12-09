import { awaitScopedRead, readScope } from '../../read-scope.mjs';
import { getAgent } from '../../agents/registry.mjs';

const NATIVE_LIMIT = 120;

function projectHistory(chat, threadId, summaryMetadata = false) {
  if (chat?.thread !== threadId || !Array.isArray(chat.items)) return null;
  const roles = { human: 'user', assistant: 'assistant', notice: 'status' };
  const messages = [];
  const ids = new Set();
  for (const item of chat.items) {
    if (!Object.hasOwn(roles, item.k) || typeof item.i !== 'string' || !item.i || ids.has(item.i)) continue;
    ids.add(item.i);
    const text = String(item.t ?? '');
    messages.push({ id: item.i, role: roles[item.k], text: text.slice(0, 8000),
      ...(Number.isFinite(item.sentAt) ? { sent_at: item.sentAt } : {}),
      ...(text.length > 8000 ? { text_truncated: true } : {}) });
  }
  return { messages, nativeEarlier: Boolean(chat.earlier || chat._historyEarlier),
    ...(summaryMetadata && { sessionMetadata: { model: typeof chat.model === 'string' ? chat.model : undefined,
      changedFiles: Number.isSafeInteger(chat.changes?.count) ? chat.changes.count : chat.changed > 0 ? chat.changed : undefined } }) };
}

export async function readNativeTranscript(row, summaryMetadata) {
  const overview = getAgent(row.app)?.overview;
  if (!overview?.readTranscript || row.host) return;
  try {
    return await readScope.run(AbortSignal.timeout(20000), async () => {
      const chat = await awaitScopedRead(overview.readTranscript(row, NATIVE_LIMIT));
      return projectHistory(chat, row.threadId, summaryMetadata);
    });
  } catch (error) {
    if (error.code === 'native_project_context_mismatch') throw error;
  }
}
