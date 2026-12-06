export async function deliverHistoryPage(view, message, read) {
  const sel = view.selectionKey(), thread = view.threadId, { requestId } = message;
  const receipt = { sel, thread, requestId };
  try {
    if (message.sel && message.sel !== sel) throw Error('会话已切换，历史未读取');
    const page = await read(message.cursor ?? message.before);
    if (view.selectionKey() !== sel || view.threadId !== thread || page?.thread != null && page.thread !== thread)
      throw Error('会话已切换，历史未读取');
    if (!page || page.error) throw Error(page?.error || '历史读取未返回结果');
    const hasMore = page.hasMore ?? page.earlier;
    const cursor = page.cursor ?? page.before ?? null;
    const state = { ...receipt, hasMore, earlier: hasMore, cursor, before: cursor };
    if (page.items) view.emit({ t: 'historyPage', ...state, items: page.items });
    view.emit({ t: 'historyDone', ...state, ok: !page.pending, ...(page.pending && { pending: true }) });
  } catch (error) {
    view.emit({ t: 'historyDone', ...receipt, ok: false, error: error.message });
  }
}
