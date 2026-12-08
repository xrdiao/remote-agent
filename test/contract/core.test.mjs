import { after, before, test } from 'node:test';
import { registerCases, startFixture } from './cases.mjs';

let active;
const fixture = new Proxy({}, { get: (_, key) => active[key] });
before(async () => { active = await startFixture(); });
after(async () => { await active?.close(); });
for (const { name, run } of registerCases(fixture)) test(name, run);
