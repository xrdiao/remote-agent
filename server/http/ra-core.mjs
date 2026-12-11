import { json } from './static.mjs';
import { RaCoreError } from '../core/clients.mjs';

const routes = new Map([
  ['/api/ra-core/snapshot', 'GET'], ['/api/ra-core/work', 'GET'], ['/api/ra-core/links', 'GET'],
]);

export async function handleRaCore(req, res, route, device, service) {
  const method = routes.get(route);
  if (!method) return json(req, res, 404, { error: 'not_found' });
  if (method !== req.method) return json(req, res, 405, { error: 'method_not_allowed' });
  if (!service) return json(req, res, 503, { error: 'journal_unavailable' });
  try {
    const query = new URL(req.url, 'http://relay').searchParams;
    const originId = query.get('originId');
    if (route === '/api/ra-core/snapshot') return json(req, res, 200, await service.snapshot(device, originId));
    if (route === '/api/ra-core/work' || route === '/api/ra-core/links') {
      const operations = await service.work(device, originId, query.get('operationId'));
      return json(req, res, 200, route.endsWith('/work') ? { operations } : {
        links: operations.map(({ id, origin, nodeId, workspaceId, artifacts }) => ({ operationId: id, origin, nodeId, workspaceId, artifacts })),
      });
    }
  } catch (error) {
    if (error instanceof RaCoreError) return json(req, res, error.status, { error: error.code });
    return json(req, res, 503, { error: 'ra_core_unavailable' });
  }
}
