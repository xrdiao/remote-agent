import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ui } from './computer-use-client.mjs';

const {screen} = await ui({view:'active',image:'auto',wait_for:'Enter note'},false,false);
assert.ok(screen.width > 80 && screen.height > 40);
const entry = screen.elements.find(e=>e.editable);
assert.ok(entry?.ref);
const scaled = process.env.RD_DIALOG_MODE==='--dialog-scale';
const insert = scaled || process.env.RD_DIALOG_MODE==='--dialog-type';
if (scaled) {
  assert.ok(screen.width > 300 && screen.height > 150);
  assert.ok(Math.abs(entry.x-screen.width/2)<10,JSON.stringify(entry));
}
const params = {view_id:screen.view_id,image:false,client_request_id:randomUUID(),steps:[
  ...(insert ? [{action:'click',x:entry.x,y:entry.y},{action:'type',text:'abc123中文'}]
    : [{action:'fill',ref:entry.ref,text:'RD 中文'}]),
  {action:'key',key:'enter'},
  {action:'wait_closed'},
]};
const result = await ui(params,true,false);
assert.equal(result.result.completed,params.steps.length,JSON.stringify(result));
assert.equal(result.result.window_closed,true);
assert.equal(result.result.keyboard,'sent_unverified');
assert.equal(result.result.text_verified, insert ? true : undefined);
