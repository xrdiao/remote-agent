import http from 'node:http';
import { once } from 'node:events';
import { createPairing, enableTotp, saveState } from '../../../lib/auth.mjs';
import { handleApi } from '../../../server/http/api.mjs';

const server = http.createServer((req, res) => {
  handleApi(req, res, new URL(req.url, 'http://localhost').pathname).catch(error => {
    if (!res.headersSent) res.writeHead(500);
    res.end(JSON.stringify({ error: error.message }));
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const localUrl = 'http://127.0.0.1:' + server.address().port;
saveState({ localUrl, relayUrl: 'https://relay.fixture.test/' });
process.send({ localUrl });
process.on('message', ({ action, secret, appBase }) => {
  if (action === 'desktop') process.send(createPairing(appBase));
  if (action === 'totp') {
    enableTotp(secret, 7);
    process.send({ ok: true });
  }
});
process.once('disconnect', () => server.closeAllConnections() || server.close());
