import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import { json, readJson } from './static.mjs';

export async function pairedHubApi(req, res, route, device, getPairedHub) {
  if (route === '/api/hub' && getPairedHub) {
    if (!['GET', 'POST'].includes(req.method)) return json(req, res, 405, { error: 'method_not_allowed' });
    try {
      const hub = await getPairedHub();
      const result = req.method === 'POST' ? hub.configure(device, await readJson(req)) : hub.describe(device);
      return json(req, res, 200, result);
    } catch (error) {
      const code = error.message;
      const known = ['hub_wss_required', 'invalid_hub_pairing', 'invalid_hub_action',
        'hub_disconnect_before_pairing', 'hub_local_authorization_required'].includes(code);
      return json(req, res, known ? 400 : 503, { error: known ? code : 'hub_unavailable' });
    }
  }
  if (route === '/api/hub/invoke') {
    if (req.method !== 'POST') return json(req, res, 405, { error: 'method_not_allowed' });
    if (!getPairedHub) return json(req, res, 503, { error: 'hub_unavailable' });
    try {
      const input = await readJson(req);
      const hub = await getPairedHub();
      const result = await hub.invokePeer(device, input);
      const code = toolPayload(result)?.error;
      const status = code === 'hub_local_authorization_required' ? 403 : code === 'invalid_peer_invocation' ? 400 : 200;
      return json(req, res, status, result);
    } catch {
      return json(req, res, 503, { error: 'hub_unavailable' });
    }
  }
}
