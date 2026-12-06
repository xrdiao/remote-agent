import assert from 'node:assert/strict';
import { createHash, generateKeyPair, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { computerId } from '../../lib/auth.mjs';
import { peerFingerprint, trustWorkspacePeer } from '../../server/peer/access.mjs';
import { grantPeerWorkspace, peerWorkspaceAction } from '../../server/peer/workspace.mjs';
import { buildFilePreview } from '../../server/file-preview.mjs';

const home = os.homedir();
assert(path.basename(home).startsWith('.test-'));
const root = await fs.mkdtemp(path.join(home, 'preview-'));
const { privateKey, publicKey } = await promisify(generateKeyPair)('ed25519');
const source = '1020304050607080';
const der = publicKey.export({ type: 'spki', format: 'der' });
trustWorkspacePeer(source, 'SHA256:' + createHash('sha256').update(der).digest('base64url'));
const grant = grantPeerWorkspace({ source, publicKey: der.toString('base64url'), root, terminal: true });
const local = (file, hint) => buildFilePreview({ path: path.join(root, file), size: hint }, '', () => 'dark-plus');
async function peer(action, args) {
  const payload = JSON.stringify(['ra-peer-workspace-v2', source, computerId(), Date.now(),
    grant.id, randomUUID(), peerFingerprint(), action, args]);
  const wire = await peerWorkspaceAction({ payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64url') });
  return JSON.parse(wire.payload).slice(-2);
}
const sha = text => createHash('sha256').update(text).digest('hex');

test('PWA full previews describe their actual bytes and peer does not advertise an edit revision', async () => {
  const name = 'small.txt', text = '甲\n🍎';
  await fs.writeFile(path.join(root, name), text);
  const body = await local(name, 0);
  assert.equal(body.size, Buffer.byteLength(text));
  assert.equal(body.text, text);
  assert.equal(body.editable, true);
  assert.equal(body.truncated, false);
  assert.equal(body.sha256, sha(text));
  assert.deepEqual(await peer('read-file', { path: name }), [200, { path: name, text, size: body.size, truncated: false }]);
});

test('signed peer read caps bytes even below the PWA limit and does not split UTF-8', async () => {
  const name = 'medium.txt', text = '中'.repeat(87952);
  await fs.writeFile(path.join(root, name), text);
  const [status, result] = await peer('read-file', { path: name });
  assert.equal(status, 200);
  assert.equal(result.size, 263856);
  assert.equal(result.truncated, true);
  assert.equal(result.text, '中'.repeat(Math.floor(32768 / 3)));
  assert(!Object.hasOwn(result, 'sha256'));
  assert.equal((await peer('save-file', { path: name, text: 'tiny' }))[0], 400);
  assert.equal((await fs.readFile(path.join(root, name), 'utf8')).length, text.length);
  const preview = await local(name);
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
