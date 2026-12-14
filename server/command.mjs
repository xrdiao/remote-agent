import { toolPayload, toolResult, publicResult } from '../lib/mcp-tool-result.mjs';
import { needsTotp, listDevices } from '../lib/auth.mjs';
import { dispatchCompact, relayToolDefinitions } from './integrations/ra-mcp/compact.mjs';
import { json, readBody, verifyBufferedBody } from './http/static.mjs';
import { authenticateRequest } from '../lib/device-proof.mjs';

const fullAccess = 'ra:read ra:control';
export const commandPath = '/api/command';
export const commandVersion = 1;

export function pairedCommandAccess(device) {
  if (!device || device.hubProxy || needsTotp(device)) return null;
  return { device, client: 'pwa:' + device.id, scope: fullAccess, authorization_ref: 'paired-pwa' };
}

export function currentPairedCommand(authority) {
  if (authority.principal_id !== 'pwa:' + authority.device_id) return false;
  const device = listDevices().find(row => row.id === authority.device_id && !row.oauthClient);
  return Boolean(device && !needsTotp(device));
}

export function createCommandDispatch({ dispatch = dispatchCompact, definitions = relayToolDefinitions(false, false), options }) {
  return async (access, input, context) => {
    if (!input || typeof input !== 'object' || Array.isArray(input) || input.v !== commandVersion
        || Object.keys(input).some(key => !['v', 'action', 'target', 'params'].includes(key)))
      return toolResult({ error: 'invalid_command', version: commandVersion }, true);
    const { v, action, ...body } = input;
    const tool = definitions.find(row => row.inputSchema.properties.action.enum.includes(action));
    if (!tool) return toolResult({ error: 'unknown_action' }, true);
    return dispatch(access, tool.name, { action, ...body }, { ...options?.(), ...context, describedTools: definitions });
  };
}

export async function commandHttp(req, res, { auth, dispatch, oauthDispatch = dispatch, signedDevice = true }) {
  if (req.method !== 'POST') return json(req, res, 405, { error: 'method_not_allowed' });
  const oauth = auth && req.headers.host === new URL(auth.issuer).host ? auth.token(req) : undefined;
  const access = oauth ?? (signedDevice && pairedCommandAccess(authenticateRequest(req)));
  if (!access) return json(req, res, 401, { error: 'authentication_required' });
  const live = oauth ? () => {
    const current = auth.token(req);
    return current?.device.id === oauth.device.id && current.client === oauth.client && current.scope === oauth.scope;
  } : () => currentPairedCommand({ device_id: access.device.id, principal_id: access.client });
  const background = oauth ? () => oauth.scope.split(' ').includes('ra:control')
    && auth.canDispatch({ device: oauth.device.id, client: oauth.client }) : live;
  const cancellation = new AbortController();
  res.once('close', () => cancellation.abort());
  try {
    if (!oauth) await verifyBufferedBody(req, 224 * 1024);
    const command = JSON.parse(await readBody(req, 224 * 1024));
    const result = await (oauth ? oauthDispatch : dispatch)(access, command, { authorized: () => live() && !cancellation.signal.aborted,
      authorizeBackground: background, signal: cancellation.signal });
    if (!res.destroyed) return json(req, res, 200, toolPayload(publicResult(result, command.action === 'describe')));
  } catch (error) {
    if (!res.destroyed) return json(req, res, 400, { error: error instanceof SyntaxError ? 'invalid_command' : 'command_unavailable' });
  }
}
