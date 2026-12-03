import { desktopSignals } from '../../../integrations/ra-mcp/task-adapters/legacy-signals.mjs';

const CODEX_BACKEND = 'backend';

function codexRequestSignal({ id, params }) {
  if (!(Number.isSafeInteger(id) || typeof id === 'string' && id.length > 0 && id.length <= 4096) || !params?.turnId) return;
  return { id, turnId: params.turnId };
}

export function codexApprovalSignal(packet) {
  if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval'].includes(packet.method))
    return codexRequestSignal(packet);
}

export function codexQuestionSignal(packet) {
  if (packet.method === 'item/tool/requestUserInput') return codexRequestSignal(packet);
}

export function codexSignals(app, { codex }, notify) {
  const disconnected = () => notify({ app, reconcile: true });
  const notification = ({ method, params }) => {
    const threadId = params?.threadId, windowId = CODEX_BACKEND;
    if (method === 'turn/completed' || method === 'serverRequest/resolved') {
      notify({ app, threadId, windowId, terminal: true, changed: true });
    } else if (method === 'turn/started' || method === 'thread/queue/changed'
        || method === 'thread/status/changed' && params?.status?.type === 'idle' || method === 'thread/closed') {
      notify({ app, threadId, windowId, terminal: true });
    }
  };
  const request = packet => {
    if (codexApprovalSignal(packet) || codexQuestionSignal(packet))
      notify({ app, threadId: packet.params?.threadId, windowId: CODEX_BACKEND, changed: true, captureLocal: true });
  };
  codex.client.on('disconnected', disconnected);
  codex.client.on('notification', notification);
  codex.client.on('request', request);
  const stopPoll = desktopSignals(app, {}, notify, { poll: true, transportId: 'codex:cdp' });
  return () => {
    stopPoll();
    codex.client.off('disconnected', disconnected);
    codex.client.off('notification', notification);
    codex.client.off('request', request);
  };
}
