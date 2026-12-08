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

  function approve(row, nativeId) {
    if (row.state !== 'WAITING' || nativeId !== id(row)) throw Error('native_approval_not_current');
    counters.approvals.push(nativeId);
    row.state = 'RUNNING';
  }
  function cancel(row) {
    counters.cancels++;
    row.state = 'CANCELLED';
  }
  return {
    counters,
    presentSecondApproval() {
      rows.approval.approval = 2;
      rows.approval.assistant += '-second';
      rows.approval.state = 'WAITING';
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
