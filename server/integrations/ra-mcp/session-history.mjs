import { createHash } from 'node:crypto';
import { awaitCdpRead, cdpRead } from '../../cdp.mjs';
import { getAgent } from '../../agents/registry.mjs';
import { nativeTargets, nativeWindowAt } from '../../native-windows.mjs';
import { helpersCall } from '../../page/build.mjs';
import { assertNativeProject, readNativeContext } from '../../drivers/shared/window-session.mjs';

const NATIVE_LIMIT = 120;

// Output only the MCP transcript fields, before copying native desktop data over CDP.
function projectHistory(chat, threadId, readStatus = false, summaryMetadata = false) {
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
  const state = readStatus && chat._nativeState?.thread === threadId ? chat._nativeState : null;
  const known = !!state?.waiting || !!state?.run?.id && state.run.status !== 'unknown';
  return { messages, nativeEarlier: Boolean(chat.earlier || chat._historyEarlier),
    ...(summaryMetadata && { sessionMetadata: { model: typeof chat.model === 'string' ? chat.model : undefined,
      changedFiles: Number.isSafeInteger(chat.changes?.count) ? chat.changes.count : chat.changed > 0 ? chat.changed : undefined } }),
    ...(known ? { nativeStatus: { busy: !!state.busy, waiting: state.waiting || '', status_known: true } } : {}) };
}

function desktopSource(row) {
  const targets = nativeTargets().filter(target => target.app === row.app && (target.pageId || target.id) === row.windowId);
  return targets.length === 1 && nativeWindowAt(targets[0].ws);
}

async function readDesktop(row, summaryMetadata) {
  const source = desktopSource(row);
  if (!source) return null;
  const { app, threadId, workspace } = row;
  const cdp = source.cdp;
  await source.connect();
  const context = await readNativeContext(cdp, app, threadId);
  assertNativeProject(context, workspace, threadId);
  const id = JSON.stringify(threadId);
  const transcript = getAgent(app)?.overview?.transcriptExpression;
  const read = transcript ? transcript(threadId, context, NATIVE_LIMIT)
    : helpersCall(`nativeSessionInfo(${JSON.stringify(app)}, ${id}, 'history')`);
  const result = await cdp.evaluate(`(async () => (${projectHistory.toString()})(await ${read}, ${id}, ${!!transcript}, ${!!summaryMetadata}))()`);
  assertNativeProject(await readNativeContext(cdp, app, threadId), workspace, threadId);
  return result;
}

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
  let transcript;
  try {
    transcript = await cdpRead.run(AbortSignal.timeout(20000), async () => {
      const overview = getAgent(row.app)?.overview;
      if (!overview?.readTranscript || row.host) return awaitCdpRead(readDesktop(row, summaryMetadata));
      const source = desktopSource(row);
      const verifyWindow = async () => {
        if (source) assertNativeProject(await readNativeContext(source.cdp, row.app, row.threadId), row.workspace, row.threadId);
      };
      await source?.connect?.();
      await verifyWindow();
      const chat = await awaitCdpRead(overview.readTranscript(row, NATIVE_LIMIT));
      await verifyWindow();
      return projectHistory(chat, row.threadId, false, summaryMetadata);
    });
  } catch (error) {
    if (error.code === 'native_project_context_mismatch') throw error;
  }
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
