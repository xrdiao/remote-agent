// Fixture for both desktop Fusion picker variants. All command dispatch and
// reply attribution remain in the production Scheduler, routes and Session.
const initial = () => ({ lead: 'Lead A', effort: 'Low', sidekick: 'Sidekick A', fast: false });
const choices = { lead: ['Lead A', 'Lead B'], effort: ['Low', 'High'], sidekick: ['Sidekick A', 'Sidekick B'] };

export function bindSettingsMenuFixture(session, mode, { delay = 0, refreshError = false } = {}) {
  const config = initial();
  let part, chosen, failNextReadback = false;
  session.app = 'devin';
  session.nativeTransport = '';
  session.windowId = 'menu-fixture';
  session.threadId = mode;
  session.closeMenus = async () => {};
  session.refreshSoon = () => {};
  session.tapCss = async () => { config[part] = chosen; };
  session.waitFor = async expression => {
    if (expression.startsWith('fusionOptionTarget(')) {
      chosen = JSON.parse(expression.slice('fusionOptionTarget('.length, -1));
      return { x: 1, y: 2 };
    }
    return expression.includes(JSON.stringify(config[part])) ? { ...config } : null;
  };
  session.cdp = {
    async evaluate(expression) {
      expression = expression.slice(-450);
      if (expression.includes('.devinVariants(')) {
        const read = expression.includes('.map(({ label, checked, pricing })');
        if (delay && read) await new Promise(resolve => setTimeout(resolve, delay));
        part = /h\.devinVariants\("([^"]+)"/.exec(expression)?.[1];
        if (mode !== 'native') return read ? [] : false;
        if (read) return choices[part].map(label => ({ label, checked: label === config[part] }));
        chosen = /x\.label === ("[^"]+")/.exec(expression)?.[1];
        config[part] = JSON.parse(chosen);
        failNextReadback = refreshError;
        return true;
      }
      if (expression.endsWith('modelItemsFast()')) {
        if (failNextReadback) { failNextReadback = false; throw new Error('fixture refresh failed'); }
        return [{ label: 'Fusion', checked: true }];
      }
      if (/fusionConfig\((?:true)?\)$/.test(expression)) return { ...config };
      if (expression.endsWith('fusionOptionItems()')) return choices[part].map(label => ({ label }));
      if (expression.includes('clickFusionCombo(')) return mode !== 'failure';
      return null;
    },
  };
  return config;
}

// Enable deliberately synthetic desktop bindings only in an isolated relay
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
