import { mailboxMessageEvent } from './agent-mailbox.mjs';
import { hubDigest } from './protocol.mjs';

const computer = '^[0-9a-f]{16}$';
const uuid = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
const key = '^[0-9a-f]{64}$';
const identifier = pattern => ({ type: 'string', pattern });
const valid = (value, pattern) => typeof value === 'string' && new RegExp(pattern).test(value);
const replays = ['from_now', 'retained'];

const definition = {
  name: mailboxMessageEvent,
  description: 'A new message was stored for this mailbox. Read it with read_inbox using your private mailbox key. This reminder does not acknowledge delivery or reading.',
  delivery: ['webhook'],
  inputSchema: { type: 'object', additionalProperties: false, required: ['target', 'agent_id', 'session_key'],
    properties: { target: identifier(computer), agent_id: identifier(uuid), session_key: identifier(key),
      replay: { type: 'string', enum: replays, default: 'from_now' } } },
  payloadSchema: { type: 'object', additionalProperties: false,
    required: ['computer_id', 'agent_id', 'message_id', 'mailbox_cursor'],
    properties: { computer_id: identifier(computer), agent_id: identifier(uuid), message_id: identifier(uuid),
      mailbox_cursor: { type: 'integer', minimum: 1 } } },
};

export function mailboxEventFeed(store, events) {
  const matches = (filters, event) => filters.target === event.computer_id && filters.agent_id === event.agent_id;
  const accepts = event => event.type === mailboxMessageEvent;
  const project = event => {
    const { recipient_owner, agent_id, message_id, mailbox_cursor, at } = event.data;
    return { name: mailboxMessageEvent, owner: recipient_owner, at, sourceKey: event.source_key,
      event: { eventId: 'evt_' + hubDigest(event.event_id), name: mailboxMessageEvent,
        timestamp: new Date(at).toISOString(), cursor: null,
        data: { computer_id: event.computer_id, agent_id, message_id, mailbox_cursor } } };
  };
  return {
    definition, accepts, project, matches,
    filters(args) {
      if (!args || typeof args !== 'object' || Array.isArray(args)
          || Object.keys(args).some(k => !Object.hasOwn(definition.inputSchema.properties, k))
          || !valid(args.target, computer) || !valid(args.agent_id, uuid) || !valid(args.session_key, key)
          || args.replay !== undefined && !replays.includes(args.replay)) return;
      const publicKey = store.computer(args.target)?.public;
      return { target: args.target, agent_id: args.agent_id, replay: args.replay ?? 'from_now',
        ...(publicKey && { source_key: hubDigest(publicKey) }) };
    },
    async authorize(owner, filters, { session_key }) {
      try {
        const result = await store.agentMailbox(owner.device, 'authorize_mailbox_events', {
          computer_id: filters.target, agent_id: filters.agent_id, session_digest: hubDigest(session_key),
        });
        return result.authorized === true;
      } catch { return false; }
    },
    async *pending(subscriptions) {
      if (!subscriptions.length) return;
      let cursor = 0;
      const eligible = event => accepts(event) && subscriptions.some(({ owner, filters, replayAfter }) =>
        event.data.recipient_owner === owner.device && event.source_key === filters.source_key
        && (!Number.isFinite(replayAfter) || event.data.at >= replayAfter)
        && matches(filters, { computer_id: event.computer_id, agent_id: event.data.agent_id }));
      while (true) {
        const page = await events.replay(cursor, eligible, 128);
        for (const event of page.events) yield project(event);
        if (page.events.length < 128 || cursor === page.cursor) return;
        cursor = page.cursor;
      }
    },
  };
}
