import { randomUUID } from 'node:crypto';
import { toolResult } from '../../../lib/mcp-tool-result.mjs';
import { publicErrorCode } from '../../../server/integrations/ra-mcp/errors.mjs';
import assert from 'node:assert/strict';

const testIds = new Map();

// Exercise the existing internal handler with the fixture's device and scope.
// Only tests explicitly selecting an internal action use this helper.
export async function internalMcpPacket(runTool, access, side, action, params, options = {}) {
  const { client_request_id, session_policy = 'reuse', continue_task_id, detail, ...args } = params;
  if (side === 'internal-control' && !args.operation_id) {
    if (!client_request_id) args.operation_id = randomUUID();
    else {
      const key = JSON.stringify([access.device.id, access.client, action, client_request_id]);
      if (!testIds.has(key)) testIds.set(key, randomUUID());
      args.operation_id = testIds.get(key);
    }
  }
  if (side === 'internal-read' && detail !== undefined) args.detail = detail;
  try {
    const value = await runTool(access.device, access.scope, action, args, {
      compact: true, source: 'mcp', controllerClient: access.client, clientRequestId: client_request_id,
      sessionPolicy: session_policy, continuation: continue_task_id, authorized: () => true, ...options,
    });
    if (side === 'internal-read') return toolResult(value);
    const { id: operation_id, name: operation, ...receipt } = value;
    return toolResult({ ...receipt, operation_id, operation }, ['FAILED', 'UNKNOWN', 'BLOCKED'].includes(value.state));
  } catch (error) {
    return toolResult({ error: publicErrorCode(error) }, true);
  }
}

// Native adapter assertions can inspect the receipt ledger without changing the wire reply.
export function nativeOperationResult(readOperationRecord, receipt) {
  const row = readOperationRecord(receipt.operation_id);
  assert.equal(row?.id, receipt.operation_id);
  return row.result;
}
