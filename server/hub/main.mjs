import fs from 'node:fs';
import { openHubStore } from './storage.mjs';
import { hubDigest } from './protocol.mjs';

const command = process.argv[2] || 'serve';
const [, , , kind, value, scope] = process.argv;
let store;
try {
  const dataDir = process.env.RA_HUB_DATA_DIR;
  store = openHubStore(dataDir, { initialize: command === 'init' });
  if (command === 'serve') {
    const issuer = process.env.RA_HUB_ISSUER;
    const host = process.env.RA_HUB_HOST || '127.0.0.1';
    const port = Number(process.env.RA_HUB_PORT || 8787);
    const cert = process.env.RA_HUB_TLS_CERT, key = process.env.RA_HUB_TLS_KEY;
    if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 3939 || Boolean(cert) !== Boolean(key))
      throw Error('invalid_hub_listener');
    if (new URL(issuer).protocol !== 'https:') throw Error('hub_https_issuer_required');
    const tls = cert && { cert: fs.readFileSync(cert), key: fs.readFileSync(key) };
    const { createSelfHostedHub } = await import('./hub-server.mjs');
    const hub = createSelfHostedHub({ issuer, dataDir, store, tls });
    await new Promise((resolve, reject) => {
      hub.server.once('error', reject);
      hub.server.listen(port, host, resolve);
    });
    console.log('RA Hub listening');
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
      await hub.close();
      store.close();
    });
  } else {
    let result;
    switch (command) {
      case 'init': result = { recovery: store.initialRecovery }; break;
      case 'code': result = { code: store.createInvite(kind), expires_in_seconds: 180 }; break;
      case 'pending':
        result = store.pending().map(({ public: key, ...row }) => ({
          ...row, confirmation: key ? hubDigest(key).slice(0, 16) : row.id.slice(0, 8),
        }));
        break;
      case 'devices': result = store.computers(); break;
      case 'clients': result = store.grants(); break;
      case 'admins': result = store.admins(); break;
      case 'peer-grant': result = store.grantPeer(kind, value, scope); break;
      case 'peer-revoke': result = { revoked: store.revokePeer(kind, value) }; break;
      case 'peer-grants': result = store.listPeerGrants(kind); break;
      case 'approve':
      case 'deny': store.decide(kind, command === 'approve'); result = { ok: true }; break;
      case 'revoke': result = { revoked: store.revoke(kind, value) }; break;
      case 'recover': result = { recovery: store.recover(fs.readFileSync(0, 'utf8').trim()) }; break;
      default: throw Error('unknown_hub_command');
    }
    console.log(JSON.stringify(result, null, 2));
    store.close();
  }
} catch (error) {
  store?.close();
  console.error('[ra-hub]', /^[a-z_]+$/.test(error.message) ? error.message : error.code || 'hub_startup_failed');
  process.exitCode = 1;
}
