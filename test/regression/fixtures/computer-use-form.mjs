import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ui } from './computer-use-client.mjs';

const {screen} = await ui({view:'active',image:'auto',wait_for:'Ready'},false,false);
const note = screen.elements.find(e=>e.name==='Note' && e.editable);
assert.ok(note?.ref);
const ordinary = process.env.RD_FORM_MODE==='--chrome-window';
if (ordinary) assert.ok(screen.elements.some(e=>e.role==='page tab'));
const value = ordinary ? 'RallyDeck 你好!' : 'Example 测试';

// Exercise both replacement and insertion on an IME-sensitive string.
const typed = await ui({view_id:screen.view_id,image:false,client_request_id:randomUUID(),steps:[
  {action:'fill',name:'Note',text:'abc123'},
  {action:'type',text:'中文AbC123'},
],wait_for:'Direct input verified',wait_ms:1500},true,false);
assert.equal(typed.screen?.wait,'matched',JSON.stringify(typed));
assert.equal(typed.result.text_verified,true);
assert.equal(typed.result.keyboard,undefined);

const params = {view_id:screen.view_id,image:'auto',client_request_id:randomUUID(),steps:[
  {action:'fill',name:'Note',text:value},
  {action:'activate',name:'Save draft'},
  {action:'activate',name:'Open draft',timeout_ms:2000},
],wait_for:'Opened '+value};
const done = await ui(params,true,false);
assert.equal(done.screen.wait,'matched');
assert.equal(done.result.completed,3);
assert.equal((await ui(params,true,false)).operation_id,done.operation_id);
const clipped = await ui({view_id:done.screen.view_id,image:'auto',client_request_id:randomUUID(),
  steps:[{action:'fill',ref:done.screen.elements.find(e=>e.name==='Note').ref,text:'Too long'},{action:'activate',name:'Close draft'}]},true,true);
assert.equal(clipped.state,'UNKNOWN',JSON.stringify(clipped));
assert.equal(clipped.error,'computer_fill_unconfirmed');
assert.equal(clipped.result.completed,0);
const after = await ui({view:'active',image:'auto'},false,false);
assert.ok(after.screen.elements.some(e=>e.name==='Opened '+value));
console.log('Chrome multi-step form, replay and truncation passed');
