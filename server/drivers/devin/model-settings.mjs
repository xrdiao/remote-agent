import { ConversationRef } from '../../session/binding.mjs';
import { assertNativeProject, call, contextFor, fail } from '../shared/desktop-task-context.mjs';

export async function setDevinAcpModel(view, row, transport, value, recheck) {
  const binding = ConversationRef.capture(view), { cdp } = binding;
  const checkWindow = () => {
    if (!binding.isCurrent(view) || !transport || cdp?.wsUrl !== transport || binding.windowId !== row.windowId
        || binding.threadId !== row.threadId) fail('native_window_context_changed');
  };
  checkWindow();
  const thread = JSON.stringify(row.threadId), context = contextFor(row);
  const before = await call(cdp, `nativeSessionInfo('devin', ${thread}, 'settingsMenu', 'model')`, context);
  assertNativeProject(before?.context, row.workspace, row.threadId);
  if (before.context.app !== row.app) fail('native_window_context_changed');
  if (!before.context.provider) fail('native_settings_receipt_unconfirmed');
  if (before.context.provider !== 'devin-cli') return null;
  if (!before.snapshot || !Array.isArray(before.menu?.items)) fail('native_settings_receipt_unconfirmed');
  const ids = before.menu.items.filter(item => item.id === value);
  const choices = ids.length ? ids : before.menu.items.filter(item => item.label === value);
  if (choices.length !== 1 || !choices[0].id || choices[0].disabled) fail('native_setting_not_available');
  const selected = choices[0].id;
  await recheck();
  checkWindow();
  const request = { cwd: before.context.cwd, snapshot: before.snapshot, value: selected };
  const after = await call(cdp, `nativeSessionAction('devin', ${thread}, 'modelSetting', ${JSON.stringify(request)})`, context);
  if (after?.reason) fail(after.reason);
  try {
    await recheck();
    checkWindow();
    if (!after) fail('native_settings_receipt_unconfirmed');
    assertNativeProject(after?.context, row.workspace, row.threadId);
    const checked = after?.menu?.items?.filter(item => item.checked);
    if (after.context.app !== row.app || after.context.provider !== before.context.provider
        || after.snapshot?.configId !== before.snapshot.configId || after.snapshot?.currentValue !== selected
        || checked?.length !== 1 || checked[0].id !== selected
        || after.menu.items.filter(item => item.id === selected).length !== 1) fail('native_settings_receipt_unconfirmed');
    return { kind: 'model', model: after.menu.model, fast: after.menu.fast,
      items: after.menu.items.map(item => ({ ...item, value: String(item.id ?? item.label) })),
      selection: binding.key, state: 'CONFIRMED', applies_to: 'next_submission' };
  } catch (error) {
    throw Object.assign(error, { outcomeUnknown: before.snapshot.currentValue !== selected });
  }
}
