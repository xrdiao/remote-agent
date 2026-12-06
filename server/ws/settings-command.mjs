import { AsyncLocalStorage } from 'node:async_hooks';
import { settingCommands } from '../../lib/shared-rules.mjs';
import { ConversationRef } from '../session/binding.mjs';

const context = new AsyncLocalStorage();
const frameTypes = new Set(['menu', 'fastState', 'settings', 'params', 'status']);
const switches = new Set(['pickMenu', 'fusionPick', 'toggleMax', 'toggleSetting', 'pickParam', 'codexInstructions']);

export function settingsCommand(message) {
  return message.settingsContract === 1 && Number.isSafeInteger(message.requestId) && message.requestId > 0
    && typeof message.sel === 'string' && Object.hasOwn(settingCommands, message.t);
}

export function captureSettingsFrame(session, frame) {
  const request = context.getStore();
  if (request?.session !== session || !frameTypes.has(frame.t)) return false;
  if (request.active && request.binding.isCurrent(session) && (frame.sel == null || frame.sel === request.binding.key))
    request.frames.set(frame.t === 'menu' ? 'menu:' + frame.kind : frame.t, frame);
  return true;
}

export async function runSettingsCommand(session, message, action) {
  const binding = ConversationRef.capture(session);
  if (binding.key !== message.sel) throw new Error('会话已切换，操作未执行');
  const request = { session, binding, frames: new Map(), active: true };
  try {
    const result = await context.run(request, action);
    const status = request.frames.get('status');
    const frames = [...request.frames.values()].filter(frame => frame.t !== 'status');
    const expected = settingCommands[message.t];
    const mutation = switches.has(message.t);
    const error = status?.ok === false ? status.msg : !mutation && !frames.some(frame => frame.t === expected)
      ? '未收到当前请求的设置结果，请重新读取' : undefined;
    return { ok: !error && !result?.pending, pending: result?.pending === true, error,
      message: status?.ok ? status.msg : undefined, frames };
  } finally { request.active = false; }
}

export function sendSettingsResult(session, message, result) {
  session.emit({ t: 'settingsResult', command: message.t, requestId: message.requestId, sel: message.sel, ...result });
}
