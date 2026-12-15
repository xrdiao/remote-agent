import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { ui } from './computer-use-client.mjs';

const home = process.env.HOME;
const first = await ui({view:'active', windows:true, wait_for:'Inbox',image:'auto'},false,false);
const journal = first.screen.windows.find(w => w.title==='RD Journal');
assert.ok(journal);
const run = (screen,steps,extra={},jpeg=false) => ui({view_id:screen.view_id, client_request_id:randomUUID(),
  image:'auto', steps, ...extra},true,jpeg);
const activate = name => ({action:'activate',name});
const expect = title => ({action:'wait_window',title});
const pinned = s => s.elements.find(e=>e.name==='Pin draft').checked;
assert.equal(pinned(first.screen),false);
const checked = await run(first.screen,[activate('Pin draft')]);
assert.equal(pinned(checked.screen),true,JSON.stringify(checked));
const missing = await run(checked.screen,[{action:'focus_window',ref:'0'.repeat(16)},activate('Discard')],{},true);
assert.equal(missing.error,'computer_window_missing',JSON.stringify(missing));
assert.ok(missing.screen.windows.some(w=>w.title==='RD Journal'));

// Interrupt a pending batch from a different process, after the first action.
const partial = run(checked.screen,[activate('Pin draft'),{action:'wait',ms:650},activate('Discard')],{},true);
for(let i=0; i<90 && !existsSync(home+'/unpin');i++) await delay(20);
assert.ok(existsSync(home+'/unpin'));
execFileSync('xdotool',['mousemove','90','81']);
const interrupted = await partial;
assert.equal(interrupted.error,'computer_user_interrupted',JSON.stringify(interrupted));
assert.equal(interrupted.result.completed,1);
assert.equal(pinned(interrupted.screen),false);
assert.equal(existsSync(home+'/discarded'),false);

// With no explicit target, return the delayed dialog instead of the old form.
const auto = await run(interrupted.screen,[activate('Rename')]);
assert.equal(auto.screen.window_title,'Rename draft',JSON.stringify(auto));
const wrong = await run(auto.screen,[{action:'wait_window',title:'Wrong window',timeout_ms:110},
  {action:'type',text:'never send'}],{},true);
assert.equal(wrong.error,'computer_window_timeout',JSON.stringify(wrong));
assert.equal(wrong.screen.window_title,'Rename draft');
assert.equal(wrong.result.completed,0);
const back = await run(wrong.screen,[{action:'fill',name:'New title',text:'First'},activate('Apply'),expect('RD desk')]);
assert.equal(back.screen.window_title,'RD desk');
assert.equal(readFileSync(home+'/saved','utf8'),'First');
const rename = await run(back.screen, [activate('Rename'),expect('Rename draft'),
  {action:'fill',name:'New title',text:'周一'},activate('Apply'),expect('RD desk')],{wait_for:'Saved 周一'});
assert.equal(rename.state,'SUCCEEDED');
assert.equal(rename.screen.wait,'matched');
assert.equal(readFileSync(home+'/saved','utf8'),'周一');
const other = await run(rename.screen,[{action:'focus_window',ref:journal.ref}],{wait_for:'Journal entry'});
assert.equal(other.screen.window_title,'RD Journal');
const entry=other.screen.elements.find(e=>e.editable);
const keepOpen=await run(other.screen,[{action:'key',key:'tab'}, {action:'wait_closed',timeout_ms:100}],{},true);
assert.equal(keepOpen.error,'computer_window_still_open');
assert.equal(keepOpen.result.completed,1);
const request = {view_id:keepOpen.screen.view_id,client_request_id:randomUUID(),image:'auto',steps:[
  {action:'fill',ref:entry.ref,text:'周一'},{action:'activate',name:'OK'},{action:'wait_closed'},
]};
const finish=await ui(request,true,false);
const replay=await ui(request,true,false);
assert.equal(replay.operation_id,finish.operation_id);
assert.equal(replay.next_call,undefined);
assert.equal(finish.result.window_closed,true);
assert.equal(readFileSync(home+'/receipt','utf8').trim(),'周一');
assert.equal(existsSync(home+'/discarded'),false);
console.log('Window switching, delayed dialogs, pointer interruption and close replay passed');
