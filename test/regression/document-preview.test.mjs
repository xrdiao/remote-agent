import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { addDevice } from '../../lib/auth.mjs';
import { buildFilePreview } from '../../server/file-preview.mjs';
import { documentImageUrl, documentImagePath, videoGrant, videoUrl, pdfUrl, serveDocumentImage } from '../../server/http/video.mjs';
import { mobilePath } from '../../server/hub/mobile-protocol.mjs';

const home = os.homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const { device } = addDevice('document fixture', { publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') });
const root = fs.mkdtempSync(path.join(home, 'docs-'));
const sub = path.join(root, 'img');
fs.mkdirSync(sub);
const doc = path.join(root, 'readme.markdown');
fs.writeFileSync(doc, '# Fixture\n![image](./img/a.png)');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEeUAAAAASUVORK5CYII=', 'base64');
fs.writeFileSync(path.join(sub, 'a.png'), png);
fs.writeFileSync(path.join(root, 'private.txt'), 'not an image');
fs.writeFileSync(path.join(home, 'outside.png'), png);
const url = documentImageUrl(doc, device.id);
const ticket = url.split('/').at(-1);
test('document image grants bind type, device, canonical directory and image paths', async () => {
  const preview = await buildFilePreview({ path: doc }, device.id, () => 'dark-plus');
  assert(preview.documentImages.startsWith('/api/doc-image/'));
  assert.equal(documentImageUrl(path.join(root, 'private.txt'), device.id), null);
  const grant = videoGrant(ticket, 'doc-image');
  assert.equal(grant.file, fs.realpathSync(root));
  assert.equal(videoGrant(ticket, 'video'), null);
  assert.equal(videoGrant(videoUrl(doc, device.id).split('/').at(-1), 'doc-image'), null);
  assert.equal(videoGrant(pdfUrl(doc, device.id).split('/').at(-1), 'doc-image'), null);
  assert.equal(videoGrant(ticket + '.extra', 'doc-image'), null);
  assert.equal(videoGrant(ticket.slice(0, -1) + (ticket.endsWith('a') ? 'b' : 'a'), 'doc-image'), null);
  assert(documentImagePath(grant.file, './img/a.png'));
  for (const bad of ['../outside.png','img/../img/a.png','/img/a.png','C:/img/a.png','img\\a.png','private.txt','absent.png']) assert.equal(documentImagePath(grant.file, bad), null, bad);
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(home, 'outside.png'), path.join(sub, 'link.png'));
    fs.symlinkSync(home, path.join(root, 'outside'));
    assert.equal(documentImagePath(grant.file, 'img/link.png'), null);
    assert.equal(documentImagePath(grant.file, 'outside/outside.png'), null);
  }
  assert(mobilePath('GET', url + '?path=img%2Fa.png', true));
  assert(mobilePath('HEAD', url + '?path=img%2Fa.png', true));
  assert(!mobilePath('POST', url, true));
});

test('image route serves only granted image bytes and restrictive headers', async t => {
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const grant = videoGrant(u.pathname.split('/').at(-1), 'doc-image');
    if (!grant) return res.writeHead(401).end();
    void serveDocumentImage(req, res, grant, u.searchParams.get('path'));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const get = (route, method = 'GET') => new Promise((resolve, reject) => {
    const req = request({ hostname:'127.0.0.1', port:server.address().port, path:route, method }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ code:res.statusCode, headers:res.headers, bytes:Buffer.concat(chunks) }));
    });
    req.on('error', reject); req.end();
  });
  const good = await get(url + '?path=img%2Fa.png');
  assert.equal(good.code, 200); assert.deepEqual(good.bytes, png);
  assert.equal(good.headers['content-type'], 'image/png');
  assert.equal(good.headers['x-content-type-options'], 'nosniff');
  assert.match(good.headers['content-security-policy'], /sandbox; default-src 'none'/);
  assert.equal((await get(url + '?path=img%2Fa.png', 'HEAD')).bytes.length, 0);
  for (const p of ['..%2Foutside.png','img%2F..%2Fimg%2Fa.png','private.txt','img%2Flink.png','outside%2Foutside.png'])
    assert.equal((await get(url + '?path=' + p)).code, 404);
  assert.equal((await get(videoUrl(doc, device.id) + '?path=img%2Fa.png')).code, 401);
});
