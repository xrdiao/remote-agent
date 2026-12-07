import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { dispatchSeatKey } from '../../server/agent/dispatch-policy.mjs';
import { connectKernel } from '../../server/kernel/ipc.mjs';
import { createDispatchSeats } from '../../server/kernel/dispatch-seats.mjs';
import { stableShadowDiff } from '../../server/kernel/ledger-inventory.mjs';
import { commitGate, diskRecord, pathFor } from '../../server/kernel/ledger-owners.mjs';

const home = process.env.RA_MCP_TEST_ROOT;
assert.equal(home, process.env.HOME);
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const app = 'opencode', device='fixture-device', generation=id(1);
const authorization = action => ({ principal_id:'local-relay',device_id:device,computer_id:'fixture-host',action,authorization_ref:'kernel-dispatch' });
const report = (clock, revision, extra={}) => ({ authority:authorization('capacity_report'),version:1,app,source:'relay',
  source_generation:generation,revision,observed_at:clock,holders:[],waiters:[],complete:true,...extra });
const reserve = task => ({authority:authorization('dispatch_claim'),app,source:'mcp',action:'reserve',waiter_id:id(task),client_request_id:id(task)});

test('kernel grants one seat per native session and respects observed cross-source queue order', () => {
  const rows=new Map([[id(2),{app,device,owner:'kernel',state:'QUEUED',task_id:id(2)}],
    [id(3),{app,device,owner:'kernel',state:'QUEUED',task_id:id(3)}]]);
  let at=20000;
  const seats=createDispatchSeats({capacityRows:()=>[],readTask:key=>rows.get(key),limitFor:()=>2,now:()=>at});
  assert.equal(seats.claim(reserve(2)).reason,'dispatch_capacity_unconfirmed');
  const shared={claim_id:'native-seat',seat_key:'shared-session',owner_device_id:device,basis:'pwa',observed_at:at,expires_at:at+5000};
  const waiting={source:'fusion',id:id(4),owner_device_id:device,order:4};
  const first=report(at,1,{holders:[shared,{...shared,basis:'driver'}],waiters:[waiting]});
  assert.equal(seats.report(first).capacity.in_use,1);
  assert.equal(seats.report(first).recorded,false);
  assert.throws(()=>seats.report({...first,holders:[]}),/capacity_report_conflict/);
  assert.equal(seats.claim(reserve(2)).reason,'dispatch_queue_pending');
  const own={source:'mcp',id:id(2),owner_device_id:device,order:6};
  seats.report(report(at,2,{holders:[shared],waiters:[own]}));
  const saved=seats.claim(reserve(2));
  assert.equal(saved.admitted,true);
  assert.equal(seats.claim(reserve(2)).claim_id,saved.claim_id);
  assert.equal(seats.claim(reserve(3)).reason,'dispatch_capacity_full');
  assert.throws(()=>seats.assertStart({...rows.get(id(2)),dispatch_boundary:{claim_id:'different'}}),/dispatch_claim_required/);
  seats.assertStart({...rows.get(id(2)),dispatch_boundary:{claim_id:saved.claim_id}});
  at+=4100;
  assert.throws(()=>seats.assertStart({...rows.get(id(2)),dispatch_boundary:{claim_id:saved.claim_id}}),/dispatch_claim_required/);
  seats.report(report(at,1,{source_generation:id(15),complete:false}));
  assert.throws(()=>seats.report(report(at,3)),/capacity_report_stale/);
  assert.equal(seats.claim(reserve(3)).reason,'dispatch_capacity_unconfirmed');
});

test('managed sources share admission and cannot reserve an already occupied conversation', () => {
  const at=20000, binding={threadId:'fixture-native-thread'};
  const row={app,device,owner:'kernel',state:'QUEUED',task_id:id(2),thread_id:binding.threadId};
  const seats=createDispatchSeats({capacityRows:()=>[],readTask:key=>key===row.task_id ? row : null,limitFor:()=>2,now:()=>at});
  const external={source:'claude-next-turn',id:id(8),owner_device_id:device,order:1};
  const own={source:'mcp',id:id(2),owner_device_id:device,order:2};
  const externalClaim={...reserve(8),source:external.source,seat_key:dispatchSeatKey(app,binding,external.source)};
  seats.report(report(at,1,{waiters:[external,own]}));
  assert.equal(seats.claim(reserve(2)).reason,'dispatch_queue_pending');
  const reservation=seats.claim(externalClaim);
  assert.equal(reservation.admitted,true);
  assert.equal(reservation.capacity.in_use,1);
  assert.equal(seats.claim({...externalClaim,action:'release',source:'mcp',claim_id:reservation.claim_id}).admitted,false);
  seats.report(report(at,2,{waiters:[own],holders:[{claim_id:id(8),seat_key:externalClaim.seat_key,
    owner_device_id:device,basis:external.source,observed_at:at,expires_at:at+5000}]}));
  assert.equal(seats.claim({...externalClaim,action:'release',claim_id:reservation.claim_id}).admitted,true);
  assert.equal(seats.claim(reserve(2)).reason,'session_busy_or_waiting');
  assert.equal(seats.claim({...reserve(9),source:'native-peer'}).reason,'dispatch_queue_pending');
  seats.report(report(at,3));
  assert.equal(seats.claim({...reserve(9),source:'native-peer'}).admitted,true);
  assert.equal(seats.claim(reserve(2)).admitted,true);
});

test('B3 IPC rejects an unclaimed start and a claim from a dead kernel; three seats drain in order', async () => {
  const fixture=fs.mkdtempSync('/tmp/ra-kernel-b3-seats-'), socketPath=path.join(fixture,'kernel.sock');
  const env={...process.env,RA_KERNEL_SOCKET:socketPath,RA_KERNEL_B2:'1'};
  commitGate({mode:'kernel',storage_generation:id(50),boot_generation:generation});
  let kernel,client;
  async function start(){
    kernel=spawn(process.execPath,[path.join(process.env.CANDIDATE,'server/kernel/index.mjs')],{
      env,stdio:['ignore','ignore','inherit']});
    const deadline=Date.now()+6000;
    while(Date.now()<deadline){
      try {client=await connectKernel({socketPath});return;}
      catch(error){if(!['ENOENT','ECONNREFUSED'].includes(error.code))throw error;await delay(10);}
    }
    throw Error('kernel did not start');
  }
  async function stop(signal){
    client?.close();
    if(!kernel || kernel.exitCode!==null||kernel.signalCode!==null)return;
    const exited=once(kernel,'exit',{signal:AbortSignal.timeout(4000)});
    kernel.kill(signal);
    await exited;
  }
  const write=(kind,id,row,create=false)=>client.request('ledger_write',{kind,id,row,
    create,creates_task:create,expected_revision:create?undefined:diskRecord(pathFor(kind,id))?.revision});
  const capacity=async (revision,n)=>client.request('capacity_report',report(Date.now(),revision,
    {waiters:[{source:'mcp',id:id(n),owner_device_id:device,order:Date.now()}]}));
  const taskRow=n=>({owner:'kernel',task_id:id(n),device,app,project:home,prompt:'test',created:Date.now(),updated:Date.now(),
    state:'QUEUED',operation_id:id(n+100),operation_input_sha256:'a'.repeat(64),session_policy:'new'});
  const startRow=(row,claim_id)=>({...row,state:'STARTING',dispatch_boundary:{phase:'preflight',at:Date.now(),claim_id}});
  try{
    await start();
    for(let n=2;n<=5;n++){
      const row=taskRow(n);
      await write('operation',row.operation_id,{id:row.operation_id,owner:'kernel',device,name:'submit_task',task_id:row.task_id,
        hash:row.operation_input_sha256,state:'STARTED'},true);
      await write('task',row.task_id,row,true);
    }
    const first=diskRecord(pathFor('task',id(2))).row;
    await assert.rejects(write('task',first.task_id,startRow(first,id(99))),/dispatch_claim_required/);
    await capacity(1,2);
    const stale=await client.request('dispatch_claim',reserve(2)), firstBoot=client.hello.boot_generation;
    assert.equal(stale.admitted,true);
    await stop('SIGKILL');
    await start();
    assert.notEqual(client.hello.boot_generation,firstBoot);
    await assert.rejects(write('task',first.task_id,startRow(first,stale.claim_id)),/dispatch_claim_required/);
    for(let n=2;n<=4;n++){
      await capacity(n,n);
      const result=await client.request('dispatch_claim',reserve(n));
      assert.equal(result.admitted,true);
      const row=diskRecord(pathFor('task',id(n))).row;
      await write('task',row.task_id,startRow(row,result.claim_id));
    }
    await capacity(5,5);
    assert.equal((await client.request('dispatch_claim',reserve(5))).reason,'dispatch_capacity_full');
    const current=diskRecord(pathFor('task',id(2))).row;
    await write('task',current.task_id,{...current,state:'CANCELLED'});
    assert.equal((await client.request('dispatch_claim',reserve(5))).admitted,true);
  } finally {
    await stop('SIGTERM');
    fs.rmSync(fixture,{recursive:true,force:true});
  }
});

test('shadow comparison retries a task changing between samples and preserves stable discrepancies', async () => {
  const running={entries:[{kind:'task',id:id(9),state:'RUNNING',occupies:true}],issues:{},revision:'before'};
  const done={entries:[{kind:'task',id:id(9),state:'COMPLETED',occupies:false}],issues:{},revision:'after'};
  let reads=0;
  const result=await stableShadowDiff(async()=>++reads===1?running:done,async()=>done,()=>[]);
  assert.equal(reads,4);
  assert.deepEqual(result.differences,[]);
  const stable=await stableShadowDiff(async()=>running,async()=>done,()=>[{taskId:id(9),occupies:true}]);
  assert(stable.differences.some(item=>item.id==='task:'+id(9)));
  let index=0;
  await assert.rejects(stableShadowDiff(async()=>++index%2?running:done,async()=>done,()=>[],2),/shadow_snapshot_unstable/);
});
