import { setTimeout as delay } from 'node:timers/promises';
import { isAbsolute, win32 } from 'node:path';
import { hubDigest } from './protocol.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { pumpRelay } from './schedule-relay.mjs';

const final = job => ['completed','failed','cancelled','skipped'].includes(job.state);
const retryable = new Set(['device_offline','target_offline','device_busy','timeout','kernel_unavailable','hub_offline']);
const hash = (...parts) => hubDigest(JSON.stringify(parts));
const request = (row,job,key) => 'schedule-'+hash(row.id,job.id,key);
const running = job => !!job.started && !final(job);
const status = row => row.status ?? (row.stopping ? 'stopping' : row.paused ? 'paused' :
  row.reason || row.jobs.some(j=>j.state==='blocked') ? 'blocked' : 'running');

function project(row,detail) {
  const counts = {};
  for (const j of row.jobs) counts[j.state] = (counts[j.state] || 0)+1;
  const state=status(row);
  const issue=row.jobs.find(j=>j.state==='blocked'||j.state==='failed');
  return {schedule_id:row.id,status:state,concurrency:row.concurrency,counts,updated:row.updated,
    ...(issue && {attention:{job_id:issue.id,target:issue.target,error:issue.error,
      operation_id:issue.operation_id,task_id:issue.task_id}}),
    ...(row.reason && {reason:row.reason}),
    ...(detail && {jobs:row.jobs.map(j=>({id:j.id,target:j.target,state:j.state,error:j.error,
      client_request_id:request(row,j,'launch'),operation_id:j.operation_id,task_id:j.task_id,
      queue_ms:(j.started??j.ended??Date.now())-row.created,
      ...(j.started && {elapsed_ms:(j.ended??Date.now())-j.started,dispatch_ms:j.dispatch_ms,
        calls:j.calls,call_ms:j.call_ms,exit_code:j.exit_code}),
      ...(j.relay_state && {relay:{files:j.relay_state.files,bytes:j.relay_state.bytes,
        transfer_ms:j.relay_state.transfer_ms,wait_ms:j.relay_state.wait_ms,done:j.relay_state.done}})}))}),
    ...(!row.status && {host_subscription:{tool:'subscribe_to_events',run_in_current_thread:true,
        triggers:[{event:'schedule.status',params:{target:row.jobs[0].target,schedule_id:row.id,replay:'retained'}}]},
      ...(['running','stopping'].includes(state) && {next_call:{name:'ra_read',arguments:{
        action:'schedule_status',params:{schedule_id:row.id,wait_ms:15000}}}}),
      terminal_subscription:{name:'ra_control',arguments:{action:'update_event_subscription',
        params:{op:'subscribe',task_id:row.id,replay:'retained',client_request_id:'watch-'+row.id}}}})};
}

// The Hub checkpoints only admission and relay progress. The original Relay
// receipts own every execution outcome, including interrupted submissions.
export function createScheduler({store,events,authority,invoke,validate,stable}) {
  const active = new Map(), timers = new Map(), working = new Set(), listeners = new Map();
  const stop = new AbortController();
  const {signal} = stop;
  const inflight = new Set();
  const accessFor = row => ({device:{id:row.owner},client:row.client,scope:'ra:read ra:control'});
  function check(row,id,scope='control',online=true) {
    const node = store.computer(id);
    if (!node || row.keys[id] !== hubDigest(node.public)) return 'target_identity_changed';
    return authority.check(authority.subjectFor(accessFor(row)),id,scope,{online,live:true});
  }
  function persist(row) {
    row.updated = Date.now();
    return store.scheduleSave(row).then(()=>{
      for (const wake of listeners.get(row.id)??[]) wake();
    });
  }
  function wake(row,ms=0) {
    if (signal.aborted || !active.has(row.id)) return;
    const prior=timers.get(row.id);
    if (prior?.due<=Date.now()+ms) return;
    clearTimeout(prior);
    const timer = setTimeout(()=>{
      timers.delete(row.id);
      if (working.has(row.id)) return wake(row,100);
      working.add(row.id);
      run(tick(row).finally(()=>working.delete(row.id)),row);
    },ms);
    timer.due=Date.now()+ms;
    timer.unref();
    timers.set(row.id,timer);
  }
  function run(promise,row) {
    inflight.add(promise);
    promise.catch(error=>{
      console.error('[schedule]',row.id,error.code??error.message);
      wake(row,2000);
    }).finally(()=>inflight.delete(promise));
  }
  function caller(row,j) {
    return async (target,action,params,key)=>{
      const write = ['submit_task','run_command','transfer_file','manage_transfer'].includes(action);
      const valid = ()=>!signal.aborted && !check(row,target,action==='get_host_resources'?'read':'control') &&
        (action!=='transfer_file'||!check(row,params.source_computer_id));
      const denied = check(row,target,action==='get_host_resources'?'read':'control');
      if (denied || !valid()) return {error:denied||'authorization_lost'};
      if (key!==undefined) params = {...params,client_request_id:request(row,j,key)};
      const start = Date.now();
      try {
        const packet = await invoke(accessFor(row),write?'ra_control':'ra_read',{target,action,params},
          {authorized:valid,signal});
        return toolPayload(packet)??{error:'missing_receipt'};
      } finally {
        j.calls=(j.calls??0)+1;
        j.call_ms=(j.call_ms??0)+Date.now()-start;
      }
    };
  }
  function settle(j,state,error) {
    Object.assign(j,{state,error,ended:Date.now()});
  }
  async function launch(row,j,call) {
    const command=call(j.target,j.action,j.params,'launch');
    if (!j.relay) return command;
    // A command may need a response before it can exit. Keep the pipe
    // moving while the command receipt itself is still in flight.
    const pending=Symbol();
    while (!signal.aborted) {
      const result=await Promise.race([command,delay(150,pending,{ref:false})]);
      if (result!==pending) return result;
      const step=await pumpRelay(j,call,()=>persist(row));
      if (step.done||step.error) break;
    }
    return command;
  }
  const nextCheck = new WeakMap();
  async function advance(row,j,fresh) {
    const call = caller(row,j);
    // Relay progress must not poll a native model on every directory scan.
    if (!j.executed && (fresh || !j.task_id || !(nextCheck.get(j)>Date.now()))) {
      const start = Date.now();
      const result = fresh ? await launch(row,j,call)
        : j.task_id ? await call(j.target,'get_task',{task_id:j.task_id})
        : j.operation_id ? await call(j.target,'operation_status',{operation_id:j.operation_id})
        : await call(j.target,'operation_status',{action:j.action},'launch');
      if (fresh) j.dispatch_ms = Date.now()-start;
      j.operation_id ??= result.operation_id;
      j.task_id ??= result.task_id ?? result.result?.task_id;
      const state = result.state;
      if (!fresh && !j.error && !j.operation_id && !j.task_id && result.error==='operation_not_found') {
        // Crash after checkpoint but before the first write. Only an explicit
        // negative receipt permits replay with exactly the original identity.
        delete j.started;
        j.state='queued';
        return;
      }
      if (fresh && result.error && !state && !j.operation_id && !j.task_id &&
          !retryable.has(result.error) && /^(invalid_|missing_required|unsupported_tool|scope_required|workspace_)/.test(result.error))
        return settle(j,'failed',result.error);
      if (state==='FAILED'||state==='CANCELLED')
        return settle(j,state==='FAILED'?'failed':'cancelled',result.error??state);
      if (result.error || state==='UNKNOWN') {
        if (fresh && retryable.has(result.error) && !state && !j.operation_id && !j.task_id) {
          // Only retry a known pre-dispatch refusal. An ambiguous reply must
          // stay bound to the original receipt.
          if (['device_busy','device_offline','target_offline'].includes(result.error)) {
            delete j.started;
            j.state='queued'; j.error=result.error;
            return;
          }
        }
        j.state='blocked'; j.error=result.error??'UNKNOWN';
        return;
      }
      if (j.task_id && state!=='COMPLETED') nextCheck.set(j,Date.now()+15000);
      j.state='running'; delete j.error;
      if (j.action==='run_command' && state==='SUCCEEDED') {
        j.exit_code=result.result?.exit_code;
        if (j.exit_code!==0) return settle(j,'failed',j.exit_code==null?'missing_exit_code':'command_failed');
        j.executed=true;
      } else if (j.action==='submit_task' && state==='COMPLETED') j.executed=true;
      else if (!j.task_id && !j.operation_id) {
        j.state='blocked'; j.error='missing_receipt';
      }
    }
    if (j.executed && !j.relay) return settle(j,'completed');
    if (j.relay && !j.relay_state?.done) {
      if (Date.now()-j.started > (j.relay_timeout_ms??86400000)) return settle(j,'failed','relay_timeout');
      const r=await pumpRelay(j,call,()=>persist(row));
      if (r.error || j.relay_state?.pending?.unknown && !r.done) {
        j.error=r.error??'transfer_unknown'; j.state='blocked'; return;
      }
      if (r.done && j.executed) return settle(j,'completed');
      if (j.executed || j.error==='transfer_unknown') { j.state='running'; delete j.error; }
    } else if (j.executed) settle(j,'completed');
  }
  const busy = new Set();
  function start(row,j,fresh) {
    if (busy.has(j)) return;
    busy.add(j);
    run((async()=>{
      const before = JSON.stringify([j.state,j.error,j.task_id,j.operation_id,j.relay_state]);
      try {
        if (fresh) await persist(row);
        await advance(row,j,fresh);
      } catch (e) {
        j.state='blocked'; j.error=e.code??'schedule_dispatch_interrupted';
      }
      if (before!==JSON.stringify([j.state,j.error,j.task_id,j.operation_id,j.relay_state])) await persist(row);
    })().finally(()=>{
      busy.delete(j);
      if (active.has(row.id) && (final(j)||!timers.has(row.id)||j.relay))
        wake(row,final(j)?0:j.state==='blocked'?3000:j.relay?250:1200);
    }),row);
  }
  async function emit(row,state) {
    const node=row.jobs[0].target;
    if (!store.computer(node)||hubDigest(store.computer(node).public)!==row.keys[node]) return;
    await events.push(node,'schedule_event',{name:'schedule.'+state,task_id:row.id,schedule_id:row.id,
      hub_event_owner:row.owner,at:Date.now(),state},'schedule-'+row.id+'-'+state+(state==='blocked'?row.blockCount:''),row.keys[node]);
  }
  async function tick(row) {
    if (signal.aborted) return;
    if (row.stopping) for (const j of row.jobs) if (j.state==='queued') settle(j,'cancelled');
    if (row.jobs.every(final)) {
      delete row.reason;
      const state = row.stopping?'stopped':row.jobs.every(j=>j.state==='completed')?'completed':'failed';
      // Persist outcomes before publishing. Replaying the event on restart
      // uses the same source ID and cannot create a second notification.
      row.status=state;
      await persist(row);
      await emit(row,state);
      for (const j of row.jobs) delete j.params;
      row.terminal=true;
      await persist(row);
      active.delete(row.id);
      return;
    }
    const runningJobs=row.jobs.filter(running);
    for (const j of runningJobs) start(row,j,false);
    const previous=row.reason;
    let reason;
    if (!row.paused && !row.stopping && runningJobs.length<row.concurrency && row.jobs.some(j=>j.state==='queued')) {
      if (row.resources) {
        const r=row.resources;
        const result=await caller(row,row)(r.target,'get_host_resources',{});
        const h=result.hardware;
        if (result.error || !h || result.partial) reason=result.error??'resources_unavailable';
        else if (r.min_available_mib && !(h.memory?.available_bytes>=r.min_available_mib*1048576)) reason='memory_capacity';
        else if (r.max_cpu_pct && !(typeof h.cpu?.utilization_pct==='number'&&h.cpu.utilization_pct<=r.max_cpu_pct)) reason='cpu_capacity';
      }
      if (!reason && !row.paused && !row.stopping && !signal.aborted) {
        let slots=row.concurrency-runningJobs.length;
        const byId=new Map(row.jobs.map(j=>[j.id,j]));
        for (const j of row.jobs) {
          if (!slots) break;
          if (j.state!=='queued'||busy.has(j)) continue;
          const deps=(j.after??[]).map(id=>byId.get(id));
          if (deps.some(d=>final(d)&&d.state!=='completed')) {settle(j,'skipped','dependency_failed');continue;}
          if (!deps.every(d=>d.state==='completed')) continue;
          const denied=check(row,j.target);
          if (denied) { reason=denied; continue; }
          slots--;
          j.state='running';j.started=Date.now();
          start(row,j,true);
        }
      }
    }
    row.reason=reason;
    if (row.reason!==previous) await persist(row);
    if (row.jobs.every(final)) return wake(row);
    if (status(row)==='blocked'&&!row.warned) {
      row.blockCount=(row.blockCount??0)+1;
      await emit(row,'blocked'); row.warned=true;
      await persist(row);
    } else if (status(row)==='running'&&row.warned) {
      row.warned=false;
      await persist(row);
    }
    if (row.paused&&!row.jobs.some(running)) return;
    if (!timers.has(row.id)) wake(row,row.reason?5000:row.jobs.some(j=>running(j)&&j.relay)?400:3000);
  }

  const unsubscribe=events.subscribe(event=>{
    if (event.type==='schedule_event') return;
    for (const row of active.values())
      if (event.data?.task_id) {
        const job=row.jobs.find(j=>j.task_id===event.data.task_id);
        if (job) { nextCheck.delete(job); wake(row); }
      } else if (row.reason && event.type==='node_snapshot' && row.keys[event.computer_id]) wake(row);
  });
  const ready=(store.scheduleActive?.()??Promise.resolve([])).then(rows=>{
    for (const row of rows) {active.set(row.id,row);wake(row);}
  });
  ready.catch(()=>console.error('[schedule] restore failed'));
  const held = new Map();
  async function handle(access,action,p,options) {
    if (!store.scheduleActive) return {error:'schedule_storage_unavailable'};
    await ready;
    const owner=access.device.id, client=access.client;
    if (!client || !owner || access.source || !options.authorized()) return {error:'authentication_required'};
    const submit=action==='submit_schedule', read=action==='schedule_status';
    if (read&&!p.schedule_id) {
      const ids=await store.scheduleList(owner,client);
      return {schedules:await Promise.all(ids.map(async id=>project(await store.scheduleGet(id),false)))};
    }
    const id=submit?hash(owner,client,p.client_request_id):p.schedule_id;
    if (read) {
      let row=active.get(id)??await store.scheduleGet(id);
      if (!row||row.owner!==owner||row.client!==client) return {error:'schedule_not_found'};
      if (p.wait_ms&&!row.terminal&&['running','stopping'].includes(status(row))) {
        await new Promise(resolve=>{
          const set=listeners.get(id)??new Set();
          listeners.set(id,set);
          function done(){
            clearTimeout(timer);set.delete(done);if(!set.size)listeners.delete(id);
            options.signal?.removeEventListener('abort',done); resolve();
          }
          const timer=setTimeout(done,p.wait_ms);
          set.add(done);options.signal?.addEventListener('abort',done,{once:true});
        });
      }
      return options.authorized()?project(row,p.detail):{error:'authentication_required'};
    }
    const prior=held.get(id)??Promise.resolve();
    const update=prior.catch(()=>{}).then(async()=>{
      const row=active.get(id)??await store.scheduleGet(id);
      if (row&&(row.owner!==owner||row.client!==client)) return {error:'schedule_not_found'};
      const fingerprint=hash(stable(p));
      if (!options.authorized()||signal.aborted) return {error:'authentication_required'};
      if (submit) {
        if (row) return row.fingerprint===fingerprint?project(row):{error:'operation_id_conflict'};
        const batch={id,owner,client,keys:{},fingerprint,created:Date.now(),terminal:false,concurrency:p.concurrency??1,jobs:[],changes:[]};
        const resolve=(name,scope='control')=>{
          const node=store.resolve(name);
          if (!node) throw Error('unknown_target');
          batch.keys[node.id]=hubDigest(node.public);
          const denied=check(batch,node.id,scope,false);
          if (denied) throw Error(denied);
          return node.id;
        };
        const seen=new Set();
        try {
          if (p.resources) batch.resources={...p.resources,target:resolve(p.resources.target,'read')};
          for (const input of p.jobs) {
            if (seen.has(input.id)||input.after?.some(k=>!seen.has(k)))
              return {error:'invalid_job_order',job_id:input.id,hint:'Use unique IDs and reference only earlier jobs.'};
            seen.add(input.id);
            const j={...input,target:resolve(input.target),state:'queued'};
            if (['operation_id','client_request_id','write_ticket','recovery_ticket'].some(k=>Object.hasOwn(j.params,k)))
              return {error:'job_request_id_managed',job_id:j.id};
            const failure=toolPayload(validate(j.action,{...j.params,client_request_id:request(batch,j,'launch')}));
            if (failure) return {...failure,job_id:j.id};
            if (j.relay) {
              const r=j.relay;
              j.relay={...r,from:resolve(r.from),to:resolve(r.to)};
              if (j.relay.from===j.relay.to||![r.local,r.remote].every(path=>isAbsolute(path)||win32.isAbsolute(path)))
                return {error:'invalid_relay',job_id:j.id};
            }
            batch.jobs.push(j);
          }
        } catch(e) {return {error:e.message};}
        await persist(batch);
        active.set(id,batch);wake(batch);
        return project(batch);
      }
      if (!row) return {error:'schedule_not_found'};
      const recorded=row.changes.find(c=>c.id===p.client_request_id);
      if (recorded) return recorded.fingerprint===fingerprint?project(row):{error:'operation_id_conflict'};
      if (row.terminal||row.status||row.stopping) return {error:'schedule_closed',...project(row)};
      row.changes.push({id:p.client_request_id,fingerprint});
      if (p.op==='resize') row.concurrency=p.concurrency;
      else if (p.op==='stop') {
        row.stopping=true;
        for (const j of row.jobs) if (j.state==='queued') settle(j,'cancelled');
      } else row.paused=p.op==='pause';
      await persist(row);wake(row);
      return project(row);
    });
    held.set(id,update);
    try {return await update;} finally {if (held.get(id)===update) held.delete(id);}
  }
  return {handle,ready,async close(){
    stop.abort();unsubscribe();
    for (const t of timers.values()) clearTimeout(t);
    for (const set of listeners.values()) for (const done of set) done();
    await Promise.allSettled([ready,...held.values(),...inflight]);
  }};
}
