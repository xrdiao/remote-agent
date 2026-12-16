import path from 'node:path';
import { DATA_DIR } from '../../../lib/auth.mjs';
import { createPersistentPromptQueue } from '../shared/persistent-prompt-queue.mjs';
import { DSH, dsh, dshDirectory, idValue, unsupported } from './state.mjs';
import { dshError } from './client.mjs';

export function createDshQueue(options = {}) {
  return createPersistentPromptQueue({
    app: DSH, source: 'dsh-acp-queue', runtime: dsh,
    file: path.join(DATA_DIR, 'dsh-next-turn.json'), resolveProject: dshDirectory, idValue,
    reject: code => { throw dshError('definitely_not_applied', code); },
    unsupported, interruptedReason: 'dsh_queue_interrupted', ...options,
  });
}
export const dshQueue = createDshQueue();
