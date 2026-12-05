import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const { projectFileMentions: claudeFileMentions } = await import(pathToFileURL(path.join(process.env.CANDIDATE, 'server/drivers/shared/file-mentions.mjs')).href);
const root = fs.mkdtempSync(path.join(homedir(), 'project-'));
for (const file of ['src/app.js', 'src/lib/apple.ts', 'README.md', 'node_modules/x/app.js', 'docs/my notes.md'])
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileSync(path.join(root, file), '');

test('Claude @file suggestions rank file names, skip dependencies and quote spaces', async () => {
  const rows = await claudeFileMentions(root, 'app');
  assert.deepEqual(rows.map(row => row.label), ['@src/app.js', '@src/lib/apple.ts']);
  assert.equal(rows[0].sub, 'src');
  assert.equal(rows[0].section, 'files');
  assert.deepEqual((await claudeFileMentions(root, 'notes')).map(row => row.label), ['@"docs/my notes.md"']);
});
