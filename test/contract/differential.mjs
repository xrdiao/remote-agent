import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (!process.env.RA_RUST_CORE_BIN) throw Error('RA_RUST_CORE_BIN is required');
const trace = fileURLToPath(new URL('./trace.mjs', import.meta.url));
const rust = fileURLToPath(new URL('./rust-fixture.mjs', import.meta.url));
const jsEnv = { ...process.env };
delete jsEnv.RA_CONTRACT_ADAPTER;
const run = env => JSON.parse(execFileSync(process.execPath, [trace], { env, encoding: 'utf8', timeout: 120000 }));
const js = run(jsEnv);
const native = run({ ...jsEnv, RA_CONTRACT_ADAPTER: rust });
assert.equal(native.trace.length, js.trace.length);
assert.ok(js.trace.length >= 40);
for (const [i, observation] of js.trace.entries()) assert.deepEqual(native.trace[i], observation, observation[0]);
console.log(JSON.stringify({ comparisons: js.trace.length, differences: 0, js: { duration: js.duration, rssKiB: js.rssKiB },
  rust: { duration: native.duration, rssKiB: native.rssKiB } }, null, 2));
