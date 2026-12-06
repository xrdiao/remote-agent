import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { writeTextFile } from '../../lib/files.mjs';
import { digest } from '../../lib/versioned-text.mjs';
import { writeFile } from '../../server/integrations/chatgpt/local-files.mjs';
import { readCheckpoints, writeCheckpoint } from '../../server/http/transfer/checkpoints.mjs';
import { receiveUploadChunk, uploadChunkStatus } from '../../server/http/transfer/resumable.mjs';

const home = os.homedir();
assert(path.basename(home).startsWith('.test-'));
const sandbox = fs.mkdtempSync(path.join(home, 'transfer-and-editor-'));

test('bad transfer records leave valid entries and their own diagnostic intact', t => {
  const logs = t.mock.method(console, 'error', () => {});
  for (const kind of ['uploads', 'downloads']) {
    const directory = path.join(sandbox, kind);
    writeCheckpoint(directory, 'valid', { expires: 123 });
    writeCheckpoint(directory, 'wrong-shape', null);
    const truncated = path.join(directory, 'truncated.json');
    fs.writeFileSync(truncated, '{"expires":');
    assert.deepEqual(readCheckpoints(directory, record => Number.isFinite(record.expires)), [['valid', { expires: 123 }]]);
    assert.equal(fs.readFileSync(truncated, 'utf8'), '{"expires":');
    assert.equal(fs.readFileSync(path.join(directory, 'wrong-shape.json'), 'utf8'), 'null');
    assert(logs.mock.calls.some(({ arguments: args }) => args.includes(kind) && args.includes('truncated.json')));
  }
});

test('completed uploads retain their original receipts without occupying active slots', async () => {
  const directory = path.join(sandbox, 'published');
  fs.mkdirSync(directory);
  const options = deviceId => {
    const id = randomUUID();
    return { deviceId, id, total: 1, offset: 0, destination: path.join(directory, id), mode: 'rename',
      source: Readable.from([Buffer.from('a')]), existingDirectory: async parent => parent };
  };
  const first = options('first-device');
  const original = await receiveUploadChunk(first);
  for (let i = 1; i < 128; i++) assert((await receiveUploadChunk(options('first-device'))).result);
  assert((await receiveUploadChunk(options('second-device'))).result);
  assert.deepEqual(uploadChunkStatus(first.deviceId, first.id), original);
  assert.deepEqual(await receiveUploadChunk({ ...first, source: Readable.from([Buffer.from('b')]) }), original);
  assert.equal(fs.readFileSync(first.destination, 'utf8'), 'a');

  const interrupted = deviceId => ({ ...options(deviceId), source: Readable.from([]) });
  for (let i = 0; i < 8; i++) await assert.rejects(receiveUploadChunk(interrupted('unfinished')), /未接收完整/);
  await assert.rejects(receiveUploadChunk(options('unfinished')), /待续传文件过多/);
  assert((await receiveUploadChunk(options('another-device'))).result);
  for (let device = 1; device < 16; device++)
    for (let i = 0; i < 8; i++) await assert.rejects(receiveUploadChunk(interrupted('unfinished-' + device)), /未接收完整/);
  await assert.rejects(receiveUploadChunk(options('fresh-device')), /待续传文件过多/);
});

test('MCP and Work saves preserve POSIX permission bits and expected SHA', { skip: process.platform === 'win32' }, async t => {
  const previousMask = process.umask(0o022);
  t.after(() => process.umask(previousMask));
  const source = 'before\n', replacement = 'after\n';
  for (const [file, mode] of [['work.txt', 0o664], ['run.sh', 0o775], ['editor.txt', 0o664]]) {
    const name = path.join(sandbox, file);
    fs.writeFileSync(name, source);
    fs.chmodSync(name, mode);
    const receipt = file === 'editor.txt'
      ? await writeTextFile(name, replacement, { expected: digest(source), requireVersion: true })
      : writeFile(sandbox, file, replacement, digest(source));
    assert.equal(receipt.sha256, digest(replacement));
    assert.equal(fs.statSync(name).mode & 0o777, mode);
    assert.equal(fs.readFileSync(name, 'utf8'), replacement);
  }
  assert.throws(() => writeFile(sandbox, 'work.txt', 'stale', digest(source)), { code: 'expected_sha256_mismatch' });
  writeFile(sandbox, 'new.txt', 'new');
  assert.equal(fs.statSync(path.join(sandbox, 'new.txt')).mode & 0o777, 0o600);
});
