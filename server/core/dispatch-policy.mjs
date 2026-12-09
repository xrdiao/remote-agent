import { createHash } from 'node:crypto';
import { readConfig } from '../../lib/auth.mjs';
import { taskSessionKey } from '../agents/definitions.mjs';

export function dispatchLimit(app) {
  const config = readConfig();
  const limit = config.dispatchConcurrencyByApp?.[app] ?? config.dispatchConcurrency ?? 3;
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error('invalid_dispatch_concurrency');
  return limit;
}

export function fusionWorkerLimit() {
  const limit = readConfig().fusionWorkerConcurrency ?? 3;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw Error('invalid_fusion_worker_concurrency');
  return limit;
}

export function dispatchSeatKey(app, row, source) {
  const identified = taskSessionKey(app, row);
  const key = identified || JSON.stringify(['activity', source, row.id ?? row.task_id ?? row.taskId]);
  return createHash('sha256').update(key).digest('hex');
}
