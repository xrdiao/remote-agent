import fs from 'node:fs';
import { openHubStore } from './storage.mjs';
import { hubAdminRequest, listenHubAdmin } from './admin-ipc.mjs';

const [, , command = 'serve', ...args] = process.argv;
const dataDir = process.env.RA_HUB_DATA_DIR;
try {
  if (command === 'init') {
    const store = openHubStore(dataDir, { initialize: true });
    console.log(JSON.stringify({ recovery: store.initialRecovery }));
    await store.close();
  } else if (command === 'serve') {
    const issuer = process.env.RA_HUB_ISSUER;
    const host = process.env.RA_HUB_HOST || '127.0.0.1';
    const port = Number(process.env.RA_HUB_PORT || 8787);
    const cert = process.env.RA_HUB_TLS_CERT, key = process.env.RA_HUB_TLS_KEY;
    if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 3939 || Boolean(cert) !== Boolean(key))
      throw Error('invalid_hub_listener');
    if (new URL(issuer).protocol !== 'https:') throw Error('hub_https_issuer_required');
    const tls = cert && { cert: fs.readFileSync(cert), key: fs.readFileSync(key) };
    if (!tls && !['127.0.0.1', '::1'].includes(host)) throw Error('hub_tls_required');
    const { createSelfHostedHub } = await import('./hub-server.mjs');
    const store = openHubStore(dataDir);
    const hub = createSelfHostedHub({ issuer, dataDir, store, tls });
    let stopAdmin;
    try {
      stopAdmin = await listenHubAdmin(dataDir, hub.admin);
      await new Promise((resolve, reject) => {
        hub.server.once('error', reject);
        hub.server.listen(port, host, resolve);
      });
    } catch (error) {
      await stopAdmin?.();
      await hub.close();
      await store.close();
      throw error;
    }
    console.log('RA Hub listening');
    let stopping = false;
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
      if (stopping) return;
      stopping = true;
      await stopAdmin();
      await hub.close();
      await store.close();
    });
  } else {
    const result = await hubAdminRequest(dataDir, { command,
      args: command === 'recover' ? [fs.readFileSync(0, 'utf8').trim()] : args });
    if (result.error) throw Error(result.error);
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error('[ra-hub]', /^[a-z_]+$/.test(error.message) ? error.message : error.code || 'hub_startup_failed');
  process.exitCode = 1;
}
