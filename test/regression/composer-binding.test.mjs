import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const source = fs.readFileSync(new URL('../../server/drivers/codex/window/page/chat-codex-dispatch.js', import.meta.url), 'utf8');
const thread = '01234567-1111-2222-3333-444444444444';
const local = 'client-new-thread:12345678-1111-2222-3333-444444444444';
const unrelated = 'client-new-thread:87654321-1111-2222-3333-444444444444';
const clientId = 'authenticated-client-id';
const request = 'original-operation-id';

async function submit({ callbackThread = local, ownerThread = thread, ownerAlias = local,
  duplicate = false, switchScope = false, switchController = false, visible = thread, follow = '', track = true,
  existingReceipt, turn = 'turn-active', activeTurn = 'turn-active', expectSubmitted = true } = {}) {
  const node = {token:{__scopeBrand:'ComposerScope'}, value:{kind:'local', conversationId:ownerThread, clientThreadId:ownerAlias}};
  const scopes = new Map([['active', node]]);
  if (duplicate) scopes.set('duplicate', { ...node });
  const controller = {getText: () => 'test'};
  const storage = new Map();
  if (existingReceipt) storage.set('remote-agent:codex-dispatch:'+JSON.stringify([thread, request]), existingReceipt);
  const window = {};
  const defaultView = {
    dispatchEvent() {}, Event: class {},
    sessionStorage:{getItem: key => storage.get(key) || null, setItem:(key,value) => storage.set(key,value)},
  };
  let invocations = 0, accepted = false, passedFollow;
  const native = async options => {
    invocations++;
    passedFollow = options?.followUpSubmitAction;
    if (switchScope) scopes.set('active', { ...node });
    if (switchController) props[0].composerController = { ...controller };
    options?.ownMessageTiming?.bind(clientId, callbackThread);
    accepted = true;
    options?.onSubmitted?.();
  };
  const handler = event => native({event});
  const props = [{conversationId:thread, handleSubmit:handler, submitDisabled:false, composerController:controller}, {value:scopes}];
  const realm = vm.createContext({window, doc:{defaultView}, codexPromptEl:()=>({}), codexComposerProps:()=>props,
    codexComposerThread:()=>thread, codexReceiptState:()=>({entries:[{turnId:activeTurn}],scopes:[]}), codexStoredTurn:entry=>entry?.turnId===activeTurn?{status:'inProgress'}:null, codexVisibleThread:()=>visible,
    codexFibers:()=>[{updateQueue:{memoCache:{data:[[native,handler]]}}}]});
  const entry = vm.runInContext(source+'\n({submitCodexMessage,codexDispatchClientId})', realm);
  assert.equal(await entry.submitCodexMessage(follow, true, request, thread, track, turn), expectSubmitted);
  await Promise.all(window.__remoteAgentCodexSubmissions || []);
  return {invocations,accepted,passedFollow,receipt:entry.codexDispatchClientId(thread,request),
    aliasReceipt:entry.codexDispatchClientId(local,request), errors:window.__remoteAgentSubmitErrors};
}

test('canonical thread binds once without needing the local owner', async () => {
  const value=await submit({callbackThread:thread,ownerThread:'unrelated'});
  assert.equal(value.invocations,1);
  assert.equal(value.receipt,clientId);
  assert.equal(value.aliasReceipt,null);
});

test('only the exact mounted local ComposerScope maps its alias to the selected server thread', async () => {
  const value=await submit();
  assert.equal(value.invocations,1);
  assert.equal(value.accepted,true);
  assert.equal(value.receipt,clientId);
  assert.equal(value.aliasReceipt,null);
});

for (const [reason, options] of Object.entries({
  'foreign alias':{callbackThread:unrelated}, 'foreign owner':{ownerThread:unrelated},
  'duplicate owner':{duplicate:true}, 'scope replaced':{switchScope:true},
  'composer replaced':{switchController:true}, 'thread selection changed':{visible:unrelated},
})) test(`refuses ${reason} without a second invocation or a receipt`, async () => {
  const value=await submit(options);
  assert.equal(value.invocations,1);
  assert.equal(value.accepted,false);
  assert.equal(value.receipt,null);
  assert.equal(value.errors.length,1);
  assert.equal(value.errors[0].requestId,request);
});

test('a conflicting receipt is preserved', async () => {
  const value=await submit({existingReceipt:'different-client'});
  assert.equal(value.accepted,false);
  assert.equal(value.receipt,'different-client');
});

for (const follow of ['queue','steer']) test(`preserves explicit ${follow} with its tracked receipt`, async () => {
  const value=await submit({follow});
  assert.equal(value.invocations,1);
  assert.equal(value.passedFollow,follow);
  assert.equal(value.receipt,clientId);
});

// Steer is committed only against the native turn the caller observed (Codex three-points step).
test('steer against a turn that is no longer active is refused before any native call', async () => {
  const value=await submit({follow:'steer', turn:'turn-old', expectSubmitted:false});
  assert.equal(value.invocations,0);
});

test('ordinary UI handler remains available without client tracking', async () => {
  const value=await submit({track:false,duplicate:true});
  assert.equal(value.invocations,1);
  assert.equal(value.accepted,true);
  assert.equal(value.receipt,null);
});
