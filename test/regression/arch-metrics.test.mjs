import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { archRegressions, collectArchMetrics } from '../../scripts/arch-metrics.mjs';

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
