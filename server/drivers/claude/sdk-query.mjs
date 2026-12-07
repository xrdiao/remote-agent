export const claudeQueryMethods = Object.freeze(['accountInfo', 'applyFlagSettings', 'cancelAsyncMessage', 'getSettings',
  'initializationResult', 'interrupt', 'mcpServerStatus', 'setModel', 'setPermissionMode']);

export function nativeClaudeQuery(sdk, args) {
  return sdk.query(args);
}

export function closeClaudeQuery(query) {
  try {
    const result = query.close();
    // The native SDK close is synchronous. A proxy returns the Host's acknowledgement.
    return result?.then ? result : true;
  }
  catch { return false; }
}
