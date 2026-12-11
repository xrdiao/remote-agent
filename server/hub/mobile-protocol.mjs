export const MOBILE_BLOCK = 256 * 1024;
export const MOBILE_SOCKET_SIZE = 1024 * 1024;
export const MOBILE_CHANNELS = 16;

const readable = /^\/api\/(?:me|overview(?:\/(?:preview|session))?|task-diagnostics|autostart|voice|events|ra-core\/[a-z-]+|push\/(?:state|key)|transfer\/(?:list|preview|download|upload)|(?:chat-image|video|pdf|doc-image|transfer\/get)\/[A-Za-z0-9_.-]+)$/;
const writable = /^\/api\/(?:overview\/session|act|autostart|voice|events|ra-core\/invoke|push\/(?:state|apns|subscribe|unsubscribe|test)|transfer\/(?:download|upload)|upload(?:\/cancel)?)$/;
const media = /^\/api\/(?:video|pdf|doc-image|transfer\/get)\/[A-Za-z0-9_.-]+$/;

export function mobilePath(method, value, mediaOnly = false) {
  if (typeof value !== 'string' || value.length > 8192 || /[\\\x00-\x20\x7f#]/.test(value)) return false;
  const route = value.split('?')[0];
  if (mediaOnly) return ['GET', 'HEAD'].includes(method) && media.test(route);
  if (method === 'GET' || method === 'HEAD') return readable.test(route);
  return method === 'POST' && writable.test(route);
}

// Read-only phone sockets are display channels, not native-control channels.
const displayCommands = new Set(['ping', 'latency', 'visible', 'operationLookup', 'windows',
  'connAgents', 'compatibility', 'projectWindows', 'sessionActions']);
export function mobileDisplayCommand(raw) {
  if (!mobileSocketData(raw)) return false;
  const split = raw.indexOf('\n');
  if (split < 0 || !/^[1-9][0-9]{0,15}\.[A-Za-z0-9_-]{86}$/.test(raw.slice(0, split))) return false;
  try {
    const value = JSON.parse(raw.slice(split + 1));
    return value && typeof value === 'object' && !Array.isArray(value) && displayCommands.has(value.t);
  } catch { return false; }
}
export function mobileSocketData(value) {
  return typeof value === 'string' && Buffer.byteLength(value) <= MOBILE_SOCKET_SIZE;
}

export function mobileHeaders(headers, names) {
  return Object.fromEntries(names.filter(name => typeof headers?.[name] === 'string' && headers[name].length <= 2048)
    .map(name => [name, headers[name]]));
}

export function mobileRequestHeaders(headers) {
  const allowed = mobileHeaders(headers, ['content-type', 'range', 'if-range']);
  if (/^\d{1,16}$/.test(headers?.['content-length'])) allowed['content-length'] = headers['content-length'];
  return allowed;
}
export const mobileResponseHeaders = headers => mobileHeaders(headers, ['content-type', 'content-length',
  'content-range', 'accept-ranges', 'etag', 'content-disposition']);
