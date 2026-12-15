import test from 'node:test';
import assert from 'node:assert/strict';
import { nodeDecisionView, readOnlyNodeView, filterNodeViews, readOnlyAppView } from '../../server/hub/node-directory.mjs';
import { nativeModelCatalog } from '../../server/integrations/ra-mcp/host-resources.mjs';
const app = { app:'codex', ready:true, can_create_task:true, available:2, limit:3 };
const node = { effective_access:'control', ready_apps:['codex'], applications:[app] };
test('control, delegated read, physical capacity and uncertain occupancy stay distinct', () => {
  const [live] = filterNodeViews([node],{});
  assert.deepEqual(live.applications[0],{...app,physical_slots:2,authorized_limit:3});
  const read = readOnlyNodeView(live);
  assert.equal(read.applications[0].available,0);
  assert.equal(read.applications[0].authorized_limit,0);
  assert.equal(readOnlyNodeView(read).applications[0].physical_slots,2);
  assert.deepEqual(filterNodeViews([read],{capability:'core_task'}),[]);
  for (const [change,expected] of [[{capacity_unconfirmed:true},null],[{dispatchable:false},0],[{can_create_task:false},0],[{available:0},0]]) {
    assert.equal(filterNodeViews([{...node,applications:[{...app,...change}]}],{})[0].applications[0].available,expected);
  }
  const row = readOnlyAppView({available:true,dispatch:{remaining_slots:2,limit:3,fusion_workers:{remaining_slots:1}}});
  assert.equal(row.available,true);
  assert.equal(row.dispatch.remaining_slots,0);
  assert.equal(row.dispatch.fusion_workers.remaining_slots,0);
  assert.equal(row.dispatch.fusion_workers.physical_slots,1);
});
test('explicit model request preserves effort options, ordinary discovery avoids native CLI', async () => {
  let calls=0;
  const provider=()=>({resourceModels:()=>[],explicitResourceModels:()=>{calls++;return [{id:'m',efforts:['low']}];}});
  assert.equal((await nativeModelCatalog('agy',provider,AbortSignal.timeout(500))).source,'unobserved');
  assert.equal(calls,0);
  assert.deepEqual((await nativeModelCatalog('agy',provider)).items,[{id:'m',name:'m',efforts:['low']}]);
  assert.equal(calls,1);
});

test('a single executor must match all filters, including positive observed capacity', () => {
  const live = {...node, online:true, capability_state:'observed', applications:[
    app,{...app, app:'agy', available:0, scoped_execution:true},{...app, app:'devin', capacity_unconfirmed:true}]};
  const select = (row, args={}) => filterNodeViews([row],{dispatchable:true,...args});
  assert.deepEqual(select(live)[0].applications.map(a=>a.app),['codex']);
  assert.deepEqual(select(live,{capability:'scoped_execution'}),[]);
  assert.deepEqual(select(live,{app:'agy'}),[]);
  assert.deepEqual(select({...live, capability_state:'unknown'}),[]);
  assert.deepEqual(select(readOnlyNodeView(live)),[]);
  const hardware={gpus:[{name:'demo',memory_total_mib:100,memory_used_mib:40,utilization_pct:12}]};
  const view=nodeDecisionView({...select(live)[0],hardware,build:{sha256:'omitted'}});
  assert.deepEqual(view.gpus,[{name:'demo',free_mib:60,utilization_pct:12}]);
  assert.deepEqual(view.applications,[{app:'codex',available:2}]);
  assert(!view.build && !view.ready_apps);
});
