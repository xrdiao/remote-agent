  const devinHistoryPage = (messages, limit, end = messages.length) => {
    if (!Number.isFinite(end)) throw new Error('历史起点已变化，请重新读取会话');
    const before = Math.max(0, end - limit);
    return { before, earlier: before > 0, items: devinMessageItems(messages.slice(before, end), 'acp', before) };
  };
