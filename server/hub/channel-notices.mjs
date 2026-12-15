
import { hubDigest, hubPacket } from './protocol.mjs';

export const channelNoticeEvent = 'channel_notice';

const str = maxLength => ({ type: 'string', minLength: 1, maxLength });
const id = { type: 'string', pattern: '^[0-9a-f-]{36}$' };
const routeId = { ...str(80), pattern: '^[A-Za-z0-9_.-]+$' };
const listRoutes = (params = {}) => ({ name: 'ra_read', arguments: { action: 'list_channel_routes', params } });
const request = { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,160}$' };
const schema = (description, properties, required, params) => ({
  description, inputSchema: { type: 'object', additionalProperties: false, properties, required },
  examples: [{ goal: description, params }],
});
export const channelNoticeContracts = {
  list_channel_routes: schema('List external routes you can publish to. Omit target. Use route_id with publish_channel_notice.',
    { after_route_id: routeId, limit: { type: 'integer', minimum: 1, maximum: 100 } }, [], {}),
  pull_channel_notices: schema('Read your owner-configured channel notification feed without changing task or mailbox state.',
    { agent_id: id, session_key: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      cursor: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } }, ['agent_id','session_key'],
    { agent_id: '00000000-0000-4000-8000-000000000001', session_key: '0'.repeat(64), cursor: 0 }),
  publish_channel_notice: schema('Publish an external result to a Hub route from list_channel_routes. Omit target.',
    { route_id: routeId, text: str(3200), client_request_id: request,
      artifacts: { type: 'array', maxItems: 8, items: { type: 'object', additionalProperties: false,
        required: ['path','sha256'], properties: { path: str(2048), sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' } } } } },
    ['route_id','text','client_request_id'], { route_id: 'experiment', text: 'Report saved', client_request_id: 'report-1' }),
};

const taskTerminals = new Set(['task.completed','task.failed','task.cancelled']);
const fusionTerminals = new Set(['completed','failed','cancelled']);

function kindOf(event) {
  if (event.type === channelNoticeEvent) return 'external';
  if (event.type !== 'task_event') return;
  if (event.data.name === 'fusion.main_terminal' && fusionTerminals.has(event.data.state)) return 'fusion';
  if (event.data.name === 'gate.requires_human') return event.data.run_id ? 'fusion' : 'task';
  if (taskTerminals.has(event.data.name)) return 'task';
}

export async function dispatchChannelNotice({ store, events, nodeAccess, actor, action, params, authorized }) {
  try {
    if (action === 'list_channel_routes') {
      if (actor.scope !== 'control') return hubPacket({ routes: [], required_scope: 'ra:control',
        hint: 'Your current access is read-only. Publishing requires control access.' });
      const { after_route_id = '', limit = 30 } = params;
      const available = await store.channelRoutes(actor.id);
      if (!authorized()) return hubPacket({ error: 'authentication_required' });
      const page = available.filter(row => row.route_id > after_route_id)
        .sort((a, b) => a.route_id < b.route_id ? -1 : a.route_id > b.route_id ? 1 : 0);
      const routes = page.slice(0, limit);
      return hubPacket({ routes,
        ...(!available.length && { hint: 'No publishable routes. Ask the Hub owner to configure an external route with result sharing for this caller.' }),
        ...(page.length > limit && { next_call: listRoutes({ after_route_id: routes.at(-1).route_id, limit }) }) });
    }
    if (action === 'publish_channel_notice') {
      if (actor.scope !== 'control') return hubPacket({ error: 'scope_required', required_scope: 'ra:control' });
      const receipt = await store.publishChannelNotice(actor.id, params);
      return hubPacket(authorized() ? receipt : { error: 'authentication_required' });
    }
    const { agent_id, session_key } = params;
    const recipient = () => store.channelRecipient(actor.id, agent_id, hubDigest(session_key));
    if (!await recipient()) return hubPacket({ error: 'agent_session_not_found' });
    const routes = (await store.channelRoutes()).filter(row => row.route.recipient === agent_id);
    const matching = new Map();
    const cursor = params.cursor ?? 0;
    if (!routes.length) return hubPacket({ notices: [], cursor: await events.cursor });
    const page = await events.replay(Math.max(cursor, Math.min(...routes.map(row => row.start_cursor))), event => {
      const kind = kindOf(event);
      if (!kind || !event.data.hub_event_owner || !event.source_key) return false;
      const node = store.computer(event.computer_id);
      const policy = { historical: true, sourceKey: event.source_key };
      const source = store.principal(event.data.hub_event_owner);
      if (!source || nodeAccess(actor, node, 'read', policy) || nodeAccess(source, node, 'read', policy)) return false;
      const eligible = routes.filter(({ route, start_cursor }) => event.event_seq > start_cursor
        && route.computer_id === event.computer_id && route.source_principal === source.id
        && route.source_key === event.source_key && route.kinds.includes(kind)
        && (kind === 'external' ? route.route_id === event.data.route_id && event.data.recipient === agent_id
          : (!route.task_id || route.task_id === event.data.task_id) && (!route.project_path || route.project_path === event.data.project_path)));
      if (!eligible.length) return false;
      matching.set(event.event_seq, eligible.some(({ route }) => route.share_result));
      return true;
    }, 30);
    if (!authorized() || !await recipient()) return hubPacket({ error: 'authentication_required' });
    const notices = page.events.map(event => {
      const { data } = event;
      const kind = kindOf(event);
      const share = matching.get(event.event_seq);
      const label = kind === 'external' ? '外部结果' : kind === 'fusion' ? 'Fusion' : data.app || 'RD 任务';
      const text = [label, data.project_path, data.state || (kind === 'external' ? '完成' : data.name),
        data.task_id, share && data.channel_result].filter(Boolean).join('\n').slice(0, 3200);
      return { id: event.event_id, cursor: event.event_seq, computer_id: event.computer_id,
        ...(data.task_id && { task_id: data.task_id }), ...(data.run_id && { run_id: data.run_id }),
        kind, text, ...(share && Array.isArray(data.artifacts) && data.artifacts.length && { artifacts: data.artifacts }) };
    });
    return hubPacket({ notices, cursor: page.cursor, ...(page.truncated && { truncated: true }) });
  } catch (error) {
    if (action === 'publish_channel_notice' && ['channel_route_not_found', 'channel_route_scope_denied'].includes(error.message)) {
      return hubPacket({ error: error.message, fields: ['route_id'], field_scope: 'params',
        hint: 'No notice was published. Choose a current route_id from list_channel_routes and omit target.',
        next_call: listRoutes() });
    }
    return hubPacket({ error: /^[a-z_]+$/.test(error.message) ? error.message : 'channel_notice_unavailable' });
  }
}
