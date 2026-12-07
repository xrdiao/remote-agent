import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHubRouter } from '../../../server/hub/router.mjs';
import { hubKeyPair } from '../../../server/hub/protocol.mjs';
import { openHubStore } from '../../../server/hub/storage.mjs';
import { dispatchHubFrame, hubAdapterCapabilities } from '../../../server/integrations/ra-mcp/hub-adapter.mjs';

export async function agyHub(t, access) {
  const directory = await mkdtemp(path.join(tmpdir(), 'agy-hub-'));
  const store = openHubStore(directory, { initialize: true });
  t.after(() => store.close());
  const computers = ['1111111111111111', '2222222222222222'];
  for (const id of computers) {
    const request = store.request('device', id, {
      code: store.createInvite('device'), key: hubKeyPair().publicKey, label: 'Fixture ' + id,
    });
    store.decide(request.id, true);
  }
  const calls = [];
  const authorized = () => true;
  const peers = new Map(computers.map(id => [id, {
    capabilities: hubAdapterCapabilities,
    busy: () => false,
    request(frame, { client, scope }) {
      calls.push({ id, frame });
      assert.equal(client, access.device.id);
      return dispatchHubFrame(frame, { access: { ...access, scope }, authorized });
    },
  }]));
  const router = createHubRouter(store, id => peers.get(id));
  const call = (side, action, params, computer_id = computers[0]) =>
    router.dispatch(access, 'ra_' + side, { action, params, computer_id }, { authorized });
  return { call, calls, computers };
}
