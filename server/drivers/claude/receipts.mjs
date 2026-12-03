import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from '../../../lib/auth.mjs';
import { UUID } from './protocol.mjs';

const terminalStates = new Set(['completed', 'failed', 'cancelled']);
const operation = (binding, messageId, taskId) => taskId === messageId && UUID.test(taskId || '')
  ? [binding.app, binding.deviceId, binding.transportId, binding.projectPath, binding.threadId, taskId] : null;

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
          !terminalStates.has(row.state) || !UUID.test(row.resultId || '')) return null;
      return { state: row.state, resultId: row.resultId, requestId: taskId, accepted: true };
    },

    async write(turn, { state, resultId }) {
      const ids = operation(turn.binding, turn.messageId, turn.taskId);
      if (!ids || turn.requestId !== turn.taskId || !terminalStates.has(state) || !UUID.test(resultId || '')) return;
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const temp = path.join(directory, '.' + randomUUID());
      try {
        await fs.writeFile(temp, JSON.stringify({ version: 1, ids, resultId, state }), { mode: 0o600, flag: 'wx' });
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
