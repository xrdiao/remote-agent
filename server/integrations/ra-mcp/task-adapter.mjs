export * from '../../agent/task-adapter.mjs';

export function taskContext(device, auth, deps, request = {}) {
  return {
    device, auth, deps, assertDevice: auth?.assertDevice,
    taskId: request.task_id ?? auth?.taskId,
    operationId: auth?.operationId ?? request.start_operation_id ?? request.operation_id,
    clientRequestId: auth?.clientRequestId ?? request.client_request_id,
    idempotencyKey: auth?.idempotencyKey ?? auth?.operationId ?? request.start_operation_id ?? request.operation_id ?? request.task_id,
  };
}
