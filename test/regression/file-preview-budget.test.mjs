import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildFilePreview } from '../../server/file-preview.mjs';

const home = os.homedir();
assert(path.basename(home).startsWith('.test-'));
const root = await fs.mkdtemp(path.join(home, 'preview-'));
const local = (file, hint) => buildFilePreview({ path: path.join(root, file), size: hint }, '', () => 'dark-plus');
const sha = text => createHash('sha256').update(text).digest('hex');

test('PWA full previews describe their actual bytes and edit revision', async () => {
  const name = 'small.txt', text = '甲\n🍎';
  await fs.writeFile(path.join(root, name), text);
  const body = await local(name, 0);
  assert.equal(body.size, Buffer.byteLength(text));
  assert.equal(body.text, text);
  assert.equal(body.editable, true);
  assert.equal(body.truncated, false);
  assert.equal(body.sha256, sha(text));
});

test('PWA editable previews preserve multibyte text below the limit', async () => {
  const name = 'medium.txt', text = '中'.repeat(87952);
  await fs.writeFile(path.join(root, name), text);
  const preview = await local(name);
  assert.equal(preview.size, 263856);
  assert.equal(preview.text, text);
  assert.equal(preview.editable, true);
  assert.equal(preview.sha256, sha(text));
});

test('PWA over-limit preview has a bounded UTF-8 prefix and no edit revision', async () => {
  const name = 'large.txt', text = '🍎'.repeat(150000);
  await fs.writeFile(path.join(root, name), text);
  const preview = await local(name);
  assert.equal(preview.size, 600000);
  assert.equal(Buffer.byteLength(preview.text), 512 * 1024);
  assert.equal(preview.truncated, true);
  assert.equal(preview.editable, false);
  assert(!Object.hasOwn(preview, 'sha256'));
});
