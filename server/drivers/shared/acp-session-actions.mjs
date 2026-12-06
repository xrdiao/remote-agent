import { acpError } from './acp-stdio-client.mjs';
import { publishSessionChange } from '../../../lib/session-library.mjs';
import { assertNativeSessionUnclaimedByTask } from '../../session/task-ownership.mjs';

export async function manageAcpSession(driver, binding, action, name, assertCurrent = () => {}) {
  if (action === 'actions') return driver.session.manageSession(binding, { action });
  const title = action === 'rename' ? String(name ?? '').trim().slice(0, 80) : undefined;
  if (action === 'rename' && !title) throw new Error('会话名称不能为空');
  const authorize = () => {
    assertCurrent();
    assertNativeSessionUnclaimedByTask(binding);
  };
  authorize();
  const result = await driver.session.manageSession(binding, { action, title, authorize });
  if (['rename', 'archive'].includes(action)) {
    if (!result?.confirmed) throw acpError('outcome_unknown', 'native_session_receipt_unconfirmed');
    publishSessionChange(binding.app, binding.threadId, { action, ...(title && { title: result.title }) }, binding.windowId);
  }
  return { ...result, ok: true };
}

export async function previewAcpSession(driver, binding, { win, windowId, threadId }) {
  const history = await driver.session.readHistory(binding).catch(() => null);
  const rows = history?.rows || [];
  const text = row => row?.blocks.filter(block => block.type === 'text').map(block => block.text).join('') || '';
  return { win, windowId, threadId, available: !!history,
    last: text(rows.findLast(row => row.role === 'assistant')).slice(-600),
    text: rows.slice(Math.max(0, rows.findLastIndex(row => row.role === 'user'))).map(text).filter(Boolean).join('\n\n').slice(-600) };
}
