import path from 'node:path';
import { DATA_DIR } from '../../../../lib/auth.mjs';
import { createPersistentPromptQueue } from '../../shared/persistent-prompt-queue.mjs';
import { acpError } from '../../shared/acp-stdio-client.mjs';
import { requestIdValue } from './client.mjs';
import { unsupportedGrok } from './driver.mjs';
import { grokAcp, grokProject } from './state.mjs';

export const grokQueue = createPersistentPromptQueue({
  app: 'cursor', source: 'grok-acp-queue', runtime: grokAcp,
  file: path.join(DATA_DIR, 'grok-acp-next-turn.json'), resolveProject: grokProject, idValue: requestIdValue,
  reject: code => { throw acpError('definitely_not_applied', code); },
  unsupported: unsupportedGrok, interruptedReason: 'grok_acp_queue_interrupted',
});
