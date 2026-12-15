import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { addDevice } from '../../../lib/auth.mjs';
import { toolPayload } from '../../../lib/mcp-tool-result.mjs';
import { dispatchCompact } from '../../../server/integrations/ra-mcp/compact.mjs';

import { fixtureEntryKey } from './hub-enrollment.mjs';
assert.equal(process.env.HOME,process.env.RA_MCP_TEST_ROOT);
assert.match(process.env.HOME,/^\/tmp\/\.test-rd-desktop-[A-Za-z0-9_]+$/);
assert.equal(process.env.XDG_RUNTIME_DIR,process.env.HOME);

const publicKey = fixtureEntryKey().publicKey.export({type:'spki',format:'der'}).toString('base64url');
const {device} = addDevice('virtual display',{publicKey});
const access = {device,scope:'ra:read ra:control',client:'test-desktop'};
export async function ui(params,act=false,attach=true,scope=access.scope) {
  const packet = await dispatchCompact({...access,scope},act?'ra_control':'ra_read',
    {action:act?'computer_act':'computer_observe',params},{});
  assert.equal(packet.content[1]?.type,attach?'image':undefined,packet.content[0].text);
  return toolPayload(packet);
}
