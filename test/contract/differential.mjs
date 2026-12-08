import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runContractChild } from './child.mjs';

if (!process.env.RA_RUST_CORE_BIN) throw Error('RA_RUST_CORE_BIN is required');
const trace = fileURLToPath(new URL('./trace.mjs', import.meta.url));
const rust = fileURLToPath(new URL('./rust-fixture.mjs', import.meta.url));
const jsEnv = { ...process.env };
delete jsEnv.RA_CONTRACT_ADAPTER;
function run(env) {
  const result = runContractChild([trace], { env, encoding: 'utf8', timeout: 120000 });
  if (result.status !== 0) throw Error('contract trace failed: ' + (result.stderr || result.signal));
  return JSON.parse(result.stdout);
}
const js = run(jsEnv);
const native = run({ ...jsEnv, RA_CONTRACT_ADAPTER: rust });
assert.equal(native.trace.length, js.trace.length);
assert.ok(js.trace.length >= 40);
for (const [i, observation] of js.trace.entries()) assert.deepEqual(native.trace[i], observation, observation[0]);
console.log(JSON.stringify({ comparisons: js.trace.length, differences: 0, js: { duration: js.duration, rssKiB: js.rssKiB },
  rust: { duration: native.duration, rssKiB: native.rssKiB } }, null, 2));
