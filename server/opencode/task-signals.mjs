export function openCodeSignals(app, { openCode }, notify) {
  return openCode.subscribe((threadId, event) => {
    if (event?.type === 'session.idle' || event?.type === 'session.error'
        || event?.type === 'session.status' && event.properties.status?.type === 'idle'
        || event?.type === 'message.updated' && event.properties.info?.role === 'assistant'
          && event.properties.info.time?.completed && (!openCode.statuses.has(threadId)
            || openCode.statuses.get(threadId)?.type === 'idle')) {
      notify({ app, threadId, terminal: true, changed: true, captureLocal: true });
    } else if (['session.status', 'permission.asked', 'permission.replied', 'question.asked',
      'question.replied', 'question.rejected'].includes(event?.type)) {
      notify({ app, threadId, changed: true, captureLocal: true });
    }
  });
}
