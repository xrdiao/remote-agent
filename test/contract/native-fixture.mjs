export async function createNativeFixture({ seed, task, tasks, operations, project, device, at }) {
  const counters = { cancels: 0, approvals: [] };
  const rows = Object.fromEntries(['live', 'approval'].map(name => [name, {
    thread: 'ses_contract_' + name, message: 'msg_contract_' + name, assistant: 'assistant-contract-' + name,
    state: name === 'live' ? 'RUNNING' : 'WAITING', approval: name === 'approval' ? 1 : 0, name,
  }]));
  const id = row => 'permission-contract-' + row.approval;
  const permission = row => ({ id: id(row), kind: 'permission', native: true, permission: 'bash', patterns: ['ls'] });
  for (const row of Object.values(rows)) {
    const taskId = tasks[row.name], operationId = operations[row.name];
    await seed('ra-mcp-tasks-v1/' + taskId + '.json', task(taskId, row.state, {
      operation_id: operationId, mode: 'existing_session', thread_id: row.thread, window_id: project,
      transport: 'opencode:api', submitted: at, native_request_id: taskId, native_message_id: row.message,
      native_queued: false, ...(row.approval && { pending: permission(row) }),
    }));
    await seed('ra-mcp-operations/' + operationId + '.json', { id: operationId, device: device.id,
      hash: 'd'.repeat(64), name: 'submit_task', state: 'ACKNOWLEDGED', task_id: taskId, at,
      rust_managed: true, dispatch_attempt_id: 'attempt-' + row.name });
  }

  function request(row) {
    return { ...permission(row), metadata: {}, sessionID: row.thread, tool: { messageID: row.assistant, callID: 'tool-' + id(row) } };
  }
  function messages(row) {
    const cancelled = row.state === 'CANCELLED';
    const active = row.state === 'RUNNING' || row.state === 'WAITING';
    const tool = request(row).tool;
    return [
      { info: { id: row.message, role: 'user', sessionID: row.thread, time: { created: at } },
        parts: [{ id: 'part-' + row.message, type: 'text', text: 'fixture' }] },
      { info: { id: row.assistant, parentID: row.message, role: 'assistant', sessionID: row.thread,
          time: { created: at + 1 + row.approval, ...(!active && { completed: at + 2 }) },
          ...(cancelled && { error: { name: 'MessageAbortedError', data: { message: 'Aborted' } } }) },
        parts: row.state === 'WAITING' ? [{ id: 'part-' + tool.callID, type: 'tool', tool: 'bash', callID: tool.callID, messageID: tool.messageID,
          sessionID: row.thread, state: { status: 'pending' } }] : [] },
    ];
  }
  let publish = () => {};
  function approve(row, nativeId) {
    if (row.state !== 'WAITING' || nativeId !== id(row)) throw Error('native_approval_not_current');
    counters.approvals.push(nativeId);
    row.state = 'RUNNING';
    publish();
  }
  function cancel(row) {
    counters.cancels++;
    row.state = 'CANCELLED';
    publish();
  }
  async function openJsDriver() {
    const { openCode } = await import('../../server/drivers/opencode/state.mjs');
    const client = openCode.client;
    const previous = { request: client.request, messages: client.messages, connected: openCode.connected };
    const byThread = thread => Object.values(rows).find(row => row.thread === thread);
    openCode.connected = true;
    publish = () => {
      openCode.permissions.clear();
      for (const row of Object.values(rows)) {
        openCode.statuses.set(row.thread, { type: row.state === 'CANCELLED' ? 'idle' : 'busy' });
        if (row.state === 'WAITING') openCode.permissions.set(id(row), request(row));
      }
    };
    publish();
    client.messages = async thread => ({ rows: messages(byThread(thread)) });
    client.request = async (url, options = {}) => {
      if (url === '/session/status') return Object.fromEntries(Object.values(rows)
        .map(row => [row.thread, { type: row.state === 'CANCELLED' ? 'idle' : 'busy' }]));
      if (url === '/permission') return Object.values(rows).filter(row => row.state === 'WAITING').map(request);
      if (url === '/question') return [];
      const [group, key, action] = url.slice(1).split('/');
      if (group === 'permission' && action === 'reply' && options.method === 'POST') {
        approve(rows.approval, key);
        return true;
      }
      const row = byThread(key);
      if (group === 'session' && row) {
        if (action === 'message') return messages(row);
        if (action === 'abort') { cancel(row); return new Response(null, { status: 204 }); }
        if (!action) return { id: row.thread, directory: project, title: 'Contract ' + row.name, time: { created: at, updated: at } };
      }
      throw Error('unexpected OpenCode request ' + url);
    };
    return () => {
      client.request = previous.request;
      client.messages = previous.messages;
      openCode.connected = previous.connected;
      openCode.permissions.clear();
      for (const row of Object.values(rows)) openCode.statuses.delete(row.thread);
      publish = () => {};
    };
  }
  return {
    counters, openJsDriver,
    presentSecondApproval() {
      rows.approval.approval = 2;
      rows.approval.assistant += '-second';
      rows.approval.state = 'WAITING';
      publish();
    },
    handle({ method, params }) {
      const row = Object.values(rows).find(item => item.thread === params.task?.thread_id);
      if (!row) return;
      const { operation_id, task_id, attempt_id } = params;
      const identity = { operation_id, task_id, attempt_id, thread_id: row.thread, native_message_id: row.message,
        native_request_id: task_id };
      if (method === 'driver_observe') return { ...identity, exact: true, state: row.state,
        ...(row.state === 'WAITING' && { pending: permission(row) }) };
      if (params.action === 'approve_task') {
        const request_id = params.arguments.request_id;
        approve(row, request_id);
        return { ...identity, acknowledged: true, request_id };
      }
      if (params.action === 'cancel_task') {
        cancel(row);
        return { ...identity, acknowledged: true };
      }
    },
  };
}
