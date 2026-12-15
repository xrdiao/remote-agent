import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ui } from './computer-use-client.mjs';

const {screen} = await ui({view:'active',image:'auto',wait_for:'Enter note'},false,false);
assert.ok(screen.width > 80 && screen.height > 40);
const entry = screen.elements.find(e=>e.editable);
assert.ok(entry?.ref);
const params = {view_id:screen.view_id,image:false,client_request_id:randomUUID(),steps:[
  {action:'fill',ref:entry.ref,text:'RD 中文'},
  {action:'key',key:'enter'},
]};
const result = await ui(params,true,false);
assert.equal(result.result.completed,2,JSON.stringify(result));
assert.equal(result.result.keyboard,'sent_unverified');
