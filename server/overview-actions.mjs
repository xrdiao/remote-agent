import { AGENT_REGISTRY } from './agents/registry.mjs';
import { computerId } from '../lib/auth.mjs';
import { favoriteSession } from '../lib/session-library.mjs';
import { overviewSession } from './overview.mjs';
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
  throw Error('不支持的会话操作');
}
