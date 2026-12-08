import { AGENT_REGISTRY } from './agents/registry.mjs';
import crypto from 'node:crypto';
import { computerId } from '../lib/auth.mjs';
import { favoriteSession } from '../lib/session-library.mjs';
import { withTemporarySession } from './session.mjs';
import { overviewSession } from './overview.mjs';
import { NativeCdp, nativeWindowAt } from './native-windows.mjs';
import { catalogSessions, storedProjectSession } from './project-windows.mjs';
import { manageFusionWorkbench } from './fusion/owner.mjs';

export async function inspectCodexOverviewSession(deviceId, request) {
  if (request.computer !== computerId() || !AGENT_REGISTRY[request.win]?.definition.ui?.window?.legacyReview)
    throw new Error('Codex 会话核对目标不一致');
  const { session, target } = overviewSession(deviceId, request);
  return AGENT_REGISTRY[session.app].overview.inspect(session, target);
}

export async function manageOverviewSession(deviceId, body) {
  if (body.computer !== computerId()) throw new Error('所选电脑已变化，请刷新概览后重试');
  if (body.win === 'fusion') return manageFusionWorkbench(body);
  await AGENT_REGISTRY[body.win]?.overview?.beforeManage?.(body.threadId);
  const { session, target } = overviewSession(deviceId, body);
  const { app, threadId, windowId } = session, action = body.action;
  const policy = AGENT_REGISTRY[app]?.overview;
  const id = policy?.threadRef?.(session) ?? threadId;
  if (action === 'favorite') {
    if (body.favorite === true && !session.dormant) {
      const row = { ...storedProjectSession(app, threadId), id, title: session.title,
        ...(session.workspace ? { workspace: session.workspace, host: session.host } : {}) };
      delete row.dormant;
      catalogSessions(app, [row], windowId);
    }
    favoriteSession(app, threadId, body.favorite === true, windowId);
    return { ok: true };
  }
  if (action === 'copyLink') {
    const text = policy?.copyLink?.(session);
    if (!text) throw new Error('此会话没有本地 deeplink');
    return { text };
  }
  const managed = await policy?.manage?.(deviceId, session, action, body.name);
  if (managed) return managed;
  if (session.dormant) {
    if (action === 'actions') return { actions: [] };
    throw new Error('项目窗口已关闭，请先打开对话');
  }
  if (action === 'actions' && policy?.windowActions) return { actions: [...policy.windowActions] };
  if (policy?.manageSession) return policy.manageSession(deviceId, session, action, body.name);
  if (!['actions', 'rename', 'archive', 'delete', 'remove'].includes(action)) throw new Error('不支持的会话操作');
  const messages = [];
  return withTemporarySession({ readyState: 1, send: raw => messages.push(JSON.parse(raw)) }, deviceId, async s => {
    s.visible = s.notifyVisible = false;
    s.app = app;
    s.targetId = target.id;
    s.windowId = windowId;
    s.threadId = nativeWindowAt(target.ws).snapshot.chat?.thread || '';
    s.cdp = s.editorCdp = new NativeCdp(target.ws);
    // Management uses the native menu and library; it does not load a conversation screen.
    s.pollChat = s.listAgents = async () => {};
    await s.cdp.connect();
    if (action === 'actions') {
      await s.handle({ t: 'sessionActions', id });
      return { actions: messages.find(m => m.t === 'sessionActions').actions };
    }
    if (action === 'remove') {
      s.sessionEntries = new Map([[id, { id, app, running: session.busy }]]);
      await s.handle({ t: 'sessionBatch', ids: [id], requestId: crypto.randomUUID() });
      const result = messages.findLast(m => m.t === 'sessionBatchProgress').results[0];
      if (!result.ok) throw new Error(result.error);
    } else {
      await s.handle(policy?.windowMessage?.(action, id, body.name)
        ?? { t: 'sessionManage', id, action, name: body.name });
    }
    return { ok: true };
  });
}

