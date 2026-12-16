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

const pixels = await ui({view:'active',image:'base64',max_edge:320},false,false);
assert.equal(pixels.image_mime,'image/jpeg');
assert.ok(Buffer.from(pixels.image_base64,'base64').subarray(0,3).equals(Buffer.from([255,216,255])));
const save = screen.elements.find(e=>e.name==='Save draft');
assert.ok(save.ref);
const params = {view_id:screen.view_id,image:'auto',client_request_id:randomUUID(),steps:[
  {action:'fill',name:'Note',text:value},
  {action:'activate',...(ordinary ? {name:'Save draft'} : {ref:save.ref})},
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
if (!ordinary) {
  const canvas = await ui({view_id:after.screen.view_id,steps:[{action:'activate',name:'Close draft'}],
    client_request_id:randomUUID(),wait_for:'Start',image:'auto'},true,true);
  assert.ok(['canvas','sparse_web'].includes(canvas.screen.visual_content));
  assert.equal(canvas.image_transport,'attachment');
  const game = await ui({view:'active',image:'auto'},false,true);
  assert.ok(['canvas','sparse_web'].includes(game.screen.visual_content));
  const tiles = await ui({view_id:game.screen.view_id,steps:[{action:'activate',name:'Start'}],
    client_request_id:randomUUID(),wait_for:'Tile 44',image:'base64'},true,false);
  assert.equal(tiles.screen.elements.length,32);
  assert.equal(tiles.screen.remaining_observed,13);
  assert.match(tiles.screen.elements_hint,/region/);
  assert.ok(tiles.image_base64.startsWith('/9j/'));
  const noPixels = await ui({view:'active',image:'false'},false,false);
  assert.equal(noPixels.image_base64,undefined);
  await ui({view:'active',image:'true'},false,true);
}
console.log('Chrome form, ref drift, Canvas auto image, text transport and truncation passed');
