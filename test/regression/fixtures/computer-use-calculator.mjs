import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ui } from './computer-use-client.mjs';

const {screen} = await ui({view:'active',windows:true,image:'auto',wait_for:'×'},false,false);
const journal = screen.windows.find(w=>w.title==='RD Journal');
assert.ok(journal);
const equation = await ui({view_id:screen.view_id,client_request_id:randomUUID(),image:'auto',
  steps:['7','×','8','='].map(name=>({action:'activate',name})),wait_for:'56',wait_ms:1800},true,false);
assert.equal(equation.screen.wait,'matched');
const answer = equation.screen.elements.find(e=>e.role==='label' && e.name==='56');
assert.ok(answer);
const submit = await ui({view_id:equation.screen.view_id,client_request_id:randomUUID(),image:'auto',steps:[
  {action:'focus_window',ref:journal.ref},
  {action:'fill',text:'结果 '+answer.name,timeout_ms:1200},
  {action:'key',key:'enter'},
  {action:'wait_closed'},
]},true,false);
assert.equal(submit.result?.window_closed,true,JSON.stringify(submit));
assert.equal(readFileSync(process.env.HOME+'/receipt','utf8').trim(),'结果 56');
console.log('GNOME Calculator to Zenity verified from the application output');
