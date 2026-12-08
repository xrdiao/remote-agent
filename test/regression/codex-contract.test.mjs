import { internalMcpPacket, nativeOperationResult } from './fixtures/internal-mcp.mjs';
import { taskWrites } from '../../server/integrations/ra-mcp/result-view.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID, generateKeyPairSync } from 'node:crypto';
import { registerHooks } from 'node:module';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const home=os.homedir();
assert(home.startsWith(import.meta.dirname+'/.test-'));
const project=fs.mkdtempSync(path.join(home,'project-'));
const commands=[], replies=[], approvalUpdates=[], cleaned=[], owned=new Set(), queued=new Map();
const app='codex', window_id='backend', symbol=Symbol.for('ra.stage7.codex.fixture');
let device, backend, client, caps, scenario;
globalThis.fetch=()=>{throw Error('mock forbids network');};
globalThis.WebSocket=class { constructor(){throw Error('mock forbids live CDP');} };
const snapshot=async (_device, a, id)=>({ ready:true,sessions:!a||a===app ? [...owned].filter(thread=>!id||typeof id!=='string'||id===thread).map(threadId=>({
  app, windowId:window_id, threadId, workspace:project, host:'', statusKnown:!scenario.directoryBusyUnknown,
  busy:scenario.directoryBusyUnknown ? undefined : backend.threads.get(threadId).turns.some(t=>t.status==='inProgress'),waiting:'',
})) : [] });
const ledger=()=>fs.readdirSync(path.join(home,'.agent-remote/ra-mcp-tasks-v1')).filter(x=>x.endsWith('.json'))
  .map(x=>JSON.parse(fs.readFileSync(path.join(home,'.agent-remote/ra-mcp-tasks-v1',x),'utf8')));
function add(id=randomUUID()) {
  owned.add(id);
  backend.threads.set(id,{id,cwd:project,settings:{collaborationMode:{mode:scenario.mode||'default'},
    ...(scenario.approvalSettings ?? { approvalPolicy:'untrusted', sandboxPolicy:{type:'workspaceWrite'}, approvalsReviewer:'user' })},turns:[]});
  backend.writers.add(id);
  return id;
}
const input=(message, clientId)=>({id:randomUUID(),type:'userMessage',clientId,content:[{type:'text',text:message}]});
function turn(id,item) {
  const row={ id:randomUUID(),status:'inProgress',items:[item] };
  backend.threads.get(id).turns.push(row);
  backend.observeOwnedTurn(id, row.id);
  return row;
}
const fixture={
  validDevice:async id=>id===device?.id,
  nativeInfo:async()=>({targets:[],catalogReady:()=>true}),
  snapshot, backendInfo:async id=>({exists:owned.has(id),allowed:owned.has(id),ready:true,nativeOwner:scenario.desktopOwner===true,
    ...(scenario.external===id ? { writable:backend.hasWriter(id), resumable:!backend.hasWriter(id) } : {}) }),
  capabilities:()=>caps, newRequestId:async()=>randomUUID(), projectMatches:(a,b)=>a===b,
  readContext:async ({threadId})=>({threadId,cwd:project}),
  routingTarget:async()=>({ model:'fixture',effort:'medium' }),
  routingSettings:async row=>({ ...(scenario.directoryBusyUnknown || scenario.unconfirmedBusy && row.busy
    ? {} : { model:'fixture',effort:'medium' }), authoritativeStatus:true,statusKnown:row.statusKnown,busy:row.busy }),
  codexCreationReady:async()=>true,
  createCodexSession:async (cwd,_title,ownedCallback,before)=>{
    before();
    const thread={id:add(),cwd};
    ownedCallback(thread);
    return thread;
  },
  withNewCodexWriter:async (row,call)=>{
    assert(backend.hasWriter(row.threadId));
    return call();
  },
  withCodexSendWriter:async (row,call)=>{
    assert.equal(row.threadId,scenario.external);
    assert.equal(row.workspace,project);
    scenario.acquisitions++;
    if (scenario.ownerLive) throw Object.assign(Error('native active writer'),{code:-32600,outcomeUnknown:false});
    backend.writers.add(row.threadId);
    try { return await call(); }
    finally { backend.writers.delete(row.threadId); }
  },
  initializeCodexApproval:(row,mode)=>backend.initializeNewTaskApproval(row.threadId,row.workspace,mode,{requireRequested:true}),
  manageSession:async (_d,row,action)=>{
    if(action==='archive') {
      assert(owned.has(row.threadId));
      backend.threads.delete(row.threadId);
      backend.writers.delete(row.threadId);
      for(const r of backend.requests.values()) if(r.params.threadId===row.threadId) backend.requests.delete(r.id);
      cleaned.push(row.threadId);
    }
    return {ok:true};
  },
  withSession:async (_device,io,fn)=>fn({
    app, windowId:window_id, nativeTransport:'backend', threadId:'',
    selectionKey(){return app+'|backend|'+this.threadId;},
    async attach(req){this.threadId=req.threadId;assert(owned.has(this.threadId));},
    async handle(packet){
      const threadId=this.threadId,requestId=packet.requestId,thread=backend.threads.get(threadId);
      if (scenario.modelSettings && packet.t === 'openMenu') {
        const items = ['fixture', 'replacement'].map(id => ({ id, label: id, checked: id === (thread.settings.model || 'fixture') }));
        io.send(JSON.stringify({ t: 'menu', sel: packet.sel, kind: packet.kind, requestId, items }));
        return;
      }
      if (scenario.modelSettings && packet.t === 'pickMenu') {
        await client.request('thread/settings/update', { threadId, model: packet.name });
        return;
      }
      if(packet.t!=='send') assert.fail('unexpected view packet '+packet.t);
      const busy=thread.turns.findLast(t=>t.status==='inProgress');
      const method=packet.when==='queue'&&busy?'thread/queue/add':packet.when==='now'&&busy?'turn/steer':'turn/start';
      await this.mcpCodexBackendSubmit?.({requestId,threadId,method, ...(method==='turn/steer'?{turnId:busy.id}:{})});
      if (scenario.external===threadId) assert(backend.hasWriter(threadId));
      else {
        const saved=ledger().find(row=>row.task_id===requestId);
        assert.equal(saved.codex_submit.phase,'committing');
        assert.equal(saved.dispatch_boundary.method,method);
      }
      const user=input(packet.text,requestId);
      const messageId=threadId+':user-message:'+requestId;
      commands.push({method,threadId,requestId,mode:thread.settings.collaborationMode.mode});
      if(method==='thread/queue/add'){
        const queueId=randomUUID();
        queued.set(threadId,{id:queueId,user,requestId});
        io.send(JSON.stringify({t:'sent',sel:packet.sel,requestId,thread:threadId,messageId,queueId,queued:true}));
        return;
      }
      const nativeTurn=method==='turn/steer'?(busy.items.push(user),busy):turn(threadId,user);
      if (scenario.uncertainSend && this.mcpCodexBackendReceipt)
        scenario.lateReceipt = override => this.mcpCodexBackendReceipt({ thread:threadId, messageId, turnId:nativeTurn.id, ...override });
      if(!scenario.uncertainSend)io.send(JSON.stringify({t:'sent',sel:packet.sel,requestId,thread:threadId,messageId,turnId:nativeTurn.id}));
    },
  }),
};
globalThis[symbol]=fixture;
registerHooks({load(url,ctx,next){
  const result=next(url,ctx);
  const changes=[
    ['desktop-task-runtime.mjs','async function createRealDeps() {','return globalThis[Symbol.for("ra.stage7.codex.fixture")];'],
    ['/server/overview.mjs','export async function mcpOverviewSnapshot(deviceId, app, { threadId, allowSession, rememberStatus = true } = {}) {',
      'return globalThis[Symbol.for("ra.stage7.codex.fixture")].snapshot(deviceId,app,threadId);'],
    ['/server/native-windows.mjs','export const nativeWindowAt = url => windows.get(url);',
      'export const nativeWindowAt = url => globalThis[Symbol.for("ra.stage7.codex.fixture")].nativeWindow;'],
  ];
  const patch=changes.find(([suffix])=>url.endsWith(suffix));
  if(!patch)return result;
  assert(String(result.source).includes(patch[1]));
  return {...result,source:String(result.source).replace(patch[1],patch[1].endsWith(';') ? patch[2] : patch[1]+'\n  '+patch[2])};
}});
const { dispatchCompact }=await import('../../server/integrations/ra-mcp/compact.mjs');
const nativeTaskReceipt = wire => ({ ...nativeOperationResult(readOperationRecord, wire), task_id: wire.task_id });
const { readOperationRecord }=await import('../../server/core/operation-archive.mjs');
const { runTool }=await import('../../server/core/operations.mjs');
const { CodexState }=await import('../../server/drivers/codex/app-server/state.mjs');
const { CodexClient }=await import('../../server/drivers/codex/app-server/client.mjs');
const { readCodexBackendTaskProgress, prepareCodexBackendInteraction, cancelExactCodexBackendTurn }=await import('../../server/drivers/codex/task/task-native.mjs');
const { getStoredTask, pendingOutboundEvents }=await import('../../server/core/tasks.mjs');
const { connectNativeTaskSignals }=await import('../../server/core/native-task-signals.mjs');
const { signalNativeTaskChange }=await import('../../server/core/task-events.mjs');
const { addDevice }=await import('../../lib/auth.mjs');
const { getAgent, getTaskAdapter, getFusionProvider }=await import('../../server/agents/registry.mjs');
const routes=await import('../../server/core/native-apps.mjs');
const { fusionState }=await import('../../server/fusion/state.mjs');
fusionState.initialize();
caps=getAgent(app).ui.capabilities;
client=new CodexClient();client.ready=true;client.generation=1;
backend=new CodexState({ client,file:null });
backend.refresh=async id=>backend.threads.get(id);
backend.readNativeThread=async id=>backend.threads.get(id);
backend.readNativeQueue=async id=>queued.has(id)?[{ ...queued.get(id),clientUserMessageId:queued.get(id).requestId,
  input:queued.get(id).user.content }]:[];
backend.releaseIdle=async()=>{};
backend.cancelTurn=async (id,turnId)=>{
  const t=backend.threads.get(id).turns.at(-1);
  assert.equal(t.id,turnId);
  commands.push({method:'turn/interrupt',threadId:id,turnId});
  if (!scenario.deferCancellation) { t.status='interrupted';t.completedAt=Date.now(); }
};
const foreign=[];
client.write=packet=>{
  if (scenario.modelSettings && packet.method === 'thread/settings/update') {
    const { threadId, model } = packet.params;
    assert(owned.has(threadId));
    commands.push({ method: packet.method, ...packet.params });
    backend.threads.get(threadId).settings.model = model;
    client.receive({ id: packet.id, result: {} });
    return;
  }
  if (packet.method === 'thread/settings/update') {
    approvalUpdates.push(packet.params);
    const { threadId, approvalsReviewer } = packet.params;
    assert(scenario.approvalUpdate, 'unexpected native approval settings write');
    if (scenario.approvalUpdate === 'reject') {
      client.receive({id:packet.id,error:{code:-32601,message:'reviewer update unavailable'}});
    } else {
      client.receive({method:'thread/settings/updated',params:{threadId,threadSettings:{approvalsReviewer}}});
      client.receive({id:packet.id,result:{}});
    }
    return;
  }
  replies.push(packet);
  const pending=backend.requests.get(packet.id);
  assert.equal(packet.id,0);
  queueMicrotask(()=>client.receive({method:'serverRequest/resolved',params:{requestId:0,threadId:'another-thread'}}));
  setImmediate(()=>{
    foreign.push(backend.requests.get(0)===pending);
    client.receive({method:'serverRequest/resolved',params:{requestId:0,threadId:pending.params.threadId}});
  });
};
fixture.progress=(_d,row,args)=>readCodexBackendTaskProgress(backend,row,args);
fixture.prepareBackendInteraction=(...args)=>prepareCodexBackendInteraction(backend,...args);
fixture.exactCancel=async (row,receipt,check,options)=>{
  const proof=await cancelExactCodexBackendTurn(backend,row,receipt,options);
  return check?{supported:true,binding:proof.binding,turnId:proof.turn.turnId}
    :{supported:true,state:await proof.stop()?'ACKNOWLEDGED':'UNKNOWN'};
};
device=addDevice('stage 7 fixture',{publicKey:generateKeyPairSync('ec',{namedCurve:'prime256v1'}).publicKey
  .export({format:'der',type:'spki'}).toString('base64url')}).device;
const grant={device,scope:'ra:read ra:control',client:'fixture'};
const auth={scope:'ra:control',allowSession:row=>row.workspace===project};
async function rpc(side,action,params){
  if (side === 'control' && params.operation_id === undefined && params.client_request_id === undefined)
    params = { ...params, client_request_id: randomUUID() };
  if (taskWrites.has(action) || action === 'operation_status') params = { ...params, detail: true };
  const packet=side.startsWith('internal-') ? await internalMcpPacket(runTool, grant, side, action, params)
    : await dispatchCompact(grant,'ra_'+side,{action,params});
  return {bad:!!packet.isError,value:JSON.parse(packet.content[0].text)};
}
async function good(...args){const {bad,value}=await rpc(...args);assert(!bad,args[1]+' '+JSON.stringify(value));return value;}
// Assert exact native evidence from the internal fresh read.
const get=task_id=>good('internal-read','get_task',{task_id});
const submit=(client_request_id,prompt,more={})=>rpc('control','submit_task',{
  app,project_path:project,prompt,window_id,approval_mode:'ask',client_request_id,...more});
function run(name,work){test(name,async()=>{
  scenario={};
  try{await work();}
  finally{
    scenario={};
    for(const thread_id of owned){
      await good('control','manage_session',{app,window_id,thread_id,action:'archive'});
      owned.delete(thread_id);queued.delete(thread_id);
    }
  }
});}
test.after(()=>console.log('Archived fixture-owned threads:',cleaned.join(', ')));
const questionParams={ questions:[{id:'color',question:'Color?',header:'Choose',options:[{label:'Blue',description:'fixture'}]}]};
const commandParams={ itemId:'fixture-exec',command:'touch fixture-output',cwd:project,availableDecisions:['accept','acceptForSession','decline','cancel'] };
const last=id=>backend.threads.get(id).turns.at(-1);
function request(ack,method,params){
  const packet={id:0,method,params:{threadId:ack.thread_id,turnId:last(ack.thread_id).id,...params}};
  client.receive(packet);
  return packet;
}
const approve=(task,pending,decision='once',more={})=>rpc('control','approve_task',{
  task_id:task.task_id,kind:pending.kind,request_id:pending.id,decision,...more});
const finish=(id,items=[{id:'final-fixture',type:'agentMessage',text:'finished'}])=>{
  const t=last(id); t.status='completed';t.completedAt=Date.now();t.items.push(...items);
};

test('Codex compact projection preserves MCP identity, live Bash details and aggregate change counts', () => {
  const state = new CodexState({ client: new CodexClient(), file: null });
  const now = Date.now() / 1000;
  const thread = { id: 'presentation', createdAt: now, turns: [{ id: 'run', startedAt: now, status: 'inProgress', items: [
    input('synthetic prompt'),
    { id: 'remote', type: 'mcpToolCall', server: 'codex_apps', tool: 'ra_nuc1.ra_read', status: 'completed', result: 'synthetic' },
    { id: 'shell', type: 'commandExecution', command: '/usr/bin/bash -lc npm run check', status: 'inProgress', aggregatedOutput: 'checking' },
    { id: 'patch-a', type: 'fileChange', status: 'completed', changes: [
      { path: 'chat.css', diff: '@@ -1 +1 @@\n-before\n+after' },
      { path: 'overview.css', diff: '@@ -1 +1 @@\n-a\n+b' },
    ] },
    { id: 'patch-b', type: 'fileChange', status: 'completed', changes: [
      { path: 'chat.css', diff: '@@ -1 +1,2 @@\n-after\n+current\n+next' },
    ] },
  ] }] };
  const view = state.chat(thread.id, 60, thread, new Set());
  const mcp = view.items.find(item => item.i === 'remote');
  assert.equal(mcp.t, 'codex_apps · ra_nuc1.ra_read');
  assert.equal(mcp.tool, 'ra_nuc1.ra_read');
  assert.equal(mcp.toolServer, 'codex_apps');
  assert.equal(mcp.lazy, true);
  assert.equal(mcp.details, false);
  assert.equal(mcp.status, 'completed');
  const shell = view.items.find(item => item.i === 'shell');
  assert.equal(shell.status, 'inProgress');
  assert.equal(shell.details, true);
  assert.equal(shell.output, 'checking');
  assert.deepEqual(view.changes, { count: 2, add: 4, del: 3 });
  assert.equal(view.changed, 2);
});

run('Codex project queue uses the unique tracked in-flight thread when native routing readback is partial',async()=>{
  const { initializeDurableTaskDispatch }=await import('../../server/core/operations.mjs');
  const stop=initializeDurableTaskDispatch(({device:owner,client})=>owner===device.id&&client===grant.client);
  const receipts=[], anchors=[];
  try {
    const {value:active}=await submit('partial-route-anchor','running fixture');
    const {value:other}=await submit('partial-route-other','second running fixture');
    anchors.push(active,other);
    assert.equal((await get(active.task_id)).state,'RUNNING');
    assert.equal((await get(other.task_id)).state,'RUNNING');
    scenario.directoryBusyUnknown=true;
    const args={app,project_path:project,prompt:'run after the original turn',when:'queue',
      model:'fixture',effort:'medium'};
    const count=commands.length;
    const {value:ambiguous}=await rpc('control','submit_task',{...args,client_request_id:'partial-route-ambiguous'});
    receipts.push(ambiguous);
    assert.equal(ambiguous.state,'FAILED');
    assert.equal(ambiguous.result.error,'ambiguous_reusable_session');
    finish(other.result.thread_id);
    assert.equal((await get(other.task_id)).state,'COMPLETED');
    const receipt=await good('control','submit_task',{...args,client_request_id:'partial-route-unique'});
    receipts.push(receipt);
    assert.equal(receipt.result.state,'QUEUED',JSON.stringify(receipt));
    assert.equal(receipt.result.thread_id,active.result.thread_id);
    assert.equal(commands.length,count);
    delete scenario.directoryBusyUnknown;
    finish(active.result.thread_id);
    assert.equal((await get(active.task_id)).state,'COMPLETED');
    let row;
    for(let i=0;i<120;i++) {
      row=await get(receipt.task_id);
      if(row.state==='RUNNING')break;
      assert.equal(row.state,'QUEUED',JSON.stringify(row));
      await delay(40);
    }
    assert.equal(row.state,'RUNNING');
    assert.deepEqual(commands.slice(count).map(({method,threadId,requestId})=>[method,threadId,requestId]),
      [['turn/start',active.result.thread_id,receipt.task_id]]);
    finish(active.result.thread_id);
    assert.equal((await get(receipt.task_id)).state,'COMPLETED');
  } finally {
    delete scenario.directoryBusyUnknown;
    stop();
    for(const task of anchors)if(getStoredTask(device,task.task_id).state==='RUNNING'){
      finish(task.result.thread_id);
      await get(task.task_id);
    }
    for(const receipt of receipts)if(getStoredTask(device,receipt.task_id).state==='QUEUED')
      await good('control','cancel_task',{task_id:receipt.task_id});
  }
});

run('Codex defers project and explicit continuation queues in the original thread',async()=>{
  const { initializeDurableTaskDispatch } = await import('../../server/core/operations.mjs');
  const stop = initializeDurableTaskDispatch(({ device: owner, client }) => owner === device.id && client === grant.client);
  async function until(getValue, expected) {
    for (let count = 0; count < 120; count++) {
      const current = await getValue();
      if (current.state === expected) return current;
      assert(!['FAILED','UNKNOWN','CANCELLED'].includes(current.state), JSON.stringify(current));
      await delay(40);
    }
    assert.fail('queue did not progress to ' + expected);
  }
  const receipts = [];
  try {
    const { value: active } = await submit('queue-anchor','active fixture');
    assert.equal(active.state,'ACKNOWLEDGED');
    const id = active.result.thread_id;
    scenario.unconfirmedBusy = true;
    const count = commands.length;
    const firstArgs = { app,project_path:project,prompt:'automatic queue',when:'queue',model:'fixture',
      effort:'medium',client_request_id:'queue-by-project' };
    const first = await good('control','submit_task',firstArgs); receipts.push(first);
    const second = await good('control','submit_task',{ app,project_path:project,prompt:'explicit queue',when:'queue',
      continue_task_id:active.task_id,client_request_id:'queue-by-continuation' }); receipts.push(second);
    for (const receipt of [first,second]) {
      assert.equal(receipt.state,'QUEUED');
      assert.equal(receipt.result.thread_id,id,JSON.stringify(receipt));
    }
    assert.equal((await good('control','submit_task',firstArgs)).task_id,first.task_id);
    assert.equal(commands.length,count);
    finish(id);
    assert.equal((await get(active.task_id)).state,'COMPLETED');
    for (const receipt of [first,second]) {
      const result = await until(() => get(receipt.task_id),'RUNNING');
      assert.equal(result.thread_id,id);
      assert.equal(result.native_message_id,id + ':user-message:' + receipt.task_id);
      finish(id);
      assert.equal((await get(receipt.task_id)).state,'COMPLETED');
    }
    assert.deepEqual(commands.slice(count).map(({ method,threadId,requestId }) => [method,threadId,requestId]),
      [['turn/start',id,first.task_id],['turn/start',id,second.task_id]]);
  } finally {
    stop();
    for (const receipt of receipts) if (getStoredTask(device,receipt.task_id).state === 'QUEUED')
      await good('control','cancel_task',{ task_id:receipt.task_id });
  }
});

run('new MCP Codex tasks default to confirmed approve_for_me and preserve native policies',async()=>{
  const cases = [
    ['full', { approvalPolicy:'never', sandboxPolicy:{type:'dangerFullAccess'} }, 'full_access', 'native_new_task_full_access'],
    ['never', { approvalPolicy:'never', sandboxPolicy:{type:'workspaceWrite'} }, 'approvals_disabled', 'native_new_task_approvals_disabled'],
    ['unreadable', {}, null, 'native_new_task_approval_baseline_unverified'],
    ['ask', { approvalPolicy:'on-request', sandboxPolicy:{type:'workspaceWrite'}, approvalsReviewer:'user' }, 'approve_for_me'],
    ['reviewer', { approvalPolicy:'on-request', sandboxPolicy:{type:'workspaceWrite'}, approvalsReviewer:'auto_review' }, 'approve_for_me'],
  ];
  const writes = commands.length, updates = approvalUpdates.length;
  scenario.approvalUpdate='apply';
  for (const [name, settings, actual, reason] of cases) {
    scenario.approvalSettings=settings;
    const id='approval-default-'+name;
    const { bad, value }=await submit(id,'use default reviewer',{approval_mode:undefined});
    const task=nativeTaskReceipt(value);
    // B2 correction: omitted Codex mode now resolves to approve_for_me and is subject to native confirmation.
    assert.equal(task.requested_approval_mode,'approve_for_me');
    const approval=task.approval_initialization;
    assert.equal(approval.thread_id,task.thread_id);
    assert.equal(approval.requested,'approve_for_me');
    assert.equal(approval.actual,actual);
    if (reason) {
      assert(bad,JSON.stringify(value));
      assert.equal(task.state,'FAILED');
      assert.equal(approval.state,'blocked');
      assert.equal(approval.reason,reason);
      assert.equal(commands.length,writes);
      assert.equal(approvalUpdates.length,updates);
    } else {
      assert(!bad,JSON.stringify(value));
      assert.equal(task.state,'ACKNOWLEDGED');
      assert.equal(approval.state,'confirmed');
      assert.equal(commands.at(-1).requestId,task.task_id);
      const local=backend.threads.get(task.thread_id).settings;
      assert.equal(local.approvalPolicy,settings.approvalPolicy);
      assert.deepEqual(local.sandboxPolicy,settings.sandboxPolicy);
      assert.equal((await submit(id,'use default reviewer',{approval_mode:undefined})).value.task_id,task.task_id);
      finish(task.thread_id);
      assert.equal((await get(task.task_id)).state,'COMPLETED');
    }
  }
  assert.equal(commands.length,writes+2);
  assert.equal(approvalUpdates.length,updates+1);
});

run('B2 correction: Codex create and start without a mode confirms approve_for_me',async()=>{
  const nativeSettings={approvalPolicy:'on-request',sandboxPolicy:{type:'workspaceWrite'},approvalsReviewer:'user'};
  scenario.approvalSettings=nativeSettings;
  scenario.approvalUpdate='apply';
  const sends=commands.length, updates=approvalUpdates.length;
  const staged=await good('internal-control','create_task',{app,project_path:project,prompt:'use default reviewer',window_id,session_policy:'new'});
  const taskId=staged.task_id;
  assert.equal(commands.length,sends);
  const started=await good('internal-control','start_task',{task_id:taskId,client_request_id:'b2-default-staged-start'});
  const task=nativeTaskReceipt(started);
  assert.equal(task.state,'ACKNOWLEDGED');
  assert.equal(task.task_id,taskId);
  assert.equal(task.requested_approval_mode,'approve_for_me');
  assert.deepEqual(task.approval_initialization,{thread_id:task.thread_id,requested:'approve_for_me',actual:'approve_for_me',state:'confirmed'});
  const local=backend.threads.get(task.thread_id).settings;
  assert.equal(approvalUpdates.length,updates+1);
  assert.deepEqual(approvalUpdates.at(-1),{threadId:task.thread_id,approvalsReviewer:local.approvalsReviewer});
  assert.notEqual(local.approvalsReviewer,'user');
  assert.equal(local.approvalPolicy,nativeSettings.approvalPolicy);
  assert.deepEqual(local.sandboxPolicy,nativeSettings.sandboxPolicy);
  assert.equal(commands.length,sends+1);
  const duplicate=await good('internal-control','start_task',{task_id:taskId,client_request_id:'b2-default-staged-start'});
  assert.equal(duplicate.task_id,taskId);
  assert.equal(commands.length,sends+1);
  assert.equal(approvalUpdates.length,updates+1);
  finish(task.thread_id);
  assert.equal((await get(task.task_id)).state,'COMPLETED');
});

run('explicit Codex approval must be supported before a new task can send',async()=>{
  const writes=commands.length;
  scenario.approvalSettings={approvalPolicy:'untrusted',sandboxPolicy:{type:'workspaceWrite'},approvalsReviewer:'user'};
  const { bad, value }=await submit('approval-explicit-unsupported','do not send',{approval_mode:'approve_for_me'});
  assert(bad,JSON.stringify(value));
  const task=nativeTaskReceipt(value);
  assert.equal(task.state,'FAILED');
  assert.deepEqual(task.approval_initialization,{thread_id:task.thread_id,requested:'approve_for_me',actual:'ask',
    state:'blocked',reason:'native_approval_policy_does_not_support_review'});
  assert.equal(commands.length,writes);
  const confirmed=nativeTaskReceipt((await submit('approval-explicit-ask','send in ask mode')).value);
  assert.equal(confirmed.state,'ACKNOWLEDGED');
  assert.deepEqual(confirmed.approval_initialization,{thread_id:confirmed.thread_id,requested:'ask',actual:'ask',state:'confirmed'});
  assert.equal(commands.length,writes+1);
});

run('explicit Codex reviewer changes require native confirmation and preserve sandbox policy',async()=>{
  const writes=commands.length;
  const approvalPolicy='on-request', sandboxPolicy={type:'workspaceWrite'};
  scenario.approvalSettings={approvalPolicy,sandboxPolicy,approvalsReviewer:'user'};
  scenario.approvalUpdate='reject';
  const { bad, value }=await submit('approval-update-rejected','do not send',{approval_mode:'approve_for_me'});
  assert(bad,JSON.stringify(value));
  const rejected=nativeTaskReceipt(value);
  assert.equal(rejected.state,'FAILED');
  assert.deepEqual(rejected.approval_initialization,{thread_id:rejected.thread_id,requested:'approve_for_me',actual:'ask',
    state:'blocked',reason:'native_approval_mode_unsupported'});
  assert.equal(commands.length,writes);

  scenario.approvalUpdate='apply';
  const accepted=nativeTaskReceipt((await submit('approval-update-confirmed','send after confirmation',{approval_mode:'approve_for_me'})).value);
  assert.equal(accepted.state,'ACKNOWLEDGED');
  assert.deepEqual(accepted.approval_initialization,{thread_id:accepted.thread_id,requested:'approve_for_me',
    actual:'approve_for_me',state:'confirmed'});
  const settings=backend.threads.get(accepted.thread_id).settings;
  assert.deepEqual(approvalUpdates.slice(-2), [
    { threadId: rejected.thread_id, approvalsReviewer: settings.approvalsReviewer },
    { threadId: accepted.thread_id, approvalsReviewer: settings.approvalsReviewer },
  ]);
  assert.equal(settings.approvalPolicy,approvalPolicy);
  assert.deepEqual(settings.sandboxPolicy,sandboxPolicy);
  assert.equal(commands.length,writes+1);
});

run('Default remains native and Plan question id 0 resolves on exact App Server connection',async()=>{
  assert.notEqual(getTaskAdapter(app),getAgent(app).ui.adapter);
  assert.notEqual(getTaskAdapter(app),getFusionProvider(app,'backend'));
  const normal=nativeTaskReceipt((await submit('default-turn','no native question in this fixture')).value);
  assert.equal(commands.at(-1).mode,'default');
  finish(normal.thread_id);
  assert.equal((await get(normal.task_id)).state,'COMPLETED');
  scenario.mode='plan';
  const plan=nativeTaskReceipt((await submit('plan-question','choose in plan',{exclusive_approval:true})).value);
  assert.equal(commands.at(-1).mode,'plan');
  request(plan,'item/tool/requestUserInput',questionParams);
  const waiting=await get(plan.task_id);
  assert.equal(waiting.state,'WAITING');
  assert.equal(waiting.pending.native.requestId,0);
  const count=replies.length;
  const outsider=await dispatchCompact({...grant,client:'other-controller'},'ra_control',{
    action:'approve_task',params:{task_id:plan.task_id,kind:'question',request_id:waiting.pending.id,
      decision:'once',answers_json:'[["Blue"]]',client_request_id:'answer-outsider'},
  });
  assert(outsider.isError);
  assert.equal(replies.length,count);
  backend.writers.delete(plan.thread_id);
  assert((await approve(plan,waiting.pending,'once',{answers_json:'[["Blue"]]'})).bad);
  assert.equal(replies.length,count);
  backend.writers.add(plan.thread_id);
  const answered=await approve(plan,waiting.pending,'once',{answers_json:'[["Blue"]]',client_request_id:'answer-zero'});
  assert.equal(answered.value.result.approval_response.state,'CONFIRMED');
  assert.deepEqual(replies.at(-1),{id:0,result:{answers:{color:{answers:['Blue']}}}});
  assert.equal(foreign.at(-1),true);
  await approve(plan,waiting.pending,'once',{answers_json:'[["Blue"]]',client_request_id:'answer-zero'});
  assert.equal(replies.length,count+1);
  finish(plan.thread_id,[{id:'plan-item',type:'plan',text:'Plan used Blue'}]);
  const result=await get(plan.task_id);
  assert.equal(result.output,'Plan used Blue');
  assert.equal(result.native_result_id,'plan-item');
  assert.equal(pendingOutboundEvents().filter(e=>e.taskId===plan.task_id&&e.name==='task.question_required').length,1);
});

run('Codex with a lost writer reports that the original approval cannot be answered',async()=>{
  const ack=nativeTaskReceipt((await submit('lost-writer','fixture command')).value);
  request(ack,'item/commandExecution/requestApproval',commandParams);
  const waiting=await get(ack.task_id);
  assert.equal(waiting.state,'WAITING');
  const row={app:'codex',threadId:ack.thread_id,windowId:'backend',workspace:project};
  const args={decision:'once',prompt:'fixture command',submission:waiting.native_submission,expectedTurnId:last(ack.thread_id).id};
  const prepare=()=>prepareCodexBackendInteraction(backend,row,ack.native_message_id,waiting.pending,args);
  const submitAnswer=prepare();
  const count=replies.length;
  backend.writers.delete(ack.thread_id);
  try {
    assert.throws(prepare,{code:'native_approval_writer_unavailable'});
    await assert.rejects(submitAnswer(),{code:'native_approval_writer_unavailable'});
    const rejected=await approve(ack,waiting.pending);
    assert(rejected.bad);
    assert.equal(rejected.value.error,'native_approval_writer_unavailable');
    assert.equal(replies.length,count);
  } finally {
    backend.writers.add(ack.thread_id);
    backend.requests.delete(0);
    finish(ack.thread_id,[{id:'finished-after-lost-writer',type:'agentMessage',text:'done'}]);
    await get(ack.task_id);
  }
});

run('Default command permission id 0 sends accept once and retains item identity',async()=>{
  const ack=nativeTaskReceipt((await submit('default-approve','fixture command')).value);
  const active=last(ack.thread_id), user=active.items[0];
  assert.notEqual(user.id,user.clientId);
  assert.equal(ack.native_message_id,ack.thread_id+':user-message:'+user.clientId);
  const count=replies.length;
  const refuse = async () => {
    const status=await get(ack.task_id);
    assert(['ACKNOWLEDGED','RUNNING'].includes(status.state));
    assert(!status.pending);
    assert.equal(replies.length,count);
    assert(!pendingOutboundEvents().some(e=>e.taskId===ack.task_id&&e.name==='task.approval_required'));
  };
  request(ack,'item/commandExecution/requestApproval',{...commandParams,threadId:'another-thread'});
  await refuse();
  backend.requests.delete(0);
  request(ack,'item/commandExecution/requestApproval',{...commandParams,turnId:'another-turn'});
  await refuse();
  backend.requests.delete(0);
  request(ack,'item/commandExecution/requestApproval',commandParams);
  user.clientId=randomUUID();
  await refuse();
  user.clientId=ack.task_id;
  user.content[0].text='same ID with a different input';
  await refuse();
  user.content[0].text='fixture command';
  backend.writers.delete(ack.thread_id);
  const blocked=await get(ack.task_id);
  assert(!blocked.pending);
  assert.equal(blocked.approval_blocker?.reason,'native_approval_writer_unavailable');
  assert.equal(replies.length,count);
  backend.writers.add(ack.thread_id);
  const waiting=await get(ack.task_id);
  assert.equal(waiting.state,'WAITING');
  assert.equal(waiting.pending.native.messageId,user.id);
  assert.equal(waiting.pending.native.turnId,active.id);
  assert.equal(waiting.pending.native.requestId,0);
  const answered=await approve(ack,waiting.pending);
  assert.equal(answered.value.result.approval_response.state,'CONFIRMED');
  assert.equal(answered.value.result.approval_response.evidence.requestId,0);
  assert.equal(answered.value.result.approval_response.evidence.itemId,commandParams.itemId);
  assert.deepEqual(replies.at(-1),{id:0,result:{decision:'accept'}});
  finish(ack.thread_id,[{id:commandParams.itemId,type:'commandExecution',status:'completed',exitCode:0}]);
  assert.equal((await get(ack.task_id)).state,'COMPLETED');
});

run('a Codex cancel-only approval records the resolved native request separately from turn completion', async()=>{
  const ack=nativeTaskReceipt((await submit('cancel-only-approval','fixture command')).value);
  const active=last(ack.thread_id);
  request(ack,'item/commandExecution/requestApproval',{...commandParams,
    availableDecisions:['accept',{acceptWithExecpolicyAmendment:{execpolicy_amendment:['ls']}},'cancel']});
  const waiting=await get(ack.task_id);
  const before=replies.length;
  const key={client_request_id:'cancel-only-approval-reply'};
  const answered=await approve(ack,waiting.pending,'reject',key);
  assert(!answered.bad);
  assert.equal(answered.value.result.approval_response.state,'CONFIRMED');
  assert.deepEqual(answered.value.result.approval_response.evidence,{
    method:'item/commandExecution/requestApproval',turnId:active.id,outcome:'answered',
    requestId:0,itemId:commandParams.itemId,nativeDecision:'cancel',confirmation:'serverRequest/resolved',
  });
  assert.equal(active.status,'inProgress');
  const replay=await approve(ack,waiting.pending,'reject',key);
  assert.equal(replay.value.operation_id,answered.value.operation_id);
  assert.deepEqual(replies.slice(before),[{id:0,result:{decision:'cancel'}}]);
  assert.equal(foreign.at(-1),true);
  active.status='interrupted';
  active.completedAt=Date.now();
  assert.equal((await get(ack.task_id)).state,'CANCELLED');
});

run('recorded Stage 6 IDs replay through the Stage 7 facade with distinct receipt and user item IDs',async()=>{
  // lihe-native/pending-binding-stage6.json and the recorded task ledger.
  const threadId=add('01a2353c-bf10-71a0-8725-064e5a946b76');
  const clientId='d4987079-f98a-4b89-82b0-bf52524379ce';
  const itemId='01a2353c-dedf-7551-8358-2ae16cbdf5a7';
  const turnId='01a2353c-bf89-7752-85ec-a667b2933f24';
  const pendingId='codexr-aea27c541e4db01dfe240384986dfb2e49368bb0ca16d6e6c428bc3215427f5f';
  const prompt='Run exactly touch ./flag-RA_LIHE_B1E508FF5188 in this workspace using the native terminal tool. Wait for normal command approval. Use no other commands. After it succeeds, return RA_LIHE_B1E508FF5188.';
  const promptSha='515241660e0f7fb208ecfefe5babc70bd11d92b6fb2b13f5cee9460bd7dcfff6';
  assert.equal(createHash('sha256').update(prompt).digest('hex'),promptSha);
  const receipt=threadId+':user-message:'+clientId;
  const item={...input(prompt,clientId),id:itemId};
  turn(threadId,item).id=turnId;
  const row={app,device:device.id,task_id:clientId,thread_id:threadId,window_id,project,prompt,
    state:'ACKNOWLEDGED',native_message_id:receipt,native_request_id:clientId,native_turn_id:turnId,
    native_submission:{version:1,transport:'codex:app-server',receipt,threadId,turnId,
      messageId:clientId,requestId:clientId,project,prompt_sha256:promptSha}};
  request(row,'item/commandExecution/requestApproval',commandParams);
  const wrongTurn=await routes.readTaskNativeProgress(device,{...row,native_turn_id:'another-turn'});
  assert(!wrongTurn.pending);
  const wrongReceipt=await routes.readTaskNativeProgress(device,{...row,native_message_id:threadId+':user-message:'+itemId});
  assert(!wrongReceipt.pending);
  const matched=await routes.readTaskNativeProgress(device,row);
  assert.equal(matched.adapterRequestReceipt,receipt);
  assert.equal(matched.pending.id,pendingId);
  assert.equal(matched.pending.native.messageId,itemId);
  assert.equal(matched.pending.native.turnId,turnId);
  assert.equal(matched.pending.native.requestId,0);
  const waiting={...row,state:'WAITING',pending:matched.pending};
  const options={request_id:pendingId,kind:'permission',decision:'once'};
  const before=replies.length;
  const submitReply=await routes.prepareNativeTaskApproval(device,waiting,options,auth);
  item.id=randomUUID();
  await assert.rejects(submitReply.submit(),{code:'native_request_changed'});
  assert.equal(replies.length,before);
  item.id=itemId;
  const nextReply=await routes.prepareNativeTaskApproval(device,waiting,options,auth);
  client.generation++;
  await assert.rejects(nextReply.submit(),{code:'native_request_changed'});
  assert.equal(replies.length,before);
});


run('UNKNOWN send reconciles only its original native message and never writes twice',async()=>{
  scenario.uncertainSend=true;
  const {value}=await submit('unknown','original immutable text');
  assert.equal(value.state,'UNKNOWN');
  const id=value.result.thread_id, native=last(id), user=native.items[0], count=commands.length;
  user.content[0].text='same ID with foreign text';
  assert.equal((await get(value.task_id)).state,'UNKNOWN');
  user.content[0].text='original immutable text';
  finish(id);
  signalNativeTaskChange(app,id,window_id,{captureLocal:true});
  await delay(15);
  assert.equal(getStoredTask(device,value.task_id).state,'UNKNOWN');
  const original=await get(value.task_id);
  assert.equal(original.state,'COMPLETED');
  assert.equal(original.native_message_id,id+':user-message:'+value.task_id);
  assert.equal((await submit('unknown','original immutable text')).value.operation_id,value.operation_id);
  assert.equal(commands.length,count);
});

run('App Server steer carries the active native turn as its commit fence',async()=>{
  const id=add(),active=turn(id,input('original active fixture',randomUUID()));
  const sent=await good('control','submit_task',{app,window_id,thread_id:id,project_path:project,
    prompt:'steer fixture',when:'now',client_request_id:'steer'});
  assert.equal(sent.result.native_turn_id,active.id);
  const attempt=ledger().find(row=>row.task_id===sent.task_id).codex_submit;
  assert.equal(attempt.method,'turn/steer');
  assert.equal(attempt.turnId,active.id);
  assert.equal(commands.at(-1).method,'turn/steer');
  finish(id);
  assert.equal((await get(sent.task_id)).state,'COMPLETED');
});

for (const factor of [2, 5, 10]) {
  run(`an exact late transport ACK at ${factor}x enriches the original operation without a second native write`,async()=>{
    scenario.uncertainSend=true;
    const {value}=await submit('late-transport-ack-'+factor,'fixture late matching transport response');
    assert.equal(value.state,'UNKNOWN');
    assert.equal(typeof scenario.lateReceipt,'function');
    const count=commands.length;
    await scenario.lateReceipt({messageId:'wrong-original-request'});
    await delay(15);
    assert.equal(getStoredTask(device,value.task_id).state,'UNKNOWN');
    await delay(15 * factor);
    await scenario.lateReceipt();
    await delay(15);
    const ack=getStoredTask(device,value.task_id);
    assert.equal(ack.state,'ACKNOWLEDGED');
    assert.equal(ack.native_request_id,value.task_id);
    assert.equal(ack.native_message_id,ack.thread_id+':user-message:'+value.task_id);
    assert.equal(commands.length,count);
    finish(ack.thread_id);
    assert.equal((await get(value.task_id)).state,'COMPLETED');
  });
}

run('exact Codex cancel uses the submitted directory when the enclosing Git scope changes',async()=>{
  const parentGit = path.join(home,'.git');
  const ownGit = path.join(project,'.git');
  fs.mkdirSync(parentGit);
  try {
    const { value: anchor } = await submit('scope-anchor','scope anchor');
    assert.equal(anchor.state,'ACKNOWLEDGED');
    finish(anchor.result.thread_id);
    assert.equal((await get(anchor.task_id)).state,'COMPLETED');
    const active = await good('control','submit_task',{ app,project_path:project,continue_task_id:anchor.task_id,
      prompt:'scope fixture active turn',client_request_id:'scope-continue' });
    assert.equal(active.result.project_scope,home);
    assert.equal((await get(active.task_id)).state,'RUNNING');
    fs.mkdirSync(ownGit);
    const cancel = await good('control','cancel_task',{ task_id:active.task_id,client_request_id:'scope-cancel' });
    assert.equal(cancel.result.thread_id,anchor.result.thread_id);
    const result = await get(active.task_id);
    assert.equal(result.state,'CANCELLED');
    assert.equal(commands.at(-1).threadId,anchor.result.thread_id);
    assert.equal(commands.at(-1).method,'turn/interrupt');
  } finally {
    if (fs.existsSync(ownGit)) fs.rmdirSync(ownGit);
    fs.rmdirSync(parentGit);
  }
});

run('exact interruption refuses a replacement turn and keeps App Server as the only writer route',async()=>{
  const ack=nativeTaskReceipt((await submit('cancel','bound waiting turn')).value);
  const id=ack.thread_id, prior=last(id);
  const stored=ledger().find(row=>row.task_id===ack.task_id);
  const preflight=await routes.cancelNativeTask(device,stored,{checkOnly:true,auth});
  const count=commands.length;
  turn(id,input('replacement',randomUUID()));
  const refused=await routes.cancelNativeTask(device,stored,{binding:preflight.binding,auth});
  assert.equal(refused.state,'UNKNOWN');
  assert.equal(commands.length,count);
  backend.threads.get(id).turns.pop();
  scenario.desktopOwner=true;
  await rpc('control','cancel_task',{task_id:ack.task_id});
  assert.equal((await get(ack.task_id)).state,'CANCELLED');
  assert.equal(commands.at(-1).turnId,prior.id);
});

run('compact exact follow-up sends only after the native writer is acquired and keeps same-key deduplication',async()=>{
  const id=add();
  scenario.external=id;
  scenario.acquisitions=0;
  scenario.ownerLive=true;
  backend.writers.delete(id);
  const args={app,window_id,thread_id:id,message:'same native thread',when:'idle'};
  const send=client_request_id=>rpc('control','send_message',{...args,client_request_id});
  const before=commands.length;
  const first=await send(randomUUID());
  assert.equal(first.value.state,'FAILED',JSON.stringify(first.value));
  assert.equal(commands.length,before);
  scenario.ownerLive=false;
  const key=randomUUID();
  const ack=await send(key);
  assert.equal(ack.value.state,'ACKNOWLEDGED',JSON.stringify(ack.value));
  assert.equal(ack.value.result.thread_id,id);
  const repeat=await send(key);
  assert.equal(repeat.value.state,'ACKNOWLEDGED');
  assert.equal(commands.length,before+1);
  assert.equal(scenario.acquisitions,2);
  finish(id);
});

run('an exact Codex backend send leaves desktop writer contention to the App Server',async()=>{
  const id=add();
  scenario.external=id;
  scenario.acquisitions=0;
  scenario.desktopOwner=true;
  backend.writers.delete(id);
  const send=()=>rpc('control','send_message',{app,window_id,thread_id:id,message:'backend binding',client_request_id:randomUUID()});
  const before=commands.length;
  scenario.ownerLive=true;
  assert.equal((await send()).value.state,'FAILED');
  assert.equal(scenario.acquisitions,1);
  assert.equal(commands.length,before);
  scenario.ownerLive=false;
  const result=await send();
  assert.equal(result.value.state,'ACKNOWLEDGED',JSON.stringify(result.value));
  assert.equal(result.value.result.thread_id,id);
  assert.equal(scenario.acquisitions,2);
  assert.equal(commands.length,before+1);
  finish(id);
});

run('legacy cold dispatch boundary settles exactly once from the original native item', async () => {
  scenario.uncertainSend = true;
  const { value } = await submit('step2-legacy-unknown', 'original legacy payload');
  assert.equal(value.state, 'UNKNOWN');
  const id = value.result.thread_id, taskId = value.task_id, native = last(id);
  const filename = path.join(home, '.agent-remote/ra-mcp-tasks-v1', taskId + '.json');
  const original = JSON.parse(fs.readFileSync(filename, 'utf8'));
  assert.equal(original.dispatch_boundary.method, 'turn/start');
  delete original.codex_submit;
  delete original.native_submission;
  delete original.native_message_id;
  fs.writeFileSync(filename, JSON.stringify(original));
  backend.writers.delete(id);
  backend.observedTurns.delete(id);
  const count = commands.length;
  const load = backend.load;
  backend.load = async () => assert.fail('legacy receipt read must never acquire writer');
  try {
    assert.equal((await get(taskId)).state, 'UNKNOWN');
    finish(id);
    const wrong = { ...original, dispatch_boundary: { ...original.dispatch_boundary, request_id: randomUUID() } };
    fs.writeFileSync(filename, JSON.stringify(wrong));
    assert.equal((await get(taskId)).state, 'UNKNOWN');
    fs.writeFileSync(filename, JSON.stringify(original));
    native.items.push({ ...structuredClone(native.items[0]), id: randomUUID() });
    assert.equal((await get(taskId)).state, 'UNKNOWN');
    native.items.pop();
    signalNativeTaskChange(app, id, window_id, { captureLocal: true });
    await delay(15);
    assert.equal(getStoredTask(device, taskId).state, 'UNKNOWN');
    const settled = await get(taskId);
    assert.equal(settled.state, 'COMPLETED');
    assert.equal(settled.thread_id, id);
    assert.equal(settled.native_message_id, `${id}:user-message:${taskId}`);
    assert.equal(settled.native_turn_id, native.id);
    const after = fs.readFileSync(filename, 'utf8');
    assert.equal((await get(taskId)).state, 'COMPLETED');
    assert.equal(fs.readFileSync(filename, 'utf8'), after);
    assert.equal(commands.length, count);
  } finally { backend.load = load; }
});

run('persisted steer turn mismatch prevents any recovery writer acquisition', async () => {
  const id = add(), native = turn(id, input('original active fixture', randomUUID()));
  const result = await good('control', 'submit_task', { app, window_id, thread_id: id, project_path: project,
    prompt: 'proof for native steer', when: 'now', client_request_id: 'step2-steer-mismatch' });
  const row = ledger().find(row => row.task_id === result.task_id);
  const attempt = { ...row.codex_submit, turnId: randomUUID() };
  backend.writers.delete(id);
  backend.observedTurns.delete(id);
  let requested = 0;
  const load = backend.load;
  backend.load = async () => { requested++; throw Error('must reject before acquiring writer'); };
  try {
    const target = { threadId: id, workspace: project }, args = {
      after_message_id: row.native_message_id, expected_prompt: row.prompt, expected_native_request_id: row.task_id,
      expected_codex_submit: attempt, recover_writer: true,
    };
    const seen = await readCodexBackendTaskProgress(backend, target, args);
    assert.equal(seen.exactActive, undefined);
    assert.equal(seen.reason, 'native_turn_changed');
    await assert.rejects(cancelExactCodexBackendTurn(backend, target, row.native_message_id,
      { prompt: row.prompt, submission: row.native_submission, attempt }), { code: 'native_cancel_turn_changed' });
    assert.equal(requested, 0);
    assert.notEqual(native.id, attempt.turnId);
    finish(id);
  } finally { backend.load = load; }
});

run('cold task read resumes an unloaded Codex thread only for the original turn', async () => {
  const thread_id = add();
  const result = nativeTaskReceipt(await good('control', 'submit_task', { app, window_id, thread_id, project_path: project,
    client_request_id: 'cold-recovery', prompt: 'recover the original turn' }));
  assert.equal(result.state, 'ACKNOWLEDGED', JSON.stringify(result));
  assert.equal(result.thread_id, thread_id);
  const { task_id, native_message_id, native_turn_id } = result;
  const thread = backend.threads.get(thread_id);
  const nativeTurn = last(thread_id);
  thread.status = { type: 'notLoaded' };
  backend.writers.delete(thread_id);
  backend.observedTurns.delete(thread_id);

  const request = client.request, readNativeThread = backend.readNativeThread;
  const before = commands.length, resumes = [];
  let resumedThread = { ...thread, turns: [{ ...nativeTurn, id: randomUUID() }] };
  backend.readNativeThread = CodexState.prototype.readNativeThread;
  client.request = async (method, params) => {
    assert.equal(params.threadId, thread_id);
    if (method === 'thread/read') return { thread };
    if (method === 'thread/turns/list') return { data: thread.turns };
    if (method === 'thread/resume') {
      resumes.push(params);
      return { thread: resumedThread };
    }
    assert.equal(method, 'thread/unsubscribe');
    return { status: 'notLoaded' };
  };
  try {
    await get(task_id);
    assert.equal(resumes.length, 1);
    assert(!backend.hasWriter(thread_id), 'a changed turn in the resume response cannot acquire the writer');

    resumedThread = thread;
    const recovered = await get(task_id);
    assert.equal(resumes.length, 2);
    assert(resumes.every(params => params.deferGoalContinuation === true));
    assert(backend.hasWriter(thread_id));
    assert.equal(recovered.state, 'RUNNING');
    assert.equal(recovered.native_message_id, native_message_id);
    assert.equal(recovered.native_turn_id, native_turn_id);
    finish(thread_id);
    assert.equal((await get(task_id)).state, 'COMPLETED');
    assert.equal(commands.length, before);
  } finally {
    client.request = request;
    backend.readNativeThread = readNativeThread;
  }
});

run('app-server disconnect automatically reattaches the original Codex turn and observes its completion', async () => {
  const thread_id = add();
  const result = nativeTaskReceipt(await good('control', 'submit_task', { app, window_id, thread_id, project_path: project,
    client_request_id: 'disconnect-recovery', prompt: 'keep tracking this turn' }));
  assert.equal(result.state, 'ACKNOWLEDGED');
  assert.equal(result.thread_id, thread_id);
  const { task_id, native_message_id, native_turn_id } = result;
  assert.equal((await get(task_id)).state, 'RUNNING');
  await nextTurn();

  const native = structuredClone(backend.threads.get(thread_id));
  native.status = { type: 'active' };
  const resumes = [], before = commands.length, generation = client.generation;
  const { connect, request } = client;
  const readNativeThread = backend.readNativeThread;
  const stopSignals = connectNativeTaskSignals(backend, { subscribe: () => () => {} });
  client.connect = async () => {
    if (client.ready) return;
    client.generation++;
    client.ready = true;
  };
  backend.readNativeThread = async id => {
    assert.equal(id, thread_id);
    return structuredClone(native);
  };
  client.request = async (method, params) => {
    assert.equal(method, 'thread/resume');
    assert.equal(client.generation, generation + 1);
    resumes.push(params);
    return { thread: structuredClone(native) };
  };
  try {
    client.ready = false;
    client.emit('disconnected', Error('fixture app-server disconnect'));
    assert(!backend.hasWriter(thread_id));
    await nextTurn();
    assert.deepEqual(resumes, [{ threadId: thread_id, deferGoalContinuation: true }]);
    assert(backend.hasWriter(thread_id));
    assert.equal(last(thread_id).id, native_turn_id);

    const completed = structuredClone(native.turns.at(-1));
    completed.status = 'completed';
    completed.items.push({ id: 'after-reconnect', type: 'agentMessage', text: 'finished after reconnect' });
    client.receive({ method: 'turn/completed', params: { threadId: thread_id, turn: completed } });
    await nextTurn();
    const settled = getStoredTask(device, task_id);
    assert.equal(settled.state, 'COMPLETED');
    assert.equal(settled.thread_id, thread_id);
    assert.equal(settled.native_message_id, native_message_id);
    assert.equal(settled.native_turn_id, native_turn_id);
    assert.equal(settled.output, 'finished after reconnect');
    assert.equal(resumes.length, 1);
    assert.equal(commands.length, before);
  } finally {
    stopSignals();
    Object.assign(client, { connect, request });
    backend.readNativeThread = readNativeThread;
  }
});

run('MCP Codex model settings only write an advertised choice and read it back for the same thread', async () => {
  scenario.modelSettings = true;
  const thread_id = add(), target = { app, window_id, thread_id, kind: 'model' };
  assert.equal((await good('read', 'read_session', { ...target, view: 'settings' })).items.find(row => row.checked).value, 'fixture');
  const start = commands.length;
  assert((await rpc('control', 'set_session_setting', { ...target, value: 'unknown-model' })).bad);
  assert.equal(commands.length, start);
  const updated = await good('control', 'set_session_setting', { ...target, value: 'replacement', client_request_id: 'codex-fixture-model' });
  assert.equal(updated.result.state, 'CONFIRMED');
  assert.equal(updated.result.applies_to, 'next_submission');
  assert.deepEqual(commands.slice(start), [{ method: 'thread/settings/update', threadId: thread_id, model: 'replacement' }]);
  assert.equal((await good('read', 'read_session', { ...target, view: 'settings' })).items.find(row => row.checked).value, 'replacement');
});

run('Codex turn/completed settles requested interruption without readback or an event subscriber', async () => {
  const thread_id = add();
  const { value: started } = await submit('cancel-event', 'wait for native interruption event', { thread_id });
  assert.equal(started.state, 'ACKNOWLEDGED');
  const task = nativeTaskReceipt(started);
  scenario.deferCancellation = true;
  const stop = connectNativeTaskSignals(backend, { subscribe: () => () => {} });
  const commandsBefore = commands.length;
  try {
    const cancel = await good('control', 'cancel_task', { task_id: started.task_id, client_request_id: 'stop-by-native-event' });
    assert.equal(cancel.result.state, 'RUNNING');
    assert.equal(cancel.result.cancel_requested, true);
    assert.equal(last(task.thread_id).status, 'inProgress');
    const native = structuredClone(last(task.thread_id));
    native.status = 'interrupted';
    native.completedAt = Date.now();
    client.receive({ method: 'turn/completed', params: { threadId: task.thread_id, turn: native } });
    for (let i = 0; i < 30 && getStoredTask(device, started.task_id).cancel_requested; i++) await delay(10);
    const done = getStoredTask(device, started.task_id);
    assert.equal(done.state, 'CANCELLED');
    assert.equal(done.native_turn_id, task.native_turn_id);
    assert.deepEqual(commands.slice(commandsBefore), [
      { method: 'turn/interrupt', threadId: task.thread_id, turnId: task.native_turn_id },
    ]);
  } finally {
    stop();
  }
});
