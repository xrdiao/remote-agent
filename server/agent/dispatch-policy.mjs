import { createHash } from 'node:crypto';
import { readConfig } from '../../lib/auth.mjs';
import { taskSessionKey, waitsForIdleQueue } from '../agents/definitions.mjs';

export const limitedDispatch = row => row.automatic_route || row.reason === 'explicit_new' || row.session_policy === 'new';
export const needsDispatchSeat = row => limitedDispatch(row) || waitsForIdleQueue(row);

export function dispatchLimit(app) {
  const config = readConfig();
  const limit = config.dispatchConcurrencyByApp?.[app] ?? config.dispatchConcurrency ?? 3;
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error('invalid_dispatch_concurrency');
  return limit;
}

export function dispatchSeatKey(app, row, source) {
  const identified = taskSessionKey(app, row);
  const key = identified || JSON.stringify(['activity', source, row.id ?? row.task_id ?? row.taskId]);
  return createHash('sha256').update(key).digest('hex');
}
