import { rustHostJournal } from './rust-host-journal.mjs';
import { listDevices, needsTotp } from '../../lib/auth.mjs';
import { readOperationRecord as record, writeOperationRecord as persist } from './operation-archive.mjs';

export const getValidDevice = id => {
  const d=listDevices().find(x=>x.id===id);
  if(!d||needsTotp(d))throw Error('device_pairing_revoked');
  return d;
};
export function ownedOperationRecord(device,id,operationOwner,client,action) {
  return authorizedRow(record(id), device, operationOwner, client, action);
}

export async function readOwnedOperation(device,id,operationOwner,client,action) {
  return authorizedRow(await readCurrentOperation(id), device, operationOwner, client, action);
}

export const readCurrentOperation = id => rustHostJournal()?.operation(id) ?? record(id);
export const writeCurrentOperation = (id, row, create) => rustHostJournal()?.operation(id, row, create) ?? persist(id,row,create);

function authorizedRow(row, device, operationOwner, client, action) {
  const owner = row?.name === 'update_event_subscription' ? client && 'event-client:' + client : operationOwner;
  if(!row||row.device!==device.id||row.operation_owner!==owner||row.controller_client&&row.controller_client!==client||action!==undefined&&row.name!==action)throw Error('operation_not_found');
  return row;
}

export function operationReceipt(row) {
  return row.state === 'STARTED' ? { ...row, state: 'UNKNOWN', error: 'unconfirmed_outcome' } : row;
}

export function operationFence(device, name, args, options, hash, { task_id, ...extra } = {}) {
  const { controllerClient, operationOwner, source } = options ?? {};
  return {
    id: args.operation_id, name, device: device.id, hash, state: 'STARTED', at: Date.now(),
    ...(task_id && { task_id }),
    ...(source === 'hub' && { source }),
    ...(operationOwner && { operation_owner: operationOwner }),
    ...(options?.publicCall && controllerClient && { controller_client: controllerClient }),
    ...extra,
  };
}

export function operationMatches(row, device, options, keys) {
  return keys.includes(row.hash) && row.device === device.id && row.operation_owner === options?.operationOwner
    && (!row.controller_client || row.controller_client === options?.controllerClient);
}

export async function persistOperationOutcome(row, done) {
  const id = row.id;
  try { await writeCurrentOperation(id, done); }
  catch {
    // STARTED continues to fence a command or other side effect even if its final outcome cannot be persisted.
    const unknown = { ...row, state: 'UNKNOWN', error: 'operation_receipt_unconfirmed',
      ...(done.result !== undefined && { result: done.result }), completedAt: Date.now() };
    if (rustHostJournal()) {
      try {
        const saved = await readCurrentOperation(id);
        if (saved?.completedAt) return saved;
      } catch { /* A durable STARTED row still fences replay. */ }
      unknown.retry = 'query_original';
    } else {
      try { await writeCurrentOperation(id, unknown); } catch {}
      if (row.owner === 'kernel' && !record(id)?.completedAt) unknown.retry = 'query_original';
    }
    done = unknown;
  }
  return done;
}
