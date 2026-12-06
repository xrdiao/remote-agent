import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Session } from '../../server/session.mjs';
import { CommandScheduler } from '../../server/ws/scheduler.mjs';
import { showDesktopSettings } from '../../server/apps/capabilities/desktop-editor.mjs';
import { bindSettingsMenuFixture } from './fixtures/settings-menu.mjs';

assert(path.basename(homedir()).startsWith('.test-'));
function context(mode, options) {
  const frames = [];
  const session = new Session({ readyState: 1, send: packet => frames.push(JSON.parse(packet)) }, 'settings-fixture');
  bindSettingsMenuFixture(session, mode, options);
  // Desktop I/O is synthetic. Keep the Scheduler, dispatch, actual menu
  // producers and the real Session.emit correlation in the path.
  session.handle = message => session.dispatch(message);
  const scheduler = new CommandScheduler(session, () => true);
  let serial = 0;
  const run = async (command, args, contract = 1, sel = session.selectionKey()) => {
    const requestId = ++serial;
    scheduler.accept({ t: command, ...args, sel, requestId, settingsContract: contract });
    await scheduler.drain();
    return frames.findLast(frame => frame.requestId === requestId) || frames.at(-1);
  };
  return { session, run };
}

for (const mode of ['native', 'legacy']) {
  test(mode + ' Fusion options and refresh preserve request identity through production routing', async () => {
    const { run, session } = context(mode);
    for (const [part, labels] of Object.entries({ lead: ['Lead A', 'Lead B'], effort: ['Low', 'High'], sidekick: ['Sidekick A', 'Sidekick B'] })) {
      const packet = await run('fusionOptions', { part });
      assert.equal(packet.t, 'settingsResult');
      assert.equal(packet.command, 'fusionOptions');
      assert.equal(packet.sel, session.selectionKey());
      assert.equal(packet.ok, true);
      assert.equal(packet.frames[0].kind, 'fusion-' + part);
      assert.deepEqual(packet.frames[0].items.map(item => item.label), labels);
    }
    const pick = await run('fusionPick', { part: 'lead', value: 'Lead B' });
    assert.equal(pick.ok, true);
    assert.equal(pick.frames.length, 0, 'pick outcome is independent of the menu refresh');
    const refreshed = await run('openMenu', { kind: 'model' });
    assert.equal(refreshed.frames[0].fusion.lead, 'Lead B');
  });
}

test('failed refresh does not change the preceding pick receipt, and old selection errors use the requesting identity', async () => {
  const { run, session } = context('native', { refreshError: true });
  assert.equal((await run('fusionPick', { part: 'lead', value: 'Lead B' })).ok, true);
  const error = await run('openMenu', { kind: 'model' });
  assert.equal(error.ok, false);
  assert.match(error.error, /fixture refresh failed/);
  const selection = session.selectionKey() + '-former';
  const stale = await run('fusionOptions', { part: 'lead' }, 1, selection);
  assert.equal(stale.sel, selection);
  assert.match(stale.error, /会话已切换/);
  const legacyWire = await run('fusionOptions', { part: 'lead' }, 0);
  assert.equal(legacyWire.t, 'menu');
  assert.equal(legacyWire.kind, 'fusion-lead');
});

test('desktop producer errors return a scoped terminal reply, with no untagged success frame', async () => {
  const { run } = context('failure');
  const failed = await run('fusionOptions', { part: 'sidekick' });
  assert.equal(failed.ok, false);
  assert.equal(failed.t, 'settingsResult');
  assert.match(failed.error, /没有打开/);
});


test('untagged desktop settings and parameter producers use the same negotiated contract', async () => {
  const { run, session } = context('native');
  session.showSettings = showDesktopSettings;
  session.ensureSettings = async () => {};
  session.editorCdp = { evaluate: async call => call.endsWith('settingsOpen(false)') ? true
    : { current: 'General', sections: [{ label: 'Display' }] } };
  const settings = await run('settings', { section: 'General' });
  assert.equal(settings.ok, true);
  assert.equal(settings.frames[0].t, 'settings');
  assert.equal(settings.frames[0].current, 'General');

  session.openParamMenu = async model => {
    if (model !== 'known') throw new Error('fixture model unavailable');
    return [{ title: 'Effort', items: [{ label: 'High', checked: true }] }];
  };
  const params = await run('params', { model: 'known', label: 'Known' });
  assert.equal(params.ok, true);
  assert.equal(params.frames[0].t, 'params');
  assert.equal(params.frames[0].model, 'known');
  const failed = await run('params', { model: 'unknown' });
  assert.equal(failed.ok, false);
  assert.equal(failed.command, 'params');
  assert.equal(failed.error, 'fixture model unavailable');
});
