import { reconcileDispatchClaims, signalDispatchTerminal } from './dispatch-capacity.mjs';
import { codexApprovalSignal, codexQuestionSignal, signalNativeTaskChange } from './task-events.mjs';

export function connectNativeTaskSignals(codex, openCode) {
  const reconcileCodexConnection = () => { void reconcileDispatchClaims({ app: 'codex' }); };
  codex.client.on('disconnected', reconcileCodexConnection);
  codex.client.on('notification', ({ method, params }) => {
    if (method === 'turn/completed' || method === 'serverRequest/resolved') {
      signalDispatchTerminal('codex', params?.threadId);
      signalNativeTaskChange('codex', params?.threadId);
    } else if (method === 'turn/started' || method === 'thread/queue/changed'
        || method === 'thread/status/changed' && params?.status?.type === 'idle' || method === 'thread/closed') {
      signalDispatchTerminal('codex', params?.threadId);
    }
  });
  codex.client.on('request', packet => {
    if (codexApprovalSignal(packet) || codexQuestionSignal(packet))
      signalNativeTaskChange('codex', packet.params?.threadId, undefined, { captureLocal: true });
  });
  openCode.subscribe((threadId, event) => {
    if (event?.type === 'session.idle' || event?.type === 'session.error'
        || event?.type === 'session.status' && event.properties.status?.type === 'idle'
        || event?.type === 'message.updated' && event.properties.info?.role === 'assistant'
          && event.properties.info.time?.completed && (!openCode.statuses.has(threadId)
            || openCode.statuses.get(threadId)?.type === 'idle')) {
      signalDispatchTerminal('opencode', threadId);
      signalNativeTaskChange('opencode', threadId, undefined, { captureLocal: true });
    } else if (['session.status', 'permission.asked', 'permission.replied', 'question.asked',
      'question.replied', 'question.rejected'].includes(event?.type)) {
      signalNativeTaskChange('opencode', threadId, undefined, { captureLocal: true });
    }
  });
  // The renderer observer reports transitions for loaded windows. Recheck only
  // tracked receipts so an early terminal, cold transcript or missed tick can settle.
  const timer = setInterval(() => {
    signalNativeTaskChange('cursor');
    signalNativeTaskChange('devin');
    signalNativeTaskChange('codex', undefined, undefined, { codexDesktop: true });
  }, 6000).unref();
  return () => {
    clearInterval(timer);
    codex.client.off('disconnected', reconcileCodexConnection);
  };
}
