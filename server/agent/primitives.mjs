import { agentDefinitions } from '../agents/definitions.mjs';

export const appPlans = {};

export function agentErrorMessage(app, error) {
  const message = error?.message;
  const raw = String(message || error || '').trim();
  const quota = /quota|rate[ _-]*limit|usage[ _-]*limit|usage quota|exhausted|too many requests/i.test(raw);
  const denied = /permission denied[\s\S]*internal server error/i.test(raw);
  if (!quota && !denied) return message;
  const name = agentDefinitions[app]?.ui?.quotaLabel || (agentDefinitions[app]?.role === 'orchestrator' && agentDefinitions[app].name) || app || 'Agent';
  return `${name} 账号额度或频率限制，当前请求未发送成功。请等待额度重置、升级套餐或切换账号后重试。`;
}

export async function tapCss(cdp, x, y, button = 'left') {
  const base = { x, y, button, clickCount: 1 };
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
}
