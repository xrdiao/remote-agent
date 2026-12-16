import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createScheduler} from '../../server/hub/scheduler.mjs';
import {openHubStore} from '../../server/hub/storage.mjs';
import {createHubEventBus} from '../../server/hub/events.mjs';
import {hubKeyPair,hubPacket} from '../../server/hub/protocol.mjs';
import {enrollFixture} from './fixtures/hub-enrollment.mjs';

const target='aaaaaaaaaaaaaaaa';
const access={device:{id:'scheduler-test'},client:'client'};
const job=id=>({id,target,action:'run_command',params:{cwd:'.',command:'echo '+id}});
const opts={authorized:()=>true};
async function fixture(t,handler) {
  const dir=fs.mkdtempSync(path.join(os.homedir(),'schedules-'));
  let store=openHubStore(dir,{initialize:true}), engine, events, denied;
  await enrollFixture(store,'node',target,{alias:'worker',inbound:'control'},{key:hubKeyPair().publicKey,label:'worker'});
  const start=async()=>{
    events=createHubEventBus({journal:store.controlState});
    engine=createScheduler({store,events,authority:{subjectFor:a=>a,check:()=>denied},
      invoke:async(a,n,e)=>hubPacket(await handler(e)),stable:x=>x,validate:()=>undefined});
    await engine.ready;
  };
  const close=async()=>{await engine.close();await store.close();};
  await start();
  t.after(async()=>{await close();fs.rmSync(dir,{recursive:true,force:true});});
  const read=id=>engine.handle(access,'schedule_status',{schedule_id:id,detail:true},opts);
  return {
    start:params=>engine.handle(access,'submit_schedule',{client_request_id:'batch',...params},opts),
    change:(id,op,extra={})=>engine.handle(access,'manage_schedule',{schedule_id:id,op,client_request_id:op,...extra},opts),
    restart:async()=>{await close();store=openHubStore(dir);await start();},
    deny:value=>{denied=value;},
    read, events:()=>events,
    other:id=>engine.handle({...access,client:'other'},'schedule_status',{schedule_id:id},opts),
    async wait(id,status) {
      for(let i=0;i<150;i++){
        const view=await read(id);
        if(view.status===status)return view;
        await delay(20);
      }
      assert.fail(JSON.stringify(await read(id)));
    },
  };
}
test('restart reconciles UNKNOWN with the same operation and never repeats a launch',async t=>{
  const calls=[];
  let available=false;
  const f=await fixture(t,({action,params})=>{
    calls.push(action);
    if(action==='run_command')return {state:'UNKNOWN',operation_id:'op'};
    assert.equal(params.operation_id,'op');
    return available?{state:'SUCCEEDED',result:{exit_code:0}}:{state:'UNKNOWN'};
  });
  const input={jobs:[job('a')]};
  const {schedule_id:id}=await f.start(input);
  const blocked=await f.wait(id,'blocked');
  assert.equal(blocked.host_subscription.triggers[0].params.schedule_id,id);
  assert.equal(blocked.next_call,undefined);
  assert.equal(blocked.attention.operation_id,'op');
  assert.equal((await f.other(id)).error,'schedule_not_found');
  assert.equal((await f.start({jobs:[job('b')]})).error,'operation_id_conflict');
  available=true;
  await f.restart();
  await f.wait(id,'completed');
  await f.restart();
  assert.equal((await f.start(input)).status,'completed');
  assert.equal(calls.filter(x=>x==='run_command').length,1);
  const events=(await f.events().replay(0)).events;
  assert.deepEqual(events.map(e=>e.data.name),['schedule.blocked','schedule.completed']);
});
test('resource admission, pause, resize and live permissions survive restart',async t=>{
  let free=1, launches=0;
  const f=await fixture(t,({action})=>{
    if(action==='get_host_resources')return {hardware:{memory:{available_bytes:free},cpu:{utilization_pct:10}}};
    launches++;return {state:'SUCCEEDED',result:{exit_code:0}};
  });
  const {schedule_id:id}=await f.start({jobs:[job('a'),job('b')],resources:{target,min_available_mib:100}});
  assert.equal((await f.wait(id,'blocked')).reason,'memory_capacity');
  await f.change(id,'pause'); free=1e10;
  await f.restart();
  assert.equal((await f.read(id)).status,'paused');
  f.deny('scope_required');
  await f.change(id,'resume');
  await f.wait(id,'blocked');
  assert.equal(launches,0);
  f.deny(undefined);
  await f.change(id,'resize',{concurrency:2});
  await f.wait(id,'completed');
  assert.equal(launches,2);
});
test('failed dependencies skip only their descendants and native events refill slots',async t=>{
  let finished=false;
  const f=await fixture(t,({action})=>{
    if(action==='submit_task')return {state:'ACCEPTED',task_id:'work'};
    if(action==='get_task')return {state:finished?'COMPLETED':'RUNNING'};
    return {state:'SUCCEEDED',result:{exit_code:4}};
  });
  const {schedule_id:id}=await f.start({jobs:[job('fail'),{...job('skip'),after:['fail']},
    {...job('native'),action:'submit_task'}]});
  for(let n=0;n<80&&!(await f.read(id)).jobs[2].task_id;n++)await delay(10);
  finished=true;
  await f.events().push(target,'task_event',{task_id:'work',name:'task.completed'});
  assert.deepEqual((await f.wait(id,'failed')).jobs.map(j=>j.state),['failed','skipped','completed']);
});

test('120 independent jobs refill up to the configured cap with zero controller reads',async t=>{
  const requests=new Set();
  let active=0,peak=0;
  const f=await fixture(t,async({params})=>{
    assert.ok(!requests.has(params.client_request_id));
    requests.add(params.client_request_id);
    peak=Math.max(peak,++active);
    await delay(6);
    active--;
    return {state:'SUCCEEDED',result:{exit_code:0}};
  });
  const start=performance.now();
  const terminal=new Promise(resolve=>f.events().subscribe(e=>{if(e.data.name==='schedule.completed')resolve();}));
  const jobs=Array.from({length:120},(_,i)=>job('item-'+i));
  const {schedule_id:id}=await f.start({jobs,concurrency:3});
  let timer;
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('drain timeout')),8000);});
  try { await Promise.race([terminal,timeout]); } finally { clearTimeout(timer); }
  const row=await f.read(id);
  assert.equal(peak,3);
  assert.equal(row.counts.completed,120);
  assert.equal(requests.size,120);
  t.diagnostic(JSON.stringify({peak,requests:requests.size,elapsed_ms:Math.round(performance.now()-start)}));
});

test('stop closes the queue and never implicitly cancels a launched command',async t=>{
  let release;
  const gate=new Promise(r=>{release=r;});
  const calls=[];
  const f=await fixture(t,async({params})=>{
    calls.push(params.command);
    await gate;
    return {state:'SUCCEEDED',result:{exit_code:0}};
  });
  const {schedule_id:id}=await f.start({jobs:[job('first'),job('second')]});
  for(let n=0;n<100&&!calls.length;n++)await delay(5);
  const drained=await f.change(id,'stop');
  release();
  assert.equal(drained.status,'stopping');
  const row=await f.wait(id,'stopped');
  assert.deepEqual(row.jobs.map(j=>j.state),['completed','cancelled']);
  assert.deepEqual(calls,['echo first']);
});
