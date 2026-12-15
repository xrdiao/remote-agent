import { EventEmitter, once } from 'node:events';
import { expandSessionId, sessionIdSchema } from '../integrations/ra-mcp/session-id.mjs';
import { hubDigest, hubPacket } from './protocol.mjs';

export const mailboxMessageEvent = 'mailbox.message';
export const isPrivateMailboxEvent = event => event.type === mailboxMessageEvent || event.type === 'agent_mailbox_changed';
const text = maxLength => ({ type: 'string', minLength: 1, maxLength });
const id = { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' };
const session_key = { type: 'string', pattern: '^[0-9a-f]{64}$',
  description: 'Private 32-byte random key (64 lowercase hex characters). Generate one per independent session and keep it for recovery.' };
const client_request_id = { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,160}$' };
const auth = { agent_id: id, session_key };
const write = { ...auth, client_request_id };
const limit = { type: 'integer', minimum: 1, maximum: 25 };
const cursor = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const requiredAuth = Object.keys(auth), requiredWrite = Object.keys(write);
const sampleKey = '0'.repeat(64);
const sampleAuth = { agent_id: '00000000-0000-4000-8000-000000000001', session_key: sampleKey };
const example = (goal, params) => [{ goal, params }];
const contract = (description, properties, required, examples, conditions = {}) => ({
  description, inputSchema: { type: 'object', additionalProperties: false, properties, required, ...conditions }, examples,
});
export const mailboxContracts = {
  register_agent: contract('Register an independent Hub inbox without target. Generate a private session_key once (32 random bytes as 64 lowercase hex characters). First registration requires computer_id from list_nodes, app and name. They are self-declared. Renew or recover with the original session_key and a fresh client_request_id, including after the 30-minute active window. Explicit retirement requires update_agent to reactivate.',
    { session_key, client_request_id, computer_id: { type: 'string', pattern: '^[0-9a-f]{16}$' },
      app: text(80), name: text(100), native_session_id: { ...sessionIdSchema,
        description: 'Optional self-declared graph association. Grants no native execution authority.' } },
    ['session_key','client_request_id'],
    example('Replace the sample key with 32 random bytes and use your authorized computer ID',
      { session_key: sampleKey, client_request_id: 'register-1', computer_id: '0123456789abcdef', app: 'codex', name: 'Analysis session' })),
  list_agent_sessions: contract('Discover active and recently offline sessions reachable under current Hub policy. Use visibility=all for older offline sessions. Continue on next_after_agent_id, even when a page is empty. Retired sessions are omitted.',
    { ...auth, limit, after_agent_id: id, visibility: { type: 'string', enum: ['recent','all'] } }, requiredAuth,
    example('Discover recipients using your registered session and its private key', sampleAuth)),
  update_agent: contract('Rename, activate, mark offline, or retire your session. A retired session keeps its history and stops accepting new messages until activated.',
    { ...write, name: text(100), status: { type: 'string', enum: ['active','offline','retired'] } }, requiredWrite,
    example('Rename your own session', { ...sampleAuth, client_request_id: 'rename-1', name: 'Analysis follow-up' })),
  send_agent_message: contract('Send text to to_agent_id or reply with reply_to_message_id alone. Authorized recipients can subscribe to mailbox.message reminders. The message body stays in the mailbox and sending does not start a native turn.',
    { ...write, to_agent_id: id, body: text(4000), reply_to_message_id: id }, [...requiredWrite,'body'],
    example('Send ordinary text to a recipient discovered by list_agent_sessions',
      { ...sampleAuth, to_agent_id: '00000000-0000-4000-8000-000000000002', client_request_id: 'send-1', body: 'The review is available.' }),
    { anyOf: [{ required: ['to_agent_id'] }, { required: ['reply_to_message_id'] }] }),
  read_inbox: contract('Read inbox or outbox history. Use ack_agent_message to confirm delivery or reading. For forward inbox reads, pass wait_ms to wait on the current cursor. Page backward with before_cursor.',
    { ...auth, direction: { type: 'string', enum: ['inbox','outbox'] }, limit,
      after_cursor: cursor, before_cursor: cursor, wait_ms: { type: 'integer', minimum: 0, maximum: 25000 } }, requiredAuth,
    example('Read your inbox using your registered session and its private key', sampleAuth)),
  ack_agent_message: contract('Acknowledge receipt of one inbox message as delivered or read. A read receipt also confirms delivery.',
    { ...write, message_id: id, state: { type: 'string', enum: ['delivered','read'] } }, [...requiredWrite,'message_id','state'],
    example('Acknowledge a message from your inbox', { ...sampleAuth, client_request_id: 'ack-1',
      message_id: '00000000-0000-4000-8000-000000000003', state: 'read' })),
};

export function createAgentMailboxDispatch(store, events, notify) {
  const wake = new EventEmitter().setMaxListeners(0);

  async function readInbox(read, agent, waitMs, { authorized, signal }) {
    const deadline = performance.now() + waitMs;
    for (;;) {
      if (!authorized() || signal?.aborted) return { error: 'authentication_required' };
      const remaining = deadline - performance.now();
      if (remaining <= 0) return read();
      const cancel = new AbortController();
      const waiter = AbortSignal.any([cancel.signal, AbortSignal.timeout(Math.ceil(remaining)), ...(signal ? [signal] : [])]);
      const change = once(wake, agent, { signal: waiter }).catch(() => {});
      try {
        const page = await read();
        if (!authorized() || signal?.aborted) return { error: 'authentication_required' };
        if (page.error || page.messages?.length) return page;
        await change;
      } finally { cancel.abort(); }
    }
  }

  return async (actor, action, params, options) => {
    const { authorized } = options;
    const { session_key, native_session_id, wait_ms = 0, ...input } = params;
    if (action === 'read_inbox' && wait_ms > 0 && (input.direction === 'outbox' || input.before_cursor !== undefined))
      return hubPacket({ error: 'invalid_args', fields: ['wait_ms'], hint: 'Use wait_ms with a forward inbox read.' });
    if (native_session_id !== undefined) {
      const native = expandSessionId('read_session', { session_id: native_session_id });
      if (native.error || input.computer_id !== undefined && native.computer !== input.computer_id
          || input.app !== undefined && native.params.app !== input.app)
        return hubPacket({ error: 'invalid_session_ref', fields: ['native_session_id'] });
      input.computer_id = native.computer;
      input.app = native.params.app;
      input.native_thread_id = native.params.thread_id;
      input.native_window_id = native.params.window_id ?? null;
      input.native_workspace = native.params.project_path;
    }
    if (action === 'update_agent' && input.name === undefined && input.status === undefined)
      return hubPacket({ error: 'invalid_args', fields: ['name', 'status'] });
    try {
      const read = () => store.agentMailbox(actor.id, action, { ...input, session_digest: hubDigest(session_key) });
      const data = wait_ms > 0 ? await readInbox(read, input.agent_id, wait_ms, options) : await read();
      if (data.changed) {
        if (data.event) {
          wake.emit(data.result.to_agent_id);
          events.publish(data.event);
        }
        notify?.();
      }
      if (!authorized() || options.signal?.aborted) return hubPacket({ error: 'authentication_required' });
      const result = data.result ?? data;
      if (action === 'register_agent' || action === 'update_agent')
        return hubPacket({ ...result, identity_source: 'self_declared' });
      if (action === 'list_agent_sessions')
        return hubPacket({ ...result, agents: result.agents.map(agent => ({ ...agent, identity_source: 'self_declared' })) });
      return hubPacket(result);
    } catch (error) {
      if (error.message === 'agent_registration_fields_required') {
        const fields = ['computer_id', 'app', 'name'].filter(field => input[field] === undefined);
        return hubPacket({ error: error.message, fields, missing_fields: fields, field_scope: 'params',
          ...(!input.computer_id && { next_call: { name: 'ra_read', arguments: { action: 'list_nodes' } } }),
          hint: 'A first registration needs computer_id, app and name. They are self-declared. Use your original session_key for recovery.',
        });
      }
      return hubPacket({ error: /^[a-z_]+$/.test(error.message) ? error.message : 'hub_storage_error' });
    }
  };
}
