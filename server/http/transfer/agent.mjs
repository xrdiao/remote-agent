import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { computerId, listDevices, needsTotp } from '../../../lib/auth.mjs';
import { validComputerId, validOperationId } from '../../hub/protocol.mjs';
import { agentPath, openAgentParent, statOptional, transferError, validTransferPath } from './agent-path.mjs';
import { inspectAgentDestination, openAgentDestination } from './agent-upload.mjs';
import { readPeerBlocks, runningPeerTransfer, runPeerTransfer } from './peer.mjs';
import { receiveUploadChunk, reserveAgentUpload, updateAgentUpload, uploadBinding, uploadChunkStatus } from './resumable.mjs';

const shaPattern = /^[a-f0-9]{64}$/;
const etagPattern = /^"[a-f0-9]{64}"$/;
const safeError = error => /^[a-z][a-z0-9_]+$/.test(error?.message) ? error.message : 'transfer_io_failed';
const terminal = state => state === 'COMPLETED' || state === 'FAILED' || state === 'CANCELLED';
const transferCauses = new Set(['source_offline', 'source_transfer_unsupported', 'receiver_transfer_busy',
  'source_connection_changed', 'source_reply_missing', 'source_invalid_binary_reply', 'source_read_timeout',
  'hub_reply_timeout', 'receiver_hub_disconnected', 'receiver_connection_changed',
  'receiver_peer_scope_required', 'hub_transfer_request_invalid', 'source_authorization_unconfirmed',
  'receiver_authority_unconfirmed', 'hub_rejected_or_scope_changed', 'binding_unavailable',
  'authentication_required', 'scope_required', 'unknown_target', 'node_peer_control_disabled',
  'principal_target_not_allowed', 'node_inbound_disabled', 'node_inbound_read_only', 'principal_scope_read_only']);

function diagnostic(error, stage, offset) {
  return { stage, endpoint: stage.startsWith('source_') ? 'source' : 'destination',
    ...(Number.isSafeInteger(offset) && { source_offset: offset }),
    ...(transferCauses.has(error.transferCause) && { cause: error.transferCause }) };
}

function transferFailure(error, stage) {
  return Object.assign(error, { diagnostic: diagnostic(error, stage) });
}

function checkAccess(device, authorized, signal) {
  signal?.throwIfAborted();
  if (authorized?.() !== true || !listDevices().some(row => row.id === device?.id && !needsTotp(row)))
    throw transferError('transfer_authorization_lost');
}

export async function prepareAgentTransfer({ device, pairedHub, args, authorized, signal }) {
  const { source_computer_id: source, source_path: sourcePath, destination_path: destinationPath,
    expected_sha256: expected } = args;
  checkAccess(device, authorized, signal);
  if (!validComputerId(source) || source === computerId()) throw transferError('transfer_distinct_peer_required');
  if (!validTransferPath(sourcePath)) throw transferFailure(transferError('relative_path_required'), 'source_probe');
  if (expected !== undefined && (typeof expected !== 'string' || !shaPattern.test(expected)))
    throw transferFailure(transferError('invalid_expected_sha256'), 'receiver_preflight');
  if (!pairedHub?.readAgentTransfer) throw transferError('transfer_hub_required');
  let location, directory, parent;
  try {
    location = agentPath(destinationPath);
    directory = openAgentDestination(location);
    const stat = statOptional(directory.file());
    if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw transferError('regular_single_link_file_required');
    parent = directory.identity;
  } catch (error) {
    // Canonicalization and source probing must never create receiver paths.
    if (error.message !== 'transfer_destination_parent_not_found' || expected !== undefined || args.create_parents === false)
      throw transferFailure(error, 'receiver_preflight');
    parent = null;
  } finally { directory?.close(); }
  let info;
  try { info = await pairedHub.readAgentTransfer(device, source, { agent: 'probe', path: sourcePath }, { signal }); }
  catch (error) { throw transferFailure(error, 'source_probe'); }
  checkAccess(device, authorized, signal);
  if (!Number.isSafeInteger(info?.size) || info.size < 0 || !etagPattern.test(info.etag) || !validTransferPath(info.path))
    throw transferFailure(transferError('transfer_source_unavailable'), 'source_probe');
  return Object.freeze({ source, sourcePath, destinationPath, location: Object.freeze(location), parent, expected,
    etag: info.etag, size: info.size, source_path: info.path, destination_path: path.join(location.root, location.relative) });
}

export function agentTransferStatus({ device, id }) {
  if (!validOperationId(id)) throw transferError('invalid_transfer_id');
  const upload = uploadBinding(device.id, id);
  if (!upload?.agent) return null;
  const { agent, offset, total, result } = upload;
  const running = runningPeerTransfer(device, id);
  const state = result ? 'COMPLETED' : terminal(agent.state) ? agent.state : running?.agent ? 'RUNNING'
    : agent.phase === 'publishing' ? 'UNKNOWN' : 'PAUSED';
  return { id, state, offset, total,
    ...(result && { sha256: result.sha256 }), ...(agent.error && !result && !running && { error: agent.error,
      ...(agent.diagnostic && { diagnostic: agent.diagnostic }) }) };
}

export async function startAgentTransfer({ device, pairedHub, id, prepared, authorized }) {
  const check = async () => {
    await pairedHub?.refreshTransferAuthority?.();
    checkAccess(device, authorized);
  };
  checkAccess(device, authorized);
  if (!validOperationId(id)) throw transferError('invalid_transfer_id');
  let upload = uploadBinding(device.id, id);
  if (upload && !upload.agent || runningPeerTransfer(device, id) && !upload?.agent)
    throw transferError('operation_id_conflict');
  if (!prepared && !upload) throw transferError('transfer_not_found');
  const { source, sourcePath, location, expected, parent, etag, size } = prepared ?? { ...upload.agent, size: upload.total };
  const destination = path.join(location.root, location.relative);
  const sourceKey = JSON.stringify(['agent', source, sourcePath, location.root, location.relative, expected ?? null]);
  if (upload && upload.sourceKey !== sourceKey) throw transferError('operation_id_conflict');
  const previous = agentTransferStatus({ device, id });
  if (previous && (terminal(previous.state) || previous.state === 'RUNNING')) return previous;
  if (!pairedHub?.readAgentTransfer) throw transferError('transfer_hub_required');
  if (!upload) {
    let identity = parent;
    try {
      // Only after the operation fence and a successful source probe. Resumes
      // must match the original directory, even after a restart.
      if (parent === null && expected === undefined) {
        await check();
        const directory = openAgentParent(location, undefined, true);
        identity = directory.identity;
        directory.close();
      }
      const confirmed = await inspectAgentDestination(location, expected, check);
      await check();
      if (confirmed !== identity) throw transferError('workspace_path_changed');
    } catch (error) { throw transferFailure(error, 'receiver_preflight'); }
    if (runningPeerTransfer(device, id) && !uploadBinding(device.id, id)?.agent)
      throw transferError('operation_id_conflict');
    upload = reserveAgentUpload(device.id, id, { destination, total: size, sourceKey, agent: {
      source, sourcePath, location, parent: identity, expected, etag, ticket: randomUUID(),
    } });
    const current = agentTransferStatus({ device, id });
    if (terminal(current.state) || current.state === 'RUNNING') return current;
  }
  if (upload.agent.etag !== etag || upload.total !== size) throw transferError('transfer_source_changed');

  const controller = new AbortController(), { signal } = controller;
  const checkRunning = async () => {
    signal.throwIfAborted();
    await check();
    signal.throwIfAborted();
  };
  const { ticket } = upload.agent;
  const read = async read => {
    await checkRunning();
    let value;
    try {
      value = await pairedHub.readAgentTransfer(device, source, { ticket, ...read }, { signal });
    } catch (error) {
      const stage = read.agent === 'open' ? 'source_open' : Number.isSafeInteger(read.offset) ? 'source_block' : 'source_verify';
      throw Object.assign(Error(safeError(error)), { diagnostic: diagnostic(error, stage, read.offset) });
    }
    await checkRunning();
    return value;
  };
  const work = async () => {
    try {
      await checkRunning();
      openAgentDestination(location, upload.agent.parent).close();
      const receive = (offset, source, sha256, checkSource) => receiveUploadChunk({
        deviceId: device.id, id, destination, mode: 'replace', total: size, offset, sourceKey, source,
        agent: { sha256, check: checkRunning, signal, checkSource },
      });
      if (upload.agent.phase === 'publishing') {
        await receive(upload.offset, [], upload.agent.sha256);
        return;
      }
      const info = await read({ agent: 'open', path: sourcePath, etag });
      const sha256 = info?.sha256;
      const verifyInfo = (value, stage) => {
        if (value?.etag !== etag || value.size !== size || typeof sha256 !== 'string'
            || !shaPattern.test(sha256) || value.sha256 !== sha256)
          throw transferFailure(transferError('transfer_source_changed'), stage);
      };
      verifyInfo(info, 'source_open');
      const checkSource = async () => verifyInfo(await read({ agent: 'data' }), 'source_verify');
      let { offset, chunkSize } = uploadChunkStatus(device.id, id, { agent: true });
      const window = { parallel: 2, limit: upload.agent.error === 'transfer_source_unavailable' ? 256 * 1024 : undefined };
      do {
        const end = Math.min(size, offset + chunkSize);
        const blocks = readPeerBlocks((offset, length) => read({ agent: 'data', offset, length }), offset, end,
          'transfer_block_digest_mismatch', window);
        const next = await receive(offset, blocks, sha256, checkSource);
        if (next.result) return;
        if (next.offset !== end || end === offset) throw transferError('transfer_offset_unconfirmed');
        offset = next.offset;
      } while (offset <= size);
    } catch (error) {
      const reason = safeError(error);
      const state = upload.agent.phase === 'publishing' ? 'UNKNOWN'
        : signal.aborted ? 'CANCELLED' : reason === 'transfer_source_unavailable' || reason === 'transfer_cancelled' ? 'PAUSED' : 'FAILED';
      const at = Math.max(Date.now(), (upload.agent.diagnostic?.at ?? 0) + 1);
      await updateAgentUpload(device.id, id, { state, error: reason,
        diagnostic: { ...diagnostic(error, 'receiver_checkpoint'), ...error.diagnostic, at } });
    }
  };
  if (!runPeerTransfer(device, { id, agent: controller }, () => work().catch(error =>
    console.error('[transfer] agent checkpoint', safeError(error))))) throw transferError('transfer_busy');
  return agentTransferStatus({ device, id });
}

export async function cancelAgentTransfer({ device, id }) {
  if (!validOperationId(id)) throw transferError('invalid_transfer_id');
  const upload = uploadBinding(device.id, id);
  if (!upload?.agent) return null;
  const running = runningPeerTransfer(device, id);
  if (running?.agent) {
    running.agent.abort(transferError('transfer_cancelled'));
    await running.done;
  }
  if (!upload.result && !terminal(upload.agent.state) && upload.agent.phase !== 'publishing')
    await updateAgentUpload(device.id, id, { state: 'CANCELLED' });
  return agentTransferStatus({ device, id });
}
