import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { archBranchExceptions, archRegressions, collectArchMetrics } from '../../scripts/arch-metrics.mjs';

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-arch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, write(file, value) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, value);
  } };
}

test('arch rejects growth in each action, software branch and entry import even if another cell decreases', t => {
  const { root, write } = workspace(t);
  write('server/apps/fixture.mjs', "if (app === 'codex') return client.request('turn/interrupt', opts);");
  const baseline = collectArchMetrics(root);
  write('server/apps/fixture.mjs', String.raw`
    import { start } from '../drivers/opencode/index.mjs';
    import {
      send
    } from '../opencode/state.mjs';
    export { cancel } from '../opencode/client.mjs';
    const lazy = () => import('../opencode/requests.mjs');
    // if (app === 'cursor') return api('/prompt_async');
    const example = "if (app === 'cursor') return api('/prompt_async')";
    if (['cursor', 'devin'].includes(app)) return api('/prompt_async');
    switch (app) { case 'opencode': return api('/abort'); }
  `);
  const current = collectArchMetrics(root);
  assert.equal(current.outsideDriverBranches.total, 3);
  assert.equal(current.outsideDriverBranches.byFile['server/apps/fixture.mjs'].byApp.cursor, 1);
  assert.equal(current.directNativeImports.byEntry.pwa, 3);
  assert.deepEqual(archRegressions(current, baseline), [
    'implementations.opencode.send increased from 0 to 1',
    'implementations.opencode.cancel increased from 0 to 1',
    'outsideDriverBranches.total increased from 1 to 3',
    'outsideDriverBranches.opencode increased from 0 to 1',
    'outsideDriverBranches.cursor increased from 0 to 1',
    'outsideDriverBranches.devin increased from 0 to 1',
    'directNativeImports.total increased from 0 to 3',
    'directNativeImports.pwa increased from 0 to 3',
  ]);
});

test('moving an effect behind a driver removes the entry branch and import while preserving the implementation', t => {
  const { root, write } = workspace(t);
  const effect = "if (app === 'cursor') return composer.cancelChat(id);";
  write('server/apps/fixture.mjs', "import '../page/build.mjs';\n" + effect);
  const baseline = collectArchMetrics(root);
  write('server/apps/fixture.mjs', "import '../drivers/cursor/index.mjs';");
  write('server/drivers/cursor/index.mjs', effect);
  const current = collectArchMetrics(root);
  assert.equal(current.implementations.cursor.cancel, 1);
  assert.equal(current.outsideDriverBranches.total, 0);
  assert.equal(current.directNativeImports.total, 0);
  assert.deepEqual(archRegressions(current, baseline), []);
  delete baseline.implementations.cursor.cancel;
  assert.throws(() => archRegressions(current, baseline), /Invalid architecture baseline metric/);
});

test('Codex gate accounts for its transport primitives and detects duplicate native writes', t => {
  const { root, write } = workspace(t);
  const state = 'server/drivers/codex/app-server/state.mjs';
  const page = 'server/drivers/codex/window/page/session-actions.js';
  const interrupt = "async stop(id) { return this.client.request('turn/interrupt', id); }";
  const appServer = 'class Codex {\n  ' + interrupt + '\n}\n';
  write('server/drivers/codex/operations.mjs', 'export function cancelCodexNative() {}');
  write(state, appServer);
  write(page, "if (manager) manager.interruptConversation(id);\nelse codexRpcCall(client, 'interruptConversationWithOutcome', id);");
  const baseline = collectArchMetrics(root);
  assert.equal(baseline.implementations.codex.cancel, 1);
  assert.equal(baseline.codexTransportSites.cancel.length, 3);

  write(state, appServer + "const extra = id => client.request('turn/interrupt', id);");
  write('server/apps/duplicate.mjs', "const stop = id => client.request('turn/interrupt', id);");
  assert.deepEqual(archRegressions(collectArchMetrics(root), baseline), [
    'implementations.codex.cancel increased from 1 to 3',
    'driverInternalDuplicates.total increased from 0 to 1',
    'driverInternalDuplicates.codex increased from 0 to 1',
  ]);
});

test('Cursor and Devin gates count once and retain duplicate native effects in the metric', t => {
  const { root, write } = workspace(t);
  const cursor = 'server/drivers/cursor/page/session-actions.js';
  const devin = 'server/drivers/devin/page/session-actions.js';
  const cursorCode = `const submitCursorWindow = id => composer.submitChatMaybeAbortCurrent(id);`;
  const devinCode = `const setDevinWindowSetting = (provider, value) => {
    return devinSend(provider, { method: 'session/set_config_option', params: { value } });
  };`;
  write(cursor, cursorCode);
  write(devin, devinCode);
  const baseline = collectArchMetrics(root);
  assert.equal(baseline.implementations.cursor.send, 1);
  assert.equal(baseline.implementations.devin.settings, 1);
  assert.equal(baseline.desktopTransportSites.cursor.send.length, 1);
  assert.equal(baseline.desktopTransportSites.devin.settings.length, 1);
  write(cursor, cursorCode + '\nconst bypass = id => composer.submitChatMaybeAbortCurrent(id);');
  write('server/apps/extra.mjs', "const bypass = () => devinSend('fixture', { method: 'session/set_config_option' });");
  assert.deepEqual(archRegressions(collectArchMetrics(root), baseline), [
    'implementations.cursor.send increased from 1 to 2',
    'implementations.devin.settings increased from 1 to 2',
    'driverInternalDuplicates.total increased from 0 to 1',
    'driverInternalDuplicates.cursor increased from 0 to 1',
  ]);
});

test('arch allows only the reviewed software branch despite line number changes', t => {
  const { root, write } = workspace(t);
  const file = 'server/http/example.mjs';
  const code = "if (request.app !== 'codex') return reject();";
  const whitelist = { version: 1, branches: [{ file, code, reason: 'Fixed protocol identity' }] };
  write(file, code);
  const baseline = collectArchMetrics(root);
  write(file, '// The check survives moving the line inside the same module.\n' + code);
  assert.deepEqual(archBranchExceptions(collectArchMetrics(root), whitelist), []);

  const replacement = "if (request.owner !== 'codex') return reject();";
  write(file, replacement);
  const current = collectArchMetrics(root);
  assert.deepEqual(archRegressions(current, baseline), []);
  assert.deepEqual(archBranchExceptions(current, whitelist), [
    'unlisted software branch at ' + file + ':1 ' + replacement,
    'stale branch exception in ' + file + ' ' + code,
  ]);
});

test('one exception cannot authorize a second branch or a reason-free entry', t => {
  const { root, write } = workspace(t);
  const file = 'server/http/example.mjs';
  const code = "if (request.app !== 'codex') return reject();";
  const row = { file, code, reason: 'Fixed protocol identity' };
  const whitelist = { version: 1, branches: [row] };
  write(file, code + '\n' + code);
  const current = collectArchMetrics(root);
  assert.deepEqual(archBranchExceptions(current, whitelist), [
    'branch exception matches more than one site at ' + file + ':2 ' + code,
  ]);
  assert.throws(() => archBranchExceptions(current, { ...whitelist, branches: [row, row] }), /Duplicate/);
  assert.throws(() => archBranchExceptions(current, { ...whitelist, branches: [{ ...row, reason: '' }] }), /Invalid/);
});

test('internal native call sites distinguish transports and include repeated branches in one function', t => {
  const { root, write } = workspace(t);
  const backend = 'server/drivers/codex/app-server/state.mjs';
  const window = 'server/drivers/codex/window/page/session-actions.js';
  write(backend, "const read = id => client.request('thread/read', id);");
  write(window, "const read = id => codexRpcCall(client, 'sendRequest', 'thread/read', id);");
  const baseline = collectArchMetrics(root);
  assert.equal(baseline.driverInternalDuplicates.total, 0);
  write(backend, [
    "const read = id => client.request('thread/read', id);",
    "// client.request('thread/read', id);",
    'const example = "client.request(\'thread/read\', id)";',
    "const refresh = id => client.request('thread/read', id);",
  ].join('\n'));
  write('server/drivers/devin/page/devin.js',
    'function send(found, now) { if (now) return found.props.onSubmit(); return found.props.onSubmit(); }');
  const current = collectArchMetrics(root);
  assert.equal(current.driverInternalDuplicates.total, 2);
  assert.deepEqual(current.driverInternalDuplicates.groups, [
    { app: 'codex', transport: 'app-server', primitive: 'thread/read',
      sites: [backend + ':1', backend + ':4'], extraSites: 1 },
    { app: 'devin', transport: 'composer', primitive: 'onSubmit',
      sites: ['server/drivers/devin/page/devin.js:1', 'server/drivers/devin/page/devin.js:1'], extraSites: 1 },
  ]);
  assert.deepEqual(archRegressions(current, baseline), [
    'driverInternalDuplicates.total increased from 0 to 2',
    'driverInternalDuplicates.codex increased from 0 to 1',
    'driverInternalDuplicates.devin increased from 0 to 1',
  ]);
});
