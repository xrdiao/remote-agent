import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { addDevice, computerId } from '../../../lib/auth.mjs';
import { handleApi } from '../../../server/http/api.mjs';
import { attachWss } from '../../../server/ws.mjs';
import { createPairedHubAdapter, localHubBindingPath } from '../../../server/hub/adapter.mjs';

const [options] = await once(process, 'message');
const { home, binding, tls, observeLocalClose } = options;
const key = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const publicKey = key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
const { device } = addDevice('Synthetic local owner', { publicKey });
const target = localHubBindingPath(home);
fs.mkdirSync(path.dirname(target), { mode: 0o700 });
fs.writeFileSync(target, JSON.stringify({ ...binding, deviceId: device.id }), { mode: 0o600 });
let adapter;
const server = http.createServer((req, res) => {
  handleApi(req, res, new URL(req.url, 'http://fixture.invalid').pathname, null, () => adapter)
    .catch(() => res.destroy());
});
const sockets = attachWss(server);
if (observeLocalClose) sockets.on('connection', socket => {
  socket.once('close', () => process.send?.({ type: 'local_socket_closed' }));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
adapter = createPairedHubAdapter({
  dir: home, tls: { ca: Buffer.from(tls, 'base64') },
  mobileUrl: () => 'http://127.0.0.1:' + server.address().port,
});
process.send({ id: computerId(), port: server.address().port });
process.on('disconnect', () => {
  adapter.close();
  for (const client of sockets.clients) client.terminate();
  sockets.close();
  server.close(() => process.exit(0));
});
