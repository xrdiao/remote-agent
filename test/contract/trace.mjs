import { performance } from 'node:perf_hooks';
import { registerCases, startFixture } from './cases.mjs';

const fixture = await startFixture();
const trace = [];
try {
  for (const { name, run } of registerCases(fixture)) trace.push([name, await run()]);
  const samples = [];
  for (let n = 0; n < 100; n++) {
    const before = performance.now();
    await fixture.call('list_tasks', { limit: 5 });
    samples.push(performance.now() - before);
  }
  samples.sort((a, b) => a - b);
  console.log(JSON.stringify({ trace, duration: { list_p95_ms: samples[94] },
    rssKiB: { node: Math.round(process.memoryUsage().rss / 1024), rust: await fixture.extraRss() } }));
} finally { await fixture.close(); }
