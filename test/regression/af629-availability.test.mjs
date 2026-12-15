import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchAvailability, recentInference, modelAvailability } from '../../server/agents/executor-availability.mjs';
import { hostAgentsView } from '../../server/integrations/ra-mcp/capability-query.mjs';
import { resolveAgentCapabilities } from '../../server/agents/capabilities.mjs';
import { readOnlyNodeView, filterNodeViews, resourceDirectory, directoryResult } from '../../server/hub/node-directory.mjs';

const at = 2000000;
const good = { state:'succeeded', at, model:'a' };
const retry = { state:'temporarily_unavailable', at:at+1, requested_model:'a', reason:'native_provider_retry' };
const agent = { app:'opencode', ready:true, can_create_task:true, remaining_slots:2, recent_inference:[good] };
const node = { online:true, effective_access:'control', capability_state:'observed',
  applications:[agent], agents:[agent], ready_apps:['opencode'] };

test('connected transport and a static declaration cannot prove an action or a dispatch slot', () => {
  const declared = { send:true, steer:false };
  const caps = resolveAgentCapabilities(declared, { ready:true });
  assert.equal(caps.send.status, 'unobserved');
  assert.equal(caps.send.available, null);
  const outage = resolveAgentCapabilities({}, {observed:{send:{available:false}}}).send;
  assert.equal(outage.status, 'temporarily_unavailable');
  assert.equal(outage.supported, null);
  assert.equal(caps.steer.status, 'unsupported');
  assert.equal(resolveAgentCapabilities(declared, { ready:false }).send.available, false);
  assert.equal(resolveAgentCapabilities(declared, { ready:true, observed:{send:{available:true}} }).send.available, true);
  assert.equal(dispatchAvailability(agent, agent), true);
  assert.equal(dispatchAvailability(agent, {remaining_slots:null, available:2}), null);
  assert.equal(dispatchAvailability(agent, {remaining_slots:2, caller_complete:false}), null);
  assert.equal(dispatchAvailability(agent, {remaining_slots:0}), false);
  assert.equal(dispatchAvailability({...agent,can_create_task:false}, agent), false);
});

test('specific failures mask older successes without taking unrelated models offline', () => {
  const other = { ...good, model:'b' };
  const rows = [retry,good,other];
  const samples = recentInference(rows, at+10);
  assert.deepEqual(samples, [retry,other]);
  assert.deepEqual(recentInference(rows, at+300002), [other]);
  assert.deepEqual(recentInference(rows, at+1800001), []);
  assert.deepEqual(recentInference([{...good,at:at+2}, ...rows],at+3).map(s=>s.state), ['succeeded','succeeded']);
  const catalog = {items:['a','b','c'].map(id=>({id}))};
  const long = modelAvailability({items:[...Array.from({length:20},(_,i)=>({id:String(i)})),...catalog.items]}, samples);
  assert.equal(long.items.length,12);
  assert.deepEqual(long.items.slice(0,2).map(m=>m.id), ['b','a']);
  assert.deepEqual(modelAvailability(catalog,samples).items.map(m=>m.inference.state),
    ['temporarily_unavailable','succeeded','unobserved']);
  assert.equal(modelAvailability(catalog,[{state:'succeeded',requested_model:'a',at}]).items[0].inference.state,'unobserved');
});

test('strict selection requires authority, live capacity and matching evidence and emits one application list', () => {
  const strict = nodes => filterNodeViews(nodes,{model:'a'});
  const withAgent = fields => ({...node, applications:[{ ...agent, ...fields }]});
  assert.deepEqual(strict([readOnlyNodeView(node), {...node,online:false}, {...node,capability_state:'unknown'},
    withAgent({remaining_slots:null}),withAgent({remaining_slots:0}),withAgent({recent_inference:[retry]}),
    withAgent({recent_inference:[{state:'succeeded',requested_model:'a',at}]})]), []);
  const nodes = strict([node]);
  assert.equal(nodes.length,1);
  for (const detail of [true,false]) {
    const [row] = directoryResult({nodes},detail).nodes;
    assert.equal(row.agents,undefined);
    assert.equal(row.ready_apps,undefined);
    assert.deepEqual(row.applications[0].inference, good);
    assert.equal(row.applications[0].recent_inference,undefined);
    if (!detail) assert.equal(row.applications[0].available,2);
  }
  assert.equal(resourceDirectory(node).agents[0].recent_inference,undefined);
  assert.deepEqual(resourceDirectory(node,true).agents[0].recent_inference,[good]);
  assert.deepEqual(resourceDirectory({agents:[{...agent,ready:false,state:'ready'}]}).agents,[]);
});

test('exact model focus precedes summary limits and carries only matching observations', () => {
  const failures = Array.from({length:20}, (_,n)=>({...retry,requested_model:'busy/'+n}));
  const agents = [{...agent,recent_inference:[...failures,good]}];
  const summary = hostAgentsView({agents},false).agents[0].recent_inference;
  assert.equal(summary.length,12);
  assert.deepEqual(summary.at(-1),good);
  for (const detail of [false,true]) {
    const lookup = model => hostAgentsView({agents},detail,{model}).agents[0].recent_inference;
    assert.deepEqual(lookup('a'),[good]);
    assert.deepEqual(lookup('busy/17'),[failures[17]]);
    assert.equal(lookup('not-used'),undefined);
  }
});

test('a request alone does not override a model receipt or restore a failed model', () => {
  const request = {state:'succeeded',requested_model:'a',at:at+2};
  assert.deepEqual(recentInference([request,good],at+3),[request,good]);
  assert.deepEqual(recentInference([retry,{...request,at}],at+3),[retry]);
  assert.deepEqual(recentInference([request,retry,good],at+3),[request,retry]);
  const excluded = {};
  const withAgent = fields => ({...node,applications:[{...agent,...fields}]});
  const nodes = filterNodeViews([readOnlyNodeView(node),{...node,online:false},withAgent({remaining_slots:0}),
    withAgent({recent_inference:[request]}),withAgent({recent_inference:[]}),withAgent({recent_inference:[retry]})],
    {model:'a'},excluded);
  assert.deepEqual(nodes,[]);
  assert.deepEqual(directoryResult({nodes,excluded}).excluded, {no_control:1,offline:1,no_confirmed_slot:1,
    model_unconfirmed:1,no_verified_result:1,temporarily_unavailable:1});
  assert.equal(directoryResult({nodes:[node],excluded}).excluded,undefined);
});
