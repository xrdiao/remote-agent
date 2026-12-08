import { devinAcp, devinNativeId } from '../../../server/drivers/devin/acp/state.mjs';
import { homedir } from 'node:os';

const choices = [
  ['fusion-a-low-sidekick-a', 'Lead A Low + Sidekick A'],
  ['fusion-a-low-sidekick-b', 'Lead A Low + Sidekick B'],
  ['fusion-a-high-sidekick-a', 'Lead A High + Sidekick A'],
  ['fusion-b-low-sidekick-a', 'Lead B Low + Sidekick A'],
].map(([value, label]) => ({ value, label: 'Fusion (' + label + ')' }));

export function bindSettingsMenuFixture(session, mode, { delay = 0, refreshError = false } = {}) {
  const originalHistory = devinAcp.history.bind(devinAcp);
  const originalSet = devinAcp.setSetting.bind(devinAcp);
  const threadId = 'acp/devin-cli/menu-fixture';
  if (!devinNativeId(threadId)) throw Error('Invalid Devin fixture thread');
  let value = mode === 'failure' ? 'ordinary' : choices[0].value;
  let failNextReadback = false;
  const setting = () => ({ value, label: value, items: choices });
  Object.assign(session, { app: 'devin', nativeTransport: 'backend', nativeProject: homedir(),
    windowId: 'menu-fixture', threadId,
    acpWindowView: { history: { rows: [], config: { model: setting() } }, count: 80 } });
  devinAcp.history = async (binding, ...args) => {
    if (binding.threadId !== threadId) return originalHistory(binding, ...args);
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    if (failNextReadback) { failNextReadback = false; throw Error('fixture refresh failed'); }
    return { rows: [], config: { model: setting() } };
  };
  devinAcp.setSetting = async (binding, kind, next, authorize) => {
    if (binding.threadId !== threadId) return originalSet(binding, kind, next, authorize);
    authorize();
    value = next;
    failNextReadback = refreshError;
    return setting();
  };
}

// Enable deliberately synthetic ACP bindings only in an isolated relay
// started by the browser acceptance probe.
if (process.env.RA_SETTINGS_BROWSER_FIXTURE === '1') {
  const { Session } = await import('../../../server/session.mjs');
  const handle = Session.prototype.handle;
  Session.prototype.handle = function (message) {
    if (message.t === 'refresh' && ['native', 'legacy', 'failure'].includes(message.fixtureMenu)) {
      bindSettingsMenuFixture(this, message.fixtureMenu, { delay: 180, refreshError: message.refreshError });
      this.emit({ t: 'pong', settingsFixture: true, sel: this.selectionKey() });
      return;
    }
    if (this.windowId === 'menu-fixture' && ['openMenu', 'fusionOptions', 'fusionPick'].includes(message.t))
      return this.dispatch(message);
    return handle.call(this, message);
  };
}
