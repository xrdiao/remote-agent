import path from 'node:path';
import { DATA_DIR } from '../../../../lib/auth.mjs';
import { createPersistentPromptQueue } from '../../shared/persistent-prompt-queue.mjs';
import { acpError, nativeId } from './client.mjs';
import { unsupportedAcp } from './driver.mjs';
import { devinAcp, devinProject } from './state.mjs';

export function createDevinAcpQueue(options = {}) {
  return createPersistentPromptQueue({
    app: 'devin', source: 'devin-acp-queue', runtime: devinAcp,
    file: path.join(DATA_DIR, 'devin-acp-next-turn.json'), resolveProject: devinProject, idValue: nativeId,
    reject: code => { throw acpError('definitely_not_applied', code); },
    unsupported: unsupportedAcp, interruptedReason: 'devin_acp_queue_interrupted', trackActivity: false, ...options,
  });
}
export const devinAcpQueue = createDevinAcpQueue();
