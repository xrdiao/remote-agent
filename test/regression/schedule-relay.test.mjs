import test from 'node:test';
import assert from 'node:assert/strict';
import {pumpRelay} from '../../server/hub/schedule-relay.mjs';

const job = () => ({id:'independent',relay:{from:'first',to:'second',local:'/public/mail',remote:'/public/worker'}});
const page = (...files) => ({entries:files.map(name => ({type:'file', name}))});
const completed = {state:'SUCCEEDED',current_transfer:{state:'COMPLETED',total:19}};
const save = async () => {};

test('relay skips unrelated files, handles startup and drains replies before terminal', async () => {
  let row = job();
  const writes = [];
  const pages = [{error:'path_not_found'}, {entries:[{name:'request-0000.json',type:'symlink-denied'}],next_cursor:'request-0000.json'},
    page('private.json','request-10001.json','terminal.json'),{error:'device_offline'},
    page('response-10000.json'),page('response-10001.json'),page('request-10001.json','terminal.json')];
  async function call(target,action,params,key) {
    if (action === 'list_files') {
      if (pages.length === 5) assert.equal(params.cursor,'request-0000.json');
      return pages.shift();
    }
    assert.equal(action,'transfer_file');
    writes.push([target,params.source_path,params.destination_path,key]);
    return completed;
  }
  for (let i=0;i<7;i++) {
    const r = await pumpRelay(row,call,save);
    assert.equal(r.done,i===6);
    assert.equal(r.error,undefined);
    row = structuredClone(row);
  }
  assert.deepEqual(writes,[
    ['second','/public/mail/request-10001.json','/public/worker/inbox/request-10001.json','relay-request-10001.json'],
    ['first','/public/worker/outbox/response-10001.json','/public/mail/response-10001.json','relay-response-10001.json'],
    ['second','/public/mail/terminal.json','/public/worker/inbox/terminal.json','relay-terminal.json'],
  ]);
  assert.equal(row.relay_state.bytes,57);
  assert.equal(row.relay_state.files,3);
  assert.equal((await pumpRelay(row,assert.fail,save)).done,true);
});

test('restart after lost transfer reply reconciles by original key and resumes only a confirmed pause', async () => {
  let row = job(), archived, key;
  const persist = async () => { archived = structuredClone(row); };
  let submitted = 0, probes = 0, resumes = 0;
  async function call(target,action,params,request) {
    assert.equal(target,action==='list_files'?'first':'second');
    if (action==='list_files') return page('terminal.json');
    if (action==='transfer_file') {
      assert.equal(archived.relay_state.pending.name,'terminal.json');
      key = request;
      submitted++;
      throw Error('lost reply');
    }
    if (action==='manage_transfer') {
      resumes++;
      assert.deepEqual(params,{op:'resume',transfer_id:'original'});
      return {state:'SUCCEEDED'};
    }
    assert.equal(action,'operation_status');
    if (!probes++) {
      assert.equal(request,key);
      assert.equal(params.action,'transfer_file');
      return {state:'UNKNOWN',operation_id:'original'};
    }
    assert.equal(params.operation_id,'original');
    return probes===2 ? {current_transfer:{state:'PAUSED'}} : completed;
  }
  await assert.rejects(pumpRelay(row,call,persist),/lost reply/);
  row = archived;
  for (let i=0;i<3;i++) assert.equal((await pumpRelay(row,call,persist)).done,i===2);
  assert.deepEqual([submitted,probes,resumes],[1,3,1]);
});

test('unknown without operation id never resends on an ambiguous lookup', async () => {
  const row = job();
  let writes = 0;
  const call = async (_,action) => {
    if (action==='list_files') return page('terminal.json');
    if (action==='transfer_file') { writes++; return {state:'UNKNOWN'}; }
    return {error:'operation_not_found'};
  };
  await pumpRelay(row,call,save);
  for (let i=0;i<3;i++) assert.equal((await pumpRelay(row,call,save)).error,'operation_not_found');
  assert.equal(writes,1);
});
