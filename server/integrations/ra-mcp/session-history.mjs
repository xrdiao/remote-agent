import { createHash } from 'node:crypto';
import { readNativeTranscript } from '../../drivers/shared/desktop-history.mjs';

export async function readSessionHistory(row, { limit = 30, before, summaryMetadata }) {
  const binding = createHash('sha256').update(JSON.stringify([row.app, row.windowId, row.threadId, row.workspace])).digest('hex');
  let anchor;
  if (before !== undefined) {
    try {
      const cursor = JSON.parse(Buffer.from(before, 'base64url').toString());
      if (cursor.binding !== binding || typeof cursor.anchor !== 'string' || !cursor.anchor) throw Error();
      anchor = cursor.anchor;
    } catch { throw Error('invalid_history_cursor'); }
  }
  const transcript = await readNativeTranscript(row, summaryMetadata);
  if (!transcript) return { history_status: 'unavailable', messages: [], next_before: null, native_earlier: null };
  const { messages, nativeEarlier } = transcript;
  const end = anchor === undefined ? messages.length : messages.findIndex(message => message.id === anchor);
  if (end < 0) throw Error('history_cursor_expired');
  const start = Math.max(0, end - limit);
  const page = messages.slice(start, end);
  const turnStart = Math.max(0, messages.findLastIndex(message => message.role === 'user'));
  return {
    ...transcript.nativeStatus,
    ...(summaryMetadata && { sessionMetadata: transcript.sessionMetadata }),
    history_status: 'available', preview_only: false,
    messages: page, next_before: start > 0
      ? Buffer.from(JSON.stringify({ binding, anchor: page[0].id })).toString('base64url') : null,
    native_earlier: nativeEarlier,
    last: (messages.findLast(message => message.role === 'assistant')?.text || '').slice(-600),
    text: messages.slice(turnStart).filter(message => message.role !== 'status').map(message => message.text).join('\n\n').slice(-600),
  };
}
