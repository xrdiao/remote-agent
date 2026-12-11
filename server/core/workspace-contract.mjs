import { createHash } from 'node:crypto';

export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const digestId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const operationId = value => typeof value === 'string'
  && /^\d{13}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

export const workspaceActions = Object.freeze(['list-files', 'read-file', 'create-file', 'save-file',
  'open-terminal', 'read-terminal', 'send-terminal', 'interrupt-terminal', 'close-terminal']);

export class RaCoreError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
