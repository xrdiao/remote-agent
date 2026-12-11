import { scopedClaudeOptions } from './task-scope.mjs';

export const claudeQueryMethods = Object.freeze(['accountInfo', 'applyFlagSettings', 'cancelAsyncMessage', 'getSettings',
  'initializationResult', 'interrupt', 'mcpServerStatus', 'setModel', 'setPermissionMode']);

export function nativeClaudeQuery(sdk, args) {
  const { scopedTask, ...query } = args;
  if (!scopedTask) return sdk.query(query);
  return sdk.scopedTaskWire ? sdk.query(args)
    : sdk.query({ ...query, options: scopedClaudeOptions(query.options, scopedTask) });
}

export function closeClaudeQuery(query) {
  try {
    const result = query.close();
    // The native SDK close is synchronous. A proxy returns the Host's acknowledgement.
    return result?.then ? result : true;
  }
  catch { return false; }
}
