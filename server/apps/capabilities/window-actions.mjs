import { agentDefinitions } from '../../agents/definitions.mjs';
import { helpersCall } from '../../page/build.mjs';
import { nativeWindow } from '../../native-windows.mjs';
import { ConversationRef } from '../../session/binding.mjs';

export const windowQueue = {
  read(m) { return this.queuedText(m.id); },
  edit(m) { return this.editQueued(m.id, String(m.text ?? '')); },
  send(m) { return this.queueAction(m.id, 'send'); },
  remove(m) { return this.queueAction(m.id, 'remove'); },
};

async function stopFromComposer(context, cdp, scope) {
  await context.assertSelectedThread();
  if (cdp !== context.cdp || scope !== context.selectionKey()) return;
  const clicked = await cdp.evaluate(helpersCall('stopTarget(true)'));
  if (cdp === context.cdp && scope === context.selectionKey())
    context.emit({ t: 'status', ok: !!clicked, msg: clicked ? '已请求停止，正在核对原生状态' : '当前没有可用的原生停止操作' });
}

// Once a thread exists, use its exact native stop operation.
export async function stopWindowThread(message, stop) {
  const binding = ConversationRef.capture(this), { cdp, key: scope, app, threadId: thread } = binding;
  if (message.sel && message.sel !== scope) return;
  const source = nativeWindow(cdp);
  await source?.stopRetry();
  binding.assertCurrent(this);
  if (!thread) return stopFromComposer(this, cdp, scope);
  await this.assertSelectedThread();
  binding.assertCurrent(this);
  const target = agentDefinitions[app]?.ui?.chat?.nativeTextQuestion && message.devinTurnId != null ? { phoneTurnId: message.devinTurnId } : null;
  const action = `nativeSessionAction(${JSON.stringify(app)}, ${JSON.stringify(thread)}, 'stop'${target ? ', ' + JSON.stringify(target) : ''})`;
  const confirmed = stop ? await stop(cdp, source, thread) : await cdp.evaluate(helpersCall(action));
  if (binding.isCurrent(this)) {
    this.emit({ t: 'status', ok: confirmed === true, msg: confirmed === true
      ? '已请求停止，正在核对原生状态' : '停止结果未确认，请核对原生运行状态' });
    this.pollChat(true).catch(() => {});
  }
  return confirmed === true;
}

export async function answerComposerQuestion(qi, oi, part, text) {
  await this.assertSelectedThread();
  const pos = await this.cdp.evaluate(helpersCall(`questionTarget(${Number(qi) || 0}, ${Number(oi) || 0}, ${JSON.stringify(part)})`));
  if (!pos) throw new Error('这个问题已经不在了（可能已在电脑上回答）');
  await this.tapCss(pos.x, pos.y);
  if (part === 'option' && typeof text === 'string') {
    await new Promise(r => setTimeout(r, 150));
    await this.cdp.evaluate('document.activeElement?.select?.()');
    if (text) await this.typeText(text);
    else await this.key('Backspace');
  }
  this.refreshSoon(300);
}
