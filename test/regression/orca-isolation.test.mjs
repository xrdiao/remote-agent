import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from 'node:test';
import { connectRustStdio } from '../../server/core/rust-client.mjs';
const fixtureHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ra-isolation-profile-'));
after(() => fs.rm(fixtureHome,{recursive:true,force:true}));
os.homedir = () => fixtureHome;
syncBuiltinESMExports();
const { compactDefinitions, describeActions, hubToolDefinitions } = await import('../../server/integrations/ra-mcp/compact.mjs');
const { startSelfAdaptation, submitFeedback, readFeedbackProgress } = await import('../../server/core/self-adaptation.mjs');
const { publishTaskEvent } = await import('../../server/core/task-events.mjs');
const { executeHubWorker } = await import('../../server/fusion/hub-worker.mjs');
const { fusionProject } = await import('../../server/fusion/state.mjs');

test('Orca isolation and leases have Relay and Hub action descriptions', () => {
  for (const tools of [compactDefinitions, hubToolDefinitions]) {
    for (const action of ['submit_task', 'lease_file', 'release_file']) {
      const described = describeActions({ action, detail: true }, tools);
      const data = described.structuredContent ?? JSON.parse(described.content[0].text);
      assert.ok(data.required.includes('client_request_id'), JSON.stringify(data));
      assert.ok(Array.isArray(data.optional));
      assert.ok(data.examples.length > 0);
      assert.ok(data.hint);
      // Samples with placeholder paths must never be offered as live writes.
      if (action === 'submit_task') assert.deepEqual(data.next_call,
        { name:'ra_read', arguments:{ action:'list_app_capabilities' } });
      else assert.equal(data.next_call, undefined);
    }
  }
});

test('Fusion routes isolation to the selected Core and consumes the integration result', async () => {
  const target = '1234567812345678';
  const project = fusionProject('/authorized/dev','ra-hub:' + target,'linux');
  const calls = [];
  const workerPath = '/authorized/dev/.runtime/ra-isolation/worker';
  const result = await executeHubWorker({
    call: async (computer,action,params) => {
      assert.equal(computer,target);
      calls.push({action,params});
      if (action === 'submit_task') return {task_id:'worker-task'};
      assert.equal(action,'get_task');
      return {task_id:'worker-task',app:'codex',state:'COMPLETED',project:workerPath,
        isolated_workspace:{mode:'worktree',source:project.root,path:workerPath},
        integration:{state:'FAILED',result:{output:'fixture rebase conflict'}}};
    },
    project,app:'codex',attemptId:'fixture-attempt',prompt:'Worker goal', access:'write',paths:['.'],
    mode:'core',isolation:'worktree',base:'release-base',targetBranch:'dev',previousTaskId:'past-task',
    expectedThreadId:'past-thread',onSubmitting:()=>{},onTaskId:()=>{},onWaiting:()=>{},
  });
  assert.deepEqual(calls[0], {action:'submit_task',params:{app:'codex',project_path:project.root,
    prompt:'Worker goal',client_request_id:'fusion-worker:fixture-attempt',exact_project:true,
    isolation:'worktree',base:'release-base',target_branch:'dev',session_policy:'new'}});
  assert.equal(result.completed,false);
  assert.equal(result.error,'isolation_merge_failed');
  assert.equal(result.text,'fixture rebase conflict');
});

const binary = process.env.RA_ISOLATION_TEST_CORE;
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME:'Isolation fixture', GIT_COMMITTER_NAME:'Isolation fixture',
    GIT_AUTHOR_EMAIL:'fixture@example.invalid', GIT_COMMITTER_EMAIL:'fixture@example.invalid' }
}).trim();

test('Orca Core integrates two workers in order and preserves a real rebase conflict', { skip: !binary, timeout: 180000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ra-isolation-test-'));
  t.after(async () => {
    if (!process.env.RA_ISOLATION_KEEP_FIXTURE) await fs.rm(root, { recursive:true, force:true });
  });
  const source = path.join(root,'dev');
  const origin = process.env.RA_ISOLATION_TEST_REPOSITORY ?? process.cwd();
  const originalDev = git(origin,'rev-parse','refs/heads/dev');
  const original = git(origin,'rev-parse',process.env.RA_ISOLATION_TEST_BASE ?? 'refs/heads/dev');
  const main = path.join(root,'main');
  git(root,'clone','--no-local','--branch','main','--',origin,main);
  const mainBaseline = git(main,'rev-parse','HEAD');
  git(main,'worktree','add','-b','dev',source,original);
  git(source,'config','user.name','Isolation fixture');
  git(source,'config','user.email','fixture@example.invalid');

  const catalog = [{id:'codex',enabled:true,allowMissingWindow:true,routes:[{transportId:'codex-backend',windowless:true}]}];
  const child = spawn(binary, ['--transport','stdio','--database',path.join(root,'core.sqlite'),
    '--driver-catalog',JSON.stringify(catalog)], {stdio:['pipe','pipe','inherit'],env:{...process.env,
      GIT_AUTHOR_NAME:'Isolation fixture',GIT_COMMITTER_NAME:'Isolation fixture',
      GIT_AUTHOR_EMAIL:'fixture@example.invalid',GIT_COMMITTER_EMAIL:'fixture@example.invalid'}});
  const armed = new Set();
  const terminalOutput = new Map();
  const submissions = [];
  const client = await connectRustStdio(child, async ({method,params}) => {
    const { task, task_id, operation_id, attempt_id } = params;
    const identity = {task_id,operation_id,attempt_id,native_request_id:task?.native_request_id};
    if (method === 'driver_execute') {
      submissions.push({task_id,attempt_id,path:task.project,branch:task.isolated_workspace.branch});
      return {result:{...identity,app:'codex',project_path:task.project,thread_id:task_id,transport:'codex-backend',
        native_message_id:task_id,state:'ACKNOWLEDGED'}};
    }
    if (method === 'driver_observe') {
      return {result:{...identity,exact:true,thread_id:task.thread_id,native_message_id:task.native_message_id,
        state:armed.has(task_id) ? 'COMPLETED' : 'ACKNOWLEDGED',output:terminalOutput.get(task_id) ?? ''}};
    }
    if (method === 'driver_isolation_authorize') return {result:{authorized:true}};
    throw Error(method);
  });
  t.after(() => client.close());
  const request = (action, params, principal = 'fixture') => client.request(action, { ...params,
    authority:{action,principal_id:principal,device_id:'fixture-device',computer_id:'fixture-computer',
      authorization_ref:'mcp-oauth',workspace_scope:source} });
  const input = {app:'codex',project_path:source,prompt:'Integration fixture',base:original,target_branch:'dev'};
  const taskIDs = [];
  const dependencies = process.env.RA_ISOLATION_TEST_DEPS ?? path.join(origin,'node_modules');
  const fixtureDependencies = path.join(source,'node_modules');
  await fs.cp(await fs.realpath(dependencies),fixtureDependencies,{recursive:true,
    filter:entry => !entry.includes(path.sep + '@anthropic-ai') && !entry.includes(path.sep + '.cache')});
  async function workerChange(effect, file, content, message) {
    await fs.cp(path.join(fixtureDependencies,'@xterm'),path.join(effect.path,'node_modules','@xterm'),{recursive:true});
    await fs.writeFile(path.join(effect.path,file),content + '\n');
    const base = git(effect.path,'rev-parse','HEAD');
    git(effect.path,'update-index','--add','--',file);
    const tree = git(effect.path,'write-tree');
    const commit = git(effect.path,'commit-tree',tree,'-p',base,'-m',message);
    git(effect.path,'update-ref','HEAD',commit,base);
  }
  const forbidden = {...input,isolation:'worktree',target_branch:'main',client_request_id:'outside-branch'};
  const denied = await request('submit_task',forbidden);
  const denialReceipt = await request('operation_status',{action:'submit_task',client_request_id:forbidden.client_request_id,mcp_v3:true});
  assert.equal(denialReceipt.operation.error,'invalid_isolation_target_branch');
  assert.equal((await request('submit_task',forbidden)).operation.operation_id,denied.operation.operation_id);
  assert.equal(submissions.length,0);
  const trials = [
    ['worktree','orca-c-first.txt','first'],
    ['clone','orca-c-second.txt','second'],
    ['worktree','orca-c-first.txt','conflicting change'],
  ];
  for (const [index,[isolation,file,content]] of trials.entries()) {
    const params = {...input,isolation,client_request_id:'submit-' + index};
    const first = await request('submit_task',params);
    const id = first.task.task_id;
    const replay = await request('submit_task',params);
    assert.equal(replay.task.task_id,id);
    const effect = submissions.find(row => row.task_id === id);
    assert.ok(effect);
    if (isolation === 'clone') {
      for (const key of ['user.name','user.email'])
        assert.equal(git(effect.path,'config','--local','--get',key), git(source,'config','--local','--get',key));
    }
    await workerChange(effect,file,content,'Fixture change ' + index);
    taskIDs.push(id);
    await request('worker_result',{task_id:id,dispatch_id:effect.attempt_id,status:'succeeded',
      client_request_id:'worker-result-' + index});
  }
  assert.equal(submissions.length, 3);
  for (const task_id of taskIDs) {
    armed.add(task_id);
    const task = await request('get_task',{task_id,mcp_v3:true});
    assert.equal(task.task.state,'COMPLETED');
  }
  async function integrated(task_id) {
    for (let i = 0; i < 900; i++) {
      const {task} = await request('get_task',{task_id,mcp_v3:true,observe:false});
      if (['COMPLETED','FAILED','UNKNOWN'].includes(task.integration?.state)) return task.integration;
      await delay(100);
    }
    throw Error('merge did not reach a terminal state');
  }
  const first = await integrated(taskIDs[0]);
  const second = await integrated(taskIDs[1]);
  const third = await integrated(taskIDs[2]);
  console.log(JSON.stringify({root,original,submissions,first,second,third}));
  assert.equal(first.state,'COMPLETED',JSON.stringify(first));
  assert.equal(second.state,'COMPLETED',JSON.stringify(second));
  assert.match(first.result.check_output,/npm|syntax/);
  assert.match(second.result.check_output,/npm|syntax/);
  assert.equal(first.result.previous,original);
  assert.equal(second.result.previous,first.result.commit);
  assert.equal(first.result.cleanup_error,null);
  assert.equal(second.result.cleanup_error,null);
  assert.equal(third.state,'FAILED');
  assert.match(third.result.output,/CONFLICT/);
  assert.equal(await fs.readFile(path.join(source,'orca-c-first.txt'),'utf8'),'first\n');
  assert.equal(await fs.readFile(path.join(source,'orca-c-second.txt'),'utf8'),'second\n');
  assert.equal(git(source,'status','--porcelain'),'');
  assert.equal(git(origin,'rev-parse','refs/heads/dev'),originalDev);
  assert.equal(git(main,'rev-parse','HEAD'),mainBaseline);
  assert.equal(git(main,'status','--porcelain'),'');
  const leaseInput = {project_path:source,path:'orca-c-first.txt',ttl_ms:5000,client_request_id:'lease-1'};
  const lease = await request('lease_file',leaseInput);
  const receipt = await request('operation_status',{operation_id:lease.operation_id,mcp_v3:true});
  assert.equal((await request('lease_file',leaseInput)).operation_id,lease.operation_id);
  assert.equal(receipt.operation.state,'COMPLETED');
  const leaseId = receipt.operation.result.lease_id;
  const busy = await request('lease_file',leaseInput,'other');
  const busyReceipt = await request('operation_status',{action:'lease_file',client_request_id:'lease-1',mcp_v3:true},'other');
  assert.equal(busyReceipt.operation.id,busy.operation_id);
  assert.equal(busyReceipt.operation.error,'file_lease_held');
  const release = {project_path:source,path:'orca-c-first.txt',lease_id:leaseId,client_request_id:'release-1'};
  await request('release_file',release,'other');
  assert.equal((await request('operation_status',{action:'release_file',client_request_id:'release-1',mcp_v3:true},'other')).operation.error,'file_lease_not_found');
  await request('release_file',release);
  assert.equal((await request('operation_status',{action:'release_file',client_request_id:'release-1',mcp_v3:true})).operation.result.released,true);
  await request('lease_file',{...leaseInput,ttl_ms:1000,client_request_id:'expiring'});
  await delay(1100);
  const afterExpiry = await request('lease_file',{...leaseInput,client_request_id:'after-expiry'},'other');
  assert.equal((await request('operation_status',{operation_id:afterExpiry.operation_id,mcp_v3:true},'other')).operation.state,'COMPLETED');
  const mailbox = [];
  for (let i = 0; i < 6; i++)
    mailbox.push(await request('mail_read',{client_request_id:'mail-' + i}));
  assert.ok(JSON.stringify(mailbox).includes('Git integration FAILED'));
  const feedback = [];
  if (process.env.RA_ISOLATION_TEST_FEEDBACK) {
    const stop = startSelfAdaptation(client,{deviceId:'fixture-device',projectPath:source,app:'codex',
      batchSize:1},() => 'fixture-computer',() => true);
    t.after(stop);
    let cursor = 0;
    for (let index = 0; index < 2; index++) {
      const id = 'feedback-isolation-' + index;
      await submitFeedback({id:'fixture-device'},{operation_id:id,description:'Isolated fixture feedback'}, {controllerClient:'fixture'});
      publishTaskEvent({name:'feedback.received'});
      for (let i = 0; i < 100 && submissions.length === 3 + index; i++) await delay(100);
      const effect = submissions[3 + index];
      assert.ok(effect);
      await workerChange(effect,'orca-c-feedback-' + index + '.txt','feedback ' + index,'Fixture feedback ' + index);
      const principal = 'pwa:fixture-device';
      await request('worker_result',{task_id:effect.task_id,dispatch_id:effect.attempt_id,status:'succeeded',
        client_request_id:'feedback-worker-result-' + index},principal);
      terminalOutput.set(effect.task_id,'RA_FEEDBACK_RESULT ' + JSON.stringify([{id,disposition:'candidate',summary:'Isolated dev check passed'}]));
      armed.add(effect.task_id);
      await request('get_task',{task_id:effect.task_id,mcp_v3:true},principal);
      let integrated, result;
      for (let i = 0; i < 900; i++) {
        const page = await client.request('delivery_list',{after:cursor});
        for (const event of page.events) publishTaskEvent(event);
        cursor = page.cursor;
        result = await readFeedbackProgress(id);
        if (result?.processing_state === 'resolved') {
          integrated = (await request('get_task',{task_id:effect.task_id,mcp_v3:true,observe:false},principal)).task.integration;
          break;
        }
        await delay(100);
      }
      assert.equal(result?.resolution?.disposition,'candidate',JSON.stringify({result,integrated}));
      assert.equal(integrated.state,'COMPLETED');
      feedback.push({effect,result,integrated});
    }
    assert.notEqual(feedback[0].effect.path,feedback[1].effect.path);
    assert.equal(git(origin,'rev-parse','refs/heads/dev'),originalDev);
    assert.equal(git(main,'rev-parse','HEAD'),mainBaseline);
    assert.equal(git(source,'status','--porcelain'),'');
  }
  const tampered = await request('submit_task',{...input,base:git(source,'rev-parse','HEAD'),isolation:'worktree',client_request_id:'check-tampering'});
  const effect = submissions.find(row => row.task_id === tampered.task.task_id);
  const manifest = JSON.parse(await fs.readFile(path.join(effect.path,'package.json'),'utf8'));
  delete manifest.scripts.check;
  await workerChange(effect,'package.json',JSON.stringify(manifest,null,2),'Fixture removes required check');
  await request('worker_result',{task_id:effect.task_id,dispatch_id:effect.attempt_id,status:'succeeded',client_request_id:'check-tampering-result'});
  armed.add(effect.task_id);
  await request('get_task',{task_id:effect.task_id,mcp_v3:true});
  const checkTampering = await integrated(effect.task_id);
  assert.equal(checkTampering.state,'FAILED');
  assert.match(checkTampering.result.output,/required by the target branch/);
  assert.equal(git(source,'status','--porcelain'),'');
  console.log(JSON.stringify({root,original,submissions,first,second,third,lease:receipt,busy:busyReceipt,mailbox,feedback,checkTampering}));
});
