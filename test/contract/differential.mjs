import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runContractChild } from './child.mjs';

if (!process.env.RA_RUST_CORE_BIN) throw Error('RA_RUST_CORE_BIN is required');
const trace = fileURLToPath(new URL('./trace.mjs', import.meta.url));
function run(env) {
  const result = runContractChild([trace], { env, encoding: 'utf8', timeout: 120000 });
  if (result.status !== 0) throw Error('contract trace failed: ' + (result.stderr || result.signal));
  return JSON.parse(result.stdout);
}
const baselineTransport = process.platform === 'win32' ? 'stdio' : 'socket';
const baseline = run({ ...process.env, RA_CONTRACT_TRANSPORT: baselineTransport });
const stdio = run({ ...process.env, RA_CONTRACT_TRANSPORT: 'stdio' });
assert.equal(stdio.trace.length, baseline.trace.length);
assert.ok(baseline.trace.length >= 40);
for (const [i, observation] of baseline.trace.entries()) assert.deepEqual(stdio.trace[i], observation, observation[0]);
console.log(JSON.stringify({ comparisons: baseline.trace.length, differences: 0,
  baseline: { transport: baselineTransport, duration: baseline.duration, rssKiB: baseline.rssKiB },
  stdio: { transport: 'stdio', duration: stdio.duration, rssKiB: stdio.rssKiB },
}, null, 2));
