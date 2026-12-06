import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from '../../../lib/auth.mjs';
import { CLAUDE_AUTH_FAILURE, UUID } from './protocol.mjs';

const terminalStates = new Set(['completed', 'failed', 'cancelled']);
const operation = (binding, messageId, taskId) => taskId === messageId && UUID.test(taskId || '')
  ? [binding.app, binding.deviceId, binding.transportId, binding.projectPath, binding.threadId, taskId] : null;

function terminalEvidence(value) {
  return UUID.test(value.resultId || '')
    || value.state === 'failed' && value.errorCode === CLAUDE_AUTH_FAILURE && typeof value.error === 'string' && !!value.error
    || value.state === 'cancelled' && value.closedByRelay === true;
}

export function createClaudeReceiptStore(directory) {
  const filename = ids => path.join(directory, createHash('sha256').update(JSON.stringify(ids)).digest('hex') + '.json');

  return {
    async read(binding, messageId, taskId) {
      const ids = operation(binding, messageId, taskId);
      if (!ids) return null;
      // A native transcript is a history view. This record is a separate,
      // exact result from the query that submitted the original task.
      const row = await fs.readFile(filename(ids), 'utf8').then(JSON.parse).catch(() => null);
      if (row?.version !== 1 || JSON.stringify(row.ids) !== JSON.stringify(ids) ||
          !terminalStates.has(row.state) || !terminalEvidence(row)) return null;
      return { state: row.state, resultId: row.resultId, requestId: taskId, accepted: row.accepted !== false,
        ...(row.errorCode && { errorCode: row.errorCode, reason: row.errorCode }),
        ...(row.modelEvidence && { modelEvidence: row.modelEvidence }),
        ...(row.error && { error: row.error }) };
    },

    async write(turn, terminal) {
      const { state, resultId, error, errorCode, closedByRelay, modelEvidence } = terminal;
      const ids = operation(turn.binding, turn.messageId, turn.taskId);
      if (!ids || turn.requestId !== turn.taskId || !terminalStates.has(state) || !terminalEvidence(terminal)) return;
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const temp = path.join(directory, '.' + randomUUID());
      try {
        await fs.writeFile(temp, JSON.stringify({ version: 1, ids, resultId, state,
          ...(error && { error }), ...(errorCode && { errorCode, accepted: !!turn.accepted }),
          ...(closedByRelay && { closedByRelay: true }), ...(modelEvidence && { modelEvidence }) }), { mode: 0o600, flag: 'wx' });
        await fs.link(temp, filename(ids)).catch(error => {
          if (error.code !== 'EEXIST') throw error;
        });
      } finally {
        await fs.unlink(temp).catch(() => {});
      }
    },
  };
}

export const claudeReceipts = createClaudeReceiptStore(path.join(DATA_DIR, 'claude-receipts'));
