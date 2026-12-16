import assert from 'node:assert/strict';
import test from 'node:test';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { addDevice } from '../../lib/auth.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { definitionForAction, checkArgs } from '../../server/integrations/ra-mcp/schemas.mjs';
import { dispatchCompact } from '../../server/integrations/ra-mcp/compact.mjs';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);
if (process.platform !== 'linux') process.env.RD_COMPUTER_PYTHON = homedir()+'/missing-python';
delete process.env.DISPLAY;
delete process.env.WAYLAND_DISPLAY;
process.env.XDG_SESSION_TYPE='x11';
const { device } = addDevice('desktop fixture');
const view_id = '800-'+'a'.repeat(32);
const read = (params,scope='ra:read') => dispatchCompact({device,scope,client:'desktop'},'ra_read',
  {action:'computer_observe',params},{}).then(toolPayload);
const click = {action:'click',x:42,y:16};

test('desktop schema validates complete steps and the aggregate budget', () => {
  const validate = steps => checkArgs(definitionForAction('computer_act'),{view_id,steps,operation_id:randomUUID()});
  const hold = {action:'hold',key:'up+right',duration_ms:350};
  validate([hold]);
  for (const steps of [[{...hold,key:'a+A'}],[{...hold,key:'up++right'}],[{...hold,duration_ms:0}],
    [{...hold,duration_ms:5001}],[{action:'hold',key:'left'}],[hold,{...hold,duration_ms:4700}]])
    assert.throws(()=>validate(steps), /invalid_steps/);
  validate([click,{action:'activate',ref:'0'.repeat(16)},{action:'move',x:0,y:1},{action:'drag',x:4,y:5,to_x:6,to_y:7},
    {action:'key',key:'ctrl+a'},{action:'type',text:'hello'},{action:'wait',ms:1},
    {action:'scroll',x:10,y:9,direction:'down',ticks:3}]);
  for (const steps of [[],[null],[{action:'activate',ref:'bad'}],[{...click,x:-1}],[{...click,y:1.5}],[{...click,count:4}],
    [{...click,text:'oops'}], [click,{action:'click',x:4}],Array(17).fill(click),
    Array(3).fill({action:'wait',ms:1800}),Array(2).fill({action:'type',text:'a'.repeat(1025)})])
    assert.throws(()=>validate(steps), e=>e.message==='invalid_steps' && e.diagnostic.field.startsWith('steps'));
});

test('read-only access can probe support but cannot capture the screen', async () => {
  assert.equal((await read({})).error,'write_scope_required');
  const status = await read({view:'status'});
  assert.equal(status.available,false,JSON.stringify(status));
  assert.equal(status.input,false);
  assert.equal(status.image,undefined);
  if (process.platform === 'linux') {
    assert.equal(status.reason,'computer_no_display');
    process.env.XDG_SESSION_TYPE='wayland';
    assert.equal((await read({},'ra:read ra:control')).error,'computer_wayland');
  }
});


test('unsupported desktop helpers and revoked callers cannot produce input', async () => {
  const { computerUse } = await import('../../server/visual/computer.mjs');
  const args = {view_id,steps:[click]};
  await assert.rejects(computerUse(device,args,{authorized:()=>false}), /device_pairing_revoked/);
  const saved = process.env.RD_COMPUTER_PYTHON;
  try {
    process.env.RD_COMPUTER_PYTHON = homedir()+'/missing-python';
    const status = await read({view:'status'});
    assert.equal(status.available,false);
    if (['linux','win32'].includes(process.platform)) assert.equal(status.reason,'computer_backend_missing');
  } finally {
    if (saved === undefined) delete process.env.RD_COMPUTER_PYTHON;
    else process.env.RD_COMPUTER_PYTHON = saved;
  }
});


test('window and region coordinates, element refs and bounded waits share the public contract', () => {
  const observe = args => checkArgs(definitionForAction('computer_observe'),args);
  const region = {x:0,y:1,width:40,height:50};
  observe({view:'active',region,wait_for:'Ready',image:false,elements:true,wait_ms:1000});
  for (const bad of [null,{},[],{...region,y:-1},{...region,width:0},{...region,key:'x'}])
    assert.throws(()=>observe({region:bad}),/invalid_region/);
  assert.throws(()=>observe({wait_ms:5001}),/invalid_wait_ms/);
  assert.throws(()=>observe({wait_for:''}),/invalid_wait_for/);
  checkArgs(definitionForAction('computer_act'),{view_id:'800ar0_1_40_50-'+'b'.repeat(32),
    steps:[click],wait_for:'Saved',wait_ms:2000,operation_id:randomUUID()});
});

test('window steps bind names and never reuse stale coordinates or control refs', () => {
  const validate = steps => checkArgs(definitionForAction('computer_act'),{view_id,steps,operation_id:randomUUID()});
  const select = {action:'focus_window',ref:'1'.repeat(16)};
  const dialog = {action:'wait_window',title:'Save'};
  const close = {action:'wait_closed'};
  const enter = {action:'key',key:'enter'};
  checkArgs(definitionForAction('computer_observe'),{windows:true,view:'active'});
  validate([select,{action:'fill',text:'Hello'},enter,close]);
  validate([click,dialog,{action:'activate',name:'Apply'},close]);
  for (const steps of [[select,click],[dialog,{action:'fill',ref:select.ref,text:'Hi'}],
    [close],[enter,close,enter],[{action:'wait_window',title:''}],[{...select,ref:'abc'}],
    [select,dialog,dialog,enter,close],[{action:'wait',ms:10},close]])
    assert.throws(()=>validate(steps),/invalid_steps/);
});

test('adaptive observations and named steps have exact selectors and bounded waits', () => {
  const observe = args => checkArgs(definitionForAction('computer_observe'),args);
  const validate = steps => checkArgs(definitionForAction('computer_act'),
    {view_id,steps,image:'auto',operation_id:randomUUID()});
  observe({image:'auto'});
  for (const image of [true,false,'true','false','base64']) observe({image});
  for (const image of [1,0,'yes','jpeg',null]) assert.throws(()=>observe({image}),/invalid_image/);
  validate([{action:'fill',ref:'0'.repeat(16),text:'Hello'}]);
  validate([{action:'fill',name:'Note',text:'New'},{action:'activate',name:'Save',role:'push button'},
    {action:'activate',name:'Open',timeout_ms:1500}]);
  for (const steps of [[{action:'fill',ref:'0'.repeat(16),name:'Note',text:'Hello'}],
    [{action:'fill',ref:'bad',text:'Hello'}],[{action:'fill',name:'Note'}],[{action:'activate',role:'text'}],
    [{action:'activate',name:'Save',ref:'a'.repeat(16)}],[{action:'activate',name:'Save',timeout_ms:-1}],
    [{action:'activate',name:'Save',timeout_ms:4800},{action:'wait',ms:201}]])
    assert.throws(()=>validate(steps),/invalid_steps/);
});
