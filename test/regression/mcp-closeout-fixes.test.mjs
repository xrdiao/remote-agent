import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { relayToolDefinitions } from '../../server/integrations/ra-mcp/compact.mjs';
import { DISCOVERY_META } from '../../server/integrations/ra-mcp/protocol.mjs';
import { phoneNames } from '../../server/integrations/ra-mcp/schemas.mjs';
import { configuredMcpPhones, createRemoteMcpServer, mcpPhonesDiagnostic } from '../../server/integrations/ra-mcp/server.mjs';

const control = 'Bearer synthetic-control';
const read = 'Bearer synthetic-read';
const enums = tools => Object.fromEntries(tools.map(tool => [tool.name, tool.inputSchema.properties.action.enum]));
const phoneCount = listed => Object.values(listed).flat().filter(name => phoneNames.has(name)).length;

test('phone catalog follows boolean mcp.phones and stays out of an unconfigured directory', () => {
  assert.equal(configuredMcpPhones(undefined), false);
  assert.equal(configuredMcpPhones({}), false);
  assert.equal(configuredMcpPhones({ mcp: { publicUrl: 'https://example.test' } }), false);
  assert.equal(configuredMcpPhones({ mcp: { phones: false } }), false);
  assert.equal(configuredMcpPhones({ mcp: { phones: true } }), true);
  const secret = 'phone-secret-value';
  const notes = [];
  for (const phones of [secret, 1, null, { enabled: true }]) {
    assert.equal(configuredMcpPhones({ mcp: { phones } }, notes.push.bind(notes)), false);
  }
  assert.deepEqual(notes, [mcpPhonesDiagnostic, mcpPhonesDiagnostic, mcpPhonesDiagnostic, mcpPhonesDiagnostic]);
  assert.equal(mcpPhonesDiagnostic.includes(secret), false);
  assert.equal(configuredMcpPhones({ mcp: { phones: false } }, notes.push.bind(notes)), false);
  assert.equal(notes.length, 4);
  assert.equal(phoneNames.size, 8);
  const plain = enums(relayToolDefinitions(false, false));
  const events = enums(relayToolDefinitions(true, false));
  const phones = enums(relayToolDefinitions(false, true));
  const both = enums(relayToolDefinitions(true, true));
  assert.deepEqual([plain.ra_read.length, plain.ra_control.length], [16, 16]);
  assert.deepEqual([events.ra_read.length, events.ra_control.length], [18, 17]);
  assert.deepEqual([phones.ra_read.length, phones.ra_control.length], [20, 20]);
  assert.deepEqual([both.ra_read.length, both.ra_control.length], [22, 21]);
  assert.equal(phoneCount(events), 0);
  assert.equal(phoneCount(both), 8);
});

async function startFixture(t, options = {}) {
  const server = createServer((req, res) => void mcp.handle(req, res, new URL(req.url, issuer)));
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const issuer = 'http://127.0.0.1:' + server.address().port;
  const url = new URL('/mcp', issuer);
  const auth = {
    issuer,
    token(req) {
      const scope = { [read]: 'ra:read', [control]: 'ra:read ra:control' }[req.headers.authorization];
      return scope && { scope, device: { id: 'synthetic-device' }, client: 'synthetic-client' };
    },
  };
  const mcp = createRemoteMcpServer(issuer, { auth, diagnostics: false, events: null, ...options });
  t.after(async () => {
    mcp.close();
    await new Promise(resolve => server.close(resolve));
  });
  return url;
}

function rpcClient(url, authorization = control) {
  let id = 0;
  return (method, params) => new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(authorization && { authorization }),
    } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, 200);
          const message = JSON.parse(text);
          assert.equal(message.error, undefined, text);
          resolve(message.result);
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
  });
}

async function assertHiddenPhoneCatalog(t, options) {
  const client = rpcClient(await startFixture(t, options));
  const listed = await client('tools/list', {});
  const fromList = enums(listed.tools);
  const guide = toolPayload(await client('tools/call', {
    name: 'ra_read', arguments: { action: 'describe', params: {} },
  }));
  assert.equal(phoneCount(fromList), 0);
  assert.deepEqual([fromList.ra_read.length, fromList.ra_control.length], [16, 16]);
  assert.equal(guide.catalog.action_catalog_sha256, listed._meta[DISCOVERY_META].action_catalog_sha256);
  for (const row of guide.quick_start)
    assert(fromList[row.tool].includes(row.action), row.action);
  assert.equal(toolPayload(await client('tools/call', {
    name: 'ra_read', arguments: { action: 'describe', params: { action: 'list_phones', detail: true } },
  })).error, 'unknown_action');
}

test('omitted, false and invalid phone settings keep tools/list and describe consistent', async t => {
  await assertHiddenPhoneCatalog(t);
  for (const phones of [false, 'true']) {
    const phoneEnabled = configuredMcpPhones({ mcp: { phones } }, () => {});
    await assertHiddenPhoneCatalog(t, { phoneEnabled });
  }
});

test('enabled phones stay on the same scopes and the same describe catalog', async t => {
  const phoneEnabled = configuredMcpPhones({ mcp: { phones: true } });
  const url = await startFixture(t, { phoneEnabled });
  const client = rpcClient(url);
  const readonly = rpcClient(url, read);
  const listed = await client('tools/list', {});
  const fromList = enums(listed.tools);
  assert.equal(phoneCount(fromList), 8);
  assert.deepEqual((await readonly('tools/list', {})).tools.map(tool => tool.name), ['ra_read']);
  const guide = toolPayload(await client('tools/call', {
    name: 'ra_read', arguments: { action: 'describe', params: { action: 'phone_observe', detail: true } },
  }));
  assert.equal(guide.action, 'phone_observe');
  assert.equal(guide.catalog.action_catalog_sha256, listed._meta[DISCOVERY_META].action_catalog_sha256);
  const denied = await readonly('tools/call', {
    name: 'ra_control', arguments: { action: 'phone_act', params: { phone_id: '1234abcd', steps: [{ action: 'home' }] } },
  });
  assert.equal(denied.isError, true);
  assert.match(JSON.stringify(denied._meta), /insufficient_scope/);
});
