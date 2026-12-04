import { json } from './static.mjs';

export function requestUrl(req) {
  if (typeof req.url !== 'string' || !req.url) return null;
  try { return new URL(req.url, 'http://relay.invalid'); }
  catch { return null; }
}

// Node's HTTP event emitter does not observe asynchronous listener rejections.
export function relayHttp(listener) {
  return async (req, res) => {
    try {
      const url = requestUrl(req);
      if (!url) return json(req, res, 400, { error: 'invalid_request_target' });
      return await listener(req, res, url);
    } catch {
      console.error('[http] request handler failed');
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      return json(req, res, 500, { error: 'request_failed' });
    }
  };
}
