import { hubDigest } from './protocol.mjs';

const states = ['blocked','completed','failed','stopped'];
const replay = ['retained','from_now'];
const scheduleId = { type:'string', pattern:'^[0-9a-f]{64}$' };
const node = { type:'string', pattern:'^[0-9a-f]{16}$' };
const definition = {
  name:'schedule.status',
  description:'An owned Hub schedule is blocked or finished. Select schedule_id and the first job’s computer ID as target. Read schedule_status for details.',
  delivery:['webhook'],
  inputSchema:{ type:'object', additionalProperties:false, required:['target','schedule_id'],
    properties:{ target:node, schedule_id:scheduleId, replay:{ type:'string',enum:replay,default:'retained' } } },
  payloadSchema:{ type:'object',additionalProperties:false,required:['computer_id','schedule_id','state','terminal'],
    properties:{ computer_id:node, schedule_id:scheduleId, state:{type:'string',enum:states}, terminal:{type:'boolean'} } },
};
const valid = (value, schema) => typeof value === 'string' && new RegExp(schema.pattern).test(value);

export function scheduleEventFeed(store, events) {
  const matches = (filters, data) => filters.target === data.computer_id && filters.schedule_id === data.schedule_id;
  const accepts = ({type,data,source_key}) => type === 'schedule_event' && !!source_key
    && valid(data?.schedule_id,scheduleId) && data.schedule_id === data.task_id
    && states.includes(data.state) && data.name === 'schedule.' + data.state
    && Number.isSafeInteger(data.at) && !!data.hub_event_owner;
  const project = ({computer_id,source_key,event_id,data}) => ({
    name:definition.name, owner:data.hub_event_owner, sourceKey:source_key, at:data.at,
    event:{ eventId:'evt_' + hubDigest(event_id),name:definition.name,cursor:null,
      timestamp:new Date(data.at).toISOString(),data:{ computer_id,schedule_id:data.schedule_id,
        state:data.state,terminal:data.state !== 'blocked' } },
  });
  return {
    definition, accepts, matches, project,
    filters(args) {
      if (!valid(args?.target,node) || !valid(args.schedule_id,scheduleId)
          || Object.keys(args).some(key => !Object.hasOwn(definition.inputSchema.properties,key))
          || args.replay !== undefined && !replay.includes(args.replay)) return;
      const key = store.computer(args.target)?.public;
      return { target:args.target,schedule_id:args.schedule_id,replay:args.replay ?? 'retained',
        ...(key && { source_key:hubDigest(key) }) };
    },
    async authorize(owner, filters) {
      const row = await store.scheduleGet(filters.schedule_id);
      return !!filters.source_key && row?.owner === owner.device && row.client === owner.client
        && row.jobs[0]?.target === filters.target && row.keys[filters.target] === filters.source_key;
    },
    async *pending(subscriptions) {
      if (!subscriptions.length) return;
      const eligible = event => accepts(event) && subscriptions.some(({owner,filters,replayAfter}) =>
        owner.device === event.data.hub_event_owner && event.source_key === filters.source_key
        && (!Number.isFinite(replayAfter) || event.data.at >= replayAfter)
        && matches(filters,{computer_id:event.computer_id,schedule_id:event.data.schedule_id}));
      let cursor = 0;
      while (true) {
        const page = await events.replay(cursor,eligible,128);
        for (const event of page.events) yield project(event);
        if (page.events.length < 128 || page.cursor === cursor) return;
        cursor = page.cursor;
      }
    },
  };
}
