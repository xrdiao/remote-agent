
import path from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { channelRequestId } from './runtime.mjs';

const relative = value => typeof value === 'string' && value.length > 0 && !value.includes('\\')
  && value.split('/').every(part => part && part !== '.' && part !== '..');
const id = /^[a-f0-9]{16}$/;
const sha = /^[a-f0-9]{64}$/;

async function present(file, root, expected) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || await realpath(file) !== path.join(root, path.basename(file)))
      throw Error('channel_artifact_path_outside_spool');
    const hash = createHash('sha256');
    for await (const block of createReadStream(file)) hash.update(block);
    if (hash.digest('hex') !== expected) throw Error('channel_artifact_digest_mismatch');
    return file;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function stageChannelArtifact({ call, config, artifact, source, messageId, channelId }) {
  const { artifact_relay_id: sink, artifact_receive_dir: dir, output_root: spool } = config;
  if (!id.test(sink ?? '') || !id.test(source ?? '') || !relative(dir) || !spool) throw Error('channel_artifact_spool_unconfigured');
  if (!relative(artifact.path) || !sha.test(artifact.sha256)) throw Error('channel_artifact_invalid');
  const root = await realpath(spool);
  const label = path.posix.basename(artifact.path).replace(/[^\p{L}\p{N}_.-]/gu, '_');
  const key = channelRequestId(channelId, 'artifact', JSON.stringify([messageId, source, artifact.path, artifact.sha256]));
  if (source === sink && path.posix.dirname(artifact.path) !== dir) throw Error('channel_artifact_local_path_outside_spool');
  const name = source === sink ? path.posix.basename(artifact.path) : key.slice(-24) + '-' + label;
  const file = path.join(root, name);
  if (source === sink) {
    if (await present(file, root, artifact.sha256)) return file;
    throw Error('channel_artifact_not_found');
  }
  if (await present(file, root, artifact.sha256)) {
    const status = await call('operation_status', { action: 'transfer_file', client_request_id: key }, sink);
    if (status?.current_transfer?.state === 'COMPLETED' || status?.result?.state === 'COMPLETED') return file;
    if (status?.error && status.error !== 'operation_not_found') throw Error(status.error);
    throw Error('channel_artifact_transfer_pending');
  }
  const transfer = await call('transfer_file', { source_computer_id: source, source_path: artifact.path,
    destination_path: dir + '/' + name, client_request_id: key }, sink);
  if (transfer?.error || ['FAILED','CANCELLED'].includes(transfer?.state)) throw Error(transfer.error || transfer.state);
  if (await present(file, root, artifact.sha256)) return file;
  throw Error('channel_artifact_transfer_pending');
}
