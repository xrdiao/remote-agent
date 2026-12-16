import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { computerId, computerName } from '../../lib/auth.mjs';
import { insidePath as inside } from '../../lib/platform.mjs';
import * as local from '../integrations/ra-mcp/local-files.mjs';
import { publishWindowsMcpFile, windowsMcpPath } from '../integrations/ra-mcp/platform/windows.mjs';
import { windowsFileOperation, windowsFileRoot } from '../integrations/ra-mcp/platform/windows-secure-files.mjs';
import { workspaceIsRestricted, workspaceRoot } from '../integrations/ra-mcp/workspace.mjs';
import { acceptsClientRequestId, checkArgs, definitionForAction, hostActions } from '../integrations/ra-mcp/schemas.mjs';
import { patchWorkspaceFile } from '../integrations/ra-mcp/file-patch.mjs';
import { checkCommandDirectory } from '../integrations/ra-mcp/workspace.mjs';
import { grepWorkspaceFiles, readWorkspaceFile } from '../integrations/ra-mcp/file-reads.mjs';
import { publicErrorCode } from '../integrations/ra-mcp/errors.mjs';
import { controlLogEntry, controlLogOutcome } from '../control-log.mjs';
import { archiveOperationReceipt } from './operation-archive.mjs';
import { getValidDevice, operationFence, operationMatches, operationReceipt, readOwnedOperation, readCurrentOperation as record,
  writeCurrentOperation as persist, persistOperationOutcome } from './operation-receipt.mjs';

export { hostActions };
const hasHostReceipt = action => hostActions.has(action) && acceptsClientRequestId(definitionForAction(action));
const fileWrites = new Set(['create_file', 'save_file', 'patch_file', 'transfer_file', 'manage_transfer']);
const filePath = process.platform === 'win32' ? windowsMcpPath : input => input;
const publishFile = process.platform === 'win32' ? publishWindowsMcpFile : undefined;

export function terminalDirectory(cwd, workspaceOnly = false) {
  const root = workspaceRoot();
  const startingPath = path.resolve(root, cwd);
  if (workspaceOnly) return checkCommandDirectory(root, startingPath);
  const directory = fs.realpathSync(startingPath);
  if (!fs.statSync(directory).isDirectory() || workspaceIsRestricted() && !inside(root, directory))
    throw Error('invalid_terminal_directory');
  return directory;
}

function reportArchiveError(record, reason) {
  console.error('[ra-mcp] operation archive', record, reason);
}

function archiveReceipt(row) {
  try { archiveOperationReceipt(row.id, row); }
  catch (error) { reportArchiveError(row.id, error.code || 'archive_failed'); }
}

function transferSnapshot(intent, status) {
  if (!status) return null;
  const { id, ...progress } = status;
  return { transfer_id: id, source_computer_id: intent.source, source_path: intent.source_path,
    destination_path: intent.destination_path, ...progress };
}

const transferTerminal = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);

function currentTransfer(row, status) {
  if (transferTerminal.has(row.current_transfer?.state)) return row.current_transfer;
  if (transferTerminal.has(row.result?.state)) return row.result;
  if (status) return transferSnapshot(row.transfer_intent, status);
  if (!['STARTED', 'RUNNING', 'UNKNOWN'].includes(row.state)) return null;
  return transferSnapshot(row.transfer_intent, { id: row.id, state: 'UNKNOWN', error: 'transfer_checkpoint_unavailable' });
}

function projectTransferReceipt(row, status) {
  const current_transfer = currentTransfer(row, status);
  if (!current_transfer) return row;
  const state = current_transfer.state === 'COMPLETED' ? 'SUCCEEDED' : current_transfer.state;
  return { ...row, state, error: current_transfer.error, result: current_transfer, current_transfer };
}

function retainTransferResult(device, id, agentTransferStatus, completion) {
  const retain = async () => {
    const status = agentTransferStatus({ device, id });
    if (!transferTerminal.has(status?.state)) return;
    const row = await record(id);
    if (row?.device !== device.id || !row.transfer_intent || row.current_transfer
        || !['STARTED', 'RUNNING', 'UNKNOWN'].includes(row.state)) return;
    const next = { ...row, current_transfer: transferSnapshot(row.transfer_intent, status) };
    await persist(id, next);
    archiveReceipt(next);
  };
  const report = error => reportArchiveError(id, error.code || 'transfer_receipt_update_failed');
  if (completion) void completion.then(retain).catch(report);
  else void retain().catch(report);
}

export async function transferOperationSnapshot(device, row) {
  const { agentTransferStatus } = await import('../http/transfer/agent.mjs');
  const { id } = row;
  const status = agentTransferStatus({ device, id });
  if (!row.current_transfer && transferTerminal.has(status?.state)) retainTransferResult(device, id, agentTransferStatus);
  return projectTransferReceipt(row, status);
}

async function mutating(device, name, args, action, options) {
  getValidDevice(device.id);
  const { operation_id: id } = args;
  const hash = input => createHash('sha256').update(JSON.stringify([device.id, name, input])).digest('hex');
  const input = options?.operationInput ?? args;
  const transfer = options?.transferIntent;
  const key = hash(transfer ? { ...input, source_path: transfer.source_path, destination_path: transfer.destination_path } : input);
  const keys = transfer ? [key, hash(input), hash({ ...input, source_path: transfer.sourcePath,
    destination_path: transfer.destinationPath ?? input.destination_path })] : [key];
  const previous = await record(id);
  if (previous) {
    if (!operationMatches(previous, device, options, keys)) throw Error('operation_id_conflict');
    archiveReceipt(previous);
    return operationReceipt(previous);
  }
  const row = operationFence(device, name, args, options, key,
    options?.transferIntent && { transfer_intent: options.transferIntent });
  // Both entry points share the exclusive fence before running the action.
  try { await persist(id, row, true); }
  catch (error) {
    if (!fileWrites.has(name) || !['EEXIST', 'operation_id_conflict'].includes(error.code) && error.message !== 'operation_id_conflict') throw error;
    const winner = await record(id);
    if (!winner || !operationMatches(winner, device, options, keys)) throw Error('operation_id_conflict');
    return operationReceipt(winner);
  }
  const audit = controlLogEntry({ source: options?.source ?? 'mcp', client: options?.controllerClient,
    device: device.id, id, action: name, at: row.at });
  let done;
  try {
    if (options?.authorized?.() === false) throw Error('device_pairing_revoked');
    const result = await action({ operationId: id });
    done = { ...row, state: result?.state || 'SUCCEEDED', result, completedAt: Date.now() };
  } catch (error) {
    done = { ...row, state: error.outcomeUnknown ? 'UNKNOWN' : 'FAILED', error: publicErrorCode(error), completedAt: Date.now(),
      ...(row.transfer_intent && error.diagnostic && { diagnostic: error.diagnostic }) };
  }
  done = await persistOperationOutcome(row, done);
  archiveReceipt(done);
  controlLogOutcome(audit, name, done.state, done.error || done.result?.reason || done.result?.error);
  return done;
}

export async function executeHostTool(device, name, args, options, runCommand) {
  const value = await exec(device, name, args, options, runCommand);
  if (!hasHostReceipt(name)) return value;
  const { operation_owner, controller_client, transfer_intent, ...receipt } = value;
  return { ...receipt, computer_id: computerId(), device_id: device.id };
}

export async function readHostOperation(device, args, options) {
  const row = await readOwnedOperation(device, args.operation_id, options?.operationOwner,
    options?.controllerClient, options?.receiptAction);
  if (!hasHostReceipt(row.name)) throw Error('operation_not_found');
  const value = row.name === 'transfer_file' && row.transfer_intent
    ? await transferOperationSnapshot(device, row) : operationReceipt(row);
  const { operation_owner, controller_client, transfer_intent, ...receipt } = value;
  return { ...receipt, computer_id: computerId(), device_id: device.id };
}

export function checkHostTool(device, scope, def, args) {
  checkArgs(def, args);
  const scopes = String(scope || '').split(/\s+/);
  if (!def.annotations.readOnlyHint && !scopes.includes('ra:control')) throw Error('write_scope_required');
  if (!scopes.includes('ra:control') && !scopes.includes('ra:read')) throw Error('scope_required');
  getValidDevice(device.id);
}

async function exec(device, name, args, options, runCommand) {
  const mutate = action => mutating(device, name, args, action, options);
  if (name === 'list_devices') return { devices: [
    { computer_id: computerId(), device_id: device.id, name: computerName(), kind: 'local', root: workspaceRoot() },
  ] };
  if (name === 'transfer_file' || name === 'manage_transfer') {
    const { prepareAgentTransfer, startAgentTransfer, cancelAgentTransfer, agentTransferStatus } =
      await import('../http/transfer/agent.mjs');
    const { runningPeerTransfer } = await import('../http/transfer/peer.mjs');
    const retain = id => retainTransferResult(device, id, agentTransferStatus, runningPeerTransfer(device, id)?.done);
    const { pairedHub, authorized, signal, operationOwner, controllerClient } = options ?? {};
    const canContinue = options?.authorizeBackground ?? authorized;
    if (!authorized?.() || !canContinue?.()) throw Error('transfer_authorization_lost');
    if (name === 'transfer_file') {
      const prepared = options?.transferIntent ?? await prepareAgentTransfer({ device, pairedHub, args, authorized, signal });
      const row = await mutating(device, name, args, async ({ operationId }) => {
        if (!authorized()) throw Error('device_pairing_revoked');
        return transferSnapshot(prepared, await startAgentTransfer({ device, pairedHub, id: operationId, prepared,
          authorized: canContinue }));
      }, { ...options, transferIntent: prepared });
      if (['STARTED', 'RUNNING', 'UNKNOWN'].includes(row.state)) retain(row.id);
      return projectTransferReceipt(row, agentTransferStatus({ device, id: row.id }));
    }
    const original = await readOwnedOperation(device, args.transfer_id, operationOwner, controllerClient, 'transfer_file');
    const prepared = original.transfer_intent;
    if (!prepared) throw Error('transfer_not_found');
    return mutate(async () => {
      if (!authorized()) throw Error('device_pairing_revoked');
      let status = agentTransferStatus({ device, id: original.id });
      if (args.action === 'resume' && (status ?? original.current_transfer)?.state === 'CANCELLED')
        throw Error('transfer_cancelled');
      if (args.action === 'cancel') status = await cancelAgentTransfer({ device, id: original.id });
      else if (status?.state === 'PAUSED' || status?.state === 'UNKNOWN' || !status && original.state === 'STARTED')
        status = await startAgentTransfer({ device, pairedHub, id: original.id, ...(!status && { prepared }),
          authorized: canContinue });
      const receipt = status ? transferSnapshot(prepared, status)
        : original.current_transfer ?? (transferTerminal.has(original.result?.state) ? original.result : null);
      if (!receipt) throw Error('transfer_checkpoint_unavailable');
      if (status) retain(original.id);
      // Only the cancellation receipt describes the race. Keep the original transfer immutable.
      if (args.action === 'cancel' && receipt.state === 'COMPLETED')
        return { ...receipt, cancel_outcome: 'already_completed',
          hint: 'The destination file was committed before cancellation took effect. The file was kept.' };
      return receipt;
    });
  }
  if (name === 'list_files') return process.platform === 'win32'
    ? windowsFileOperation('list', windowsFileRoot(), filePath(args.path), undefined, undefined,
      { limit: args.limit, cursor: args.cursor ?? '' })
    : local.listFiles(workspaceRoot(), filePath(args.path), args.limit, args.cursor ?? '');
  if(name==='read_file')return readWorkspaceFile(args);
  if(name==='grep_files')return grepWorkspaceFiles(args, options?.signal);
  if (name === 'patch_file') return mutate(() => patchWorkspaceFile(args));
  if (name === 'save_file' || name === 'create_file') return mutate(async () => {
    const creating = name === 'create_file';
    const expected = creating ? undefined : args.expected_sha256;
    try {
      return await (process.platform === 'win32'
        ? windowsFileOperation(creating ? 'create' : 'save', windowsFileRoot(), filePath(args.path), args.content, expected,
          creating && args.create_parents ? { create_parents: true } : undefined)
        : local.writeFile(workspaceRoot(), filePath(args.path), args.content, expected, publishFile, undefined, args.create_parents));
    } catch (error) {
      if (creating && !error.outcomeUnknown && (error.code === 'ENOENT' || error.message === 'path_not_found'))
        throw Error('parent_not_found');
      throw error;
    }
  });
  if (name === 'run_command') return mutate(() => {
    options?.signal?.throwIfAborted();
    if (options?.authorized && !options.authorized()) throw Error('device_pairing_revoked');
    getValidDevice(device.id);
    return runCommand({ cwd: terminalDirectory(args.cwd, options?.publicCall), command: args.command,
      timeoutMs: args.timeout_ms, signal: options?.signal });
  });
  throw Error('tool_not_found');
}
