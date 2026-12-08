import { createMcpAuthorization } from './authorization.mjs';
import { createMcpEvents } from './events.mjs';
import { createMcpHttpServer } from './http-server.mjs';

function startEvents(auth, taskEventPort) {
  if (typeof auth.canSubscribe !== 'function') return null;
  try { return createMcpEvents({ auth, taskEventPort }); }
  catch { console.error('[ra-events] subscription store unavailable'); return null; }
}
// Omitted or false keeps phone actions out of the catalog. A non-boolean must not reject
// startup: getRemoteMcp caches this promise, and OAuth, dispatch, wakeup and Peer share it.
export const mcpPhonesDiagnostic = '[ra-mcp] mcp.phones must be boolean true or false; phone actions stay disabled';
export function configuredMcpPhones(config, warn = message => console.error(message)) {
  const phones = config?.mcp?.phones;
  if (phones === true) return true;
  if (phones === undefined || phones === false) return false;
  warn(mcpPhonesDiagnostic);
  return false;
}
export function createRemoteMcpServer(publicUrl, { auth = createMcpAuthorization(publicUrl),
  taskEventPort, events = startEvents(auth, taskEventPort), ...options } = {}) {
  return createMcpHttpServer(publicUrl, { auth, events, ...options });
}
