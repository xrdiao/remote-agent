import path from 'node:path';
import { DATA_DIR } from '../../../lib/auth.mjs';
import { createPersistentPromptQueue } from '../shared/persistent-prompt-queue.mjs';
import { AGY, agy, agyDirectory, idValue, unsupported } from './state.mjs';
import { agyError } from './client.mjs';

export function createAgyQueue(options = {}) {
  return createPersistentPromptQueue({
    app: AGY, source: 'agy-acp-queue', runtime: agy,
    file: path.join(DATA_DIR, 'agy-next-turn.json'), resolveProject: agyDirectory, idValue,
    reject: code => { throw agyError('definitely_not_applied', code); },
    unsupported, interruptedReason: 'agy_queue_interrupted', ...options,
  });
}
export const agyQueue = createAgyQueue();
