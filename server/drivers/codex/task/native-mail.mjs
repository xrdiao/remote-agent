const string = { type: 'string' };
const request = { client_request_id: string };
const limit = { type: 'integer', minimum: 1, maximum: 10 };
const definitions = {
  gate_create: ['Pause this task for a coordinator decision. Use requires_human only when a human must decide. Wait for the answer before reporting a result.',
    { ...request, question:string, options:{type:'array',items:string}, requires_human:{type:'boolean'} }, ['question','client_request_id']],
  gate_status: ['Read the most recent decision for this task.', {}],
  mail_peek: ['Preview unread messages and unread_count without consuming them. Use next_after_message_id for the next page.', { limit, after_message_id: string }],
  mail_status: ['Recover a prior native mailbox write using its original request ID.',
    { ...request, write_action: { type: 'string', enum: ['mail_send','mail_read','mail_ack'] } },
    ['client_request_id','write_action']],
  mail_read: ['Claim the oldest unread RD message. Pass limit for result.messages and unread_count.', { ...request, limit }, ['client_request_id']],
  mail_ack: ['Acknowledge message_id or multiple message_ids in one atomic operation.', { ...request, message_id: string, message_ids: { type:'array', items:string, minItems:1, maxItems:10, uniqueItems:true } }, ['client_request_id']],
  mail_send: ['Send mail to your RD dispatcher. To reply to a specific message, include its message_id as reply_to_message_id.',
    { ...request, reply_to_message_id: string, kind: { type: 'string',
      enum: ['progress','result','question','escalation','heartbeat','note'] }, body: string },
    ['client_request_id','kind','body']],
  worker_result: ['Report the outcome of this RD dispatch.',
    { ...request, task_id: string, dispatch_id: string, status: { type: 'string', enum: ['succeeded','failed'] }, summary: string },
    ['client_request_id','status']],
};

export const nativeMailTools = Object.entries(definitions).map(([action, [description, properties, required = []]]) => ({
  name: 'ra_' + action, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
}));

export async function handleNativeMail(backend, channel, packet) {
  const generation = backend.client.generation;
  const { threadId, turnId, tool } = packet.params;
  const turn = backend.threads.get(threadId)?.turns.find(row => row.id === turnId);
  let request = turn?.items.find(item => item.type === 'userMessage' && item.clientId)?.clientId;
  const action = tool?.startsWith('ra_') && tool.slice(3);
  const reply = (success, result) => {
    if (backend.client.ready && backend.client.generation === generation) {
      backend.client.reply(packet.id, { success, contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] });
    }
  };
  if (turn?.status !== 'inProgress' || !Object.hasOwn(definitions, action)) {
    reply(false, { error: 'mailbox_not_found' });
    return;
  }
  if (!request) {
    const observed = await backend.readNativeThread(threadId, AbortSignal.timeout(4000)).catch(() => null);
    request = observed?.turns.find(row => row.id === turnId)?.items
      .find(item => item.type === 'userMessage' && item.clientId)?.clientId;
  }
  return Promise.resolve(channel({
    thread_id: threadId, native_request_id: request, native_turn_id: turnId, action, input: packet.params.arguments,
  })).then(result => reply(true, result), error => reply(false, { error: error.code ?? 'operation_receipt_unconfirmed' }));
}
