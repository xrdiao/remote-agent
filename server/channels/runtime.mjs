// Channel transport glue. This module has no model, native driver, scheduler or task ledger.
// The caller supplies an authenticated Hub command client and a configured default conversation.
import { createHash } from 'node:crypto';

function stableId(namespace, ...parts) {
  return 'channel-' + createHash('sha256').update(JSON.stringify([namespace, ...parts])).digest('hex');
}
function requireValue(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw Error(label + '_required');
  return value;
}
export async function checked(call, action, params, target) {
  const value = await call(action, params, target);
  if (!value || value.error) throw Error(value?.error || 'channel_hub_response_missing');
  return value;
}
export function channelRequestId(channelId, action, originalId) {
  return stableId(channelId, action, requireValue(originalId, 'original_id'));
}

// The channel forwards only an authenticated user's own message. It does not interpret
// chat content as commands. The configured native Agent may use its existing authorized
// capabilities to understand intent and converse with other Agents.
export async function submitChannelTurn({ call, channelId, binding, message, continuation }) {
  requireValue(channelId, 'channel_id');
  requireValue(binding?.target, 'target');
  requireValue(binding?.owner, 'owner');
  if (message?.sender !== binding.owner) throw Error('channel_sender_not_bound');
  const prompt = requireValue(message.text, 'text');
  const params = { prompt, client_request_id: channelRequestId(channelId, 'turn', message.id) };
  if (binding.session_id) {
    params.session_id = binding.session_id;
    params.when = 'queue';
  } else if (continuation) {
    params.continue_task_id = continuation;
    params.when = 'queue';
  } else {
    params.app = requireValue(binding.app, 'default_app');
    params.project_path = requireValue(binding.project_path, 'default_project');
    params.session_policy = 'new';
    params.when = 'idle';
    if (binding.new_task_approval_mode !== undefined)
      params.approval_mode = binding.new_task_approval_mode;
  }
  // Do not reinterpret an uncertain receipt or submit again with a new key.
  const receipt = await call('submit_task', params, binding.target);
  if (!receipt) throw Error('channel_hub_response_missing');
  return receipt;
}

// Publishing is performed by the original source under its own Hub identity,
// to a recipient explicitly chosen for that source. A mailbox body is data, not
// a task, an approval, a shell command, or an instruction to the channel.
export async function publishChannelNotice({ call, sender, recipient, sourceId, text }) {
  requireValue(recipient, 'recipient');
  const body = requireValue(text, 'notice_text');
  if (body.length > 4000) throw Error('channel_notice_too_long');
  return checked(call, 'send_agent_message', {
    agent_id: requireValue(sender?.agent_id, 'agent_id'),
    session_key: requireValue(sender?.session_key, 'session_key'),
    to_agent_id: recipient,
    body,
    client_request_id: stableId(sender.agent_id, recipient, requireValue(sourceId, 'source_id')),
  });
}

export async function registerChannelMailbox({ call, channelId, computerId, platform, name, sessionKey, existingId, bootId = computerId }) {
  const result = await checked(call, 'register_agent', {
    session_key: sessionKey, ...(!existingId && { computer_id: computerId, app: platform, name }),
    client_request_id: channelRequestId(channelId, 'register-mailbox', bootId),
  });
  if (!result.agent_id) throw Error('channel_mailbox_registration_failed');
  if (existingId && (result.agent_id !== existingId || result.computer_id !== computerId))
    throw Error('channel_mailbox_binding_changed');
  if (result.status === 'retired') throw Error('channel_mailbox_retired');
  return { agent_id: result.agent_id, session_key: sessionKey };
}

// Reuse the Hub mailbox as the durable queue. Cursor is merely transport progress.
// Acknowledgement means provider accepted delivery, not that the user has read it.
export class ChannelInbox {
  #busy = false;
  #pendingAck = null;
  constructor({ call, mailbox, recipient, send, loadCursor, saveCursor, channelId }) {
    Object.assign(this, { call, mailbox, recipient, send, loadCursor, saveCursor, channelId });
    requireValue(mailbox?.agent_id, 'mailbox_agent_id');
    requireValue(mailbox?.session_key, 'mailbox_session_key');
    requireValue(recipient, 'recipient');
    requireValue(channelId, 'channel_id');
  }
  async #ack(row) {
    return checked(this.call, 'ack_agent_message', {
      agent_id: this.mailbox.agent_id, session_key: this.mailbox.session_key,
      message_id: row.message_id, state: 'delivered',
      client_request_id: channelRequestId(this.channelId, 'delivered', row.message_id),
    });
  }
  async drain({ limit = 10 } = {}) {
    if (this.#busy) return { busy: true };
    this.#busy = true;
    let delivered = 0;
    try {
      let cursor = await this.loadCursor();
      if (!Number.isSafeInteger(cursor) || cursor < 0) throw Error('channel_cursor_invalid');
      if (this.#pendingAck) {
        const row = this.#pendingAck;
        await this.#ack(row);
        await this.saveCursor(row.cursor, row.message_id);
        cursor = row.cursor;
        this.#pendingAck = null;
        delivered++;
      }
      const page = await checked(this.call, 'read_inbox', {
        agent_id: this.mailbox.agent_id, session_key: this.mailbox.session_key,
        direction: 'inbox', after_cursor: cursor, limit,
      });
      for (const row of page.messages ?? []) {
        // Require the Hub response to address this exact communication session.
        if (row.to_agent_id !== this.mailbox.agent_id ||
            !Number.isSafeInteger(row.cursor) || row.cursor <= cursor ||
            typeof row.message_id !== 'string') throw Error('channel_inbox_invalid_row');
        if (!row.delivered_at) {
          const result = await this.send({
            to: this.recipient, text: requireValue(row.body, 'notice_body'),
            messageId: row.message_id, sourceAgentId: row.from_agent_id,
          });
          if (!result?.accepted) throw Error('channel_delivery_not_accepted');
          // Retain the accepted-send/ACK gap in memory to avoid resending on transient ACK failure.
          // If the process crashes in this gap, provider-level idempotency is needed for exactly once.
          this.#pendingAck = row;
          await this.#ack(row);
          await this.saveCursor(row.cursor, row.message_id);
          this.#pendingAck = null;
          delivered++;
        } else {
          await this.saveCursor(row.cursor, row.message_id);
        }
        cursor = row.cursor;
      }
      return { delivered, cursor, hasMore: !!page.has_more };
    } finally {
      this.#busy = false;
    }
  }
}
