import { TaskAdapterError, evidence, taskBinding } from '../integrations/ra-mcp/task-adapter.mjs';

export { TaskAdapterError, evidence, taskBinding };

export const DRIVER_CONTRACT_VERSION = 1;

const required = {
  runtime: ['probe', 'discover'],
  session: ['listSessions', 'readSession', 'readHistory', 'createSession', 'manageSession'],
  submission: ['send'],
  control: ['cancel', 'approve', 'answerQuestion'],
  settings: ['readSettings', 'updateSettings'],
  events: ['subscribe'],
};

const capabilityOperations = {
  nativeQueue: ['submission', 'readQueue', 'queueAction'],
  fileMentions: ['files', 'fileMentions'],
  attachments: ['files', 'uploadAttachment'],
};
const sendModes = new Set(['start', 'steer', 'queue']);
const outcomes = new Set(['submitted', 'not_submitted', 'unknown']);
const nativeIds = ['nativeRequestId', 'nativeMessageId', 'nativeTurnId', 'nativeQueueId'];

function record(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function requireOperations(implementation, group, names) {
  for (const name of names) {
    if (typeof implementation[group]?.[name] !== 'function')
      throw new TypeError('Missing driver operation: ' + group + '.' + name);
  }
}

/** Validate shape at registration without invoking or binding methods. */
export function defineDriver(implementation, capabilities = {}) {
  if (!record(implementation) || implementation.contractVersion !== DRIVER_CONTRACT_VERSION)
    throw new TypeError('Unsupported driver contract version');
  for (const [group, names] of Object.entries(required)) requireOperations(implementation, group, names);
  for (const [capability, [group, ...names]] of Object.entries(capabilityOperations)) {
    for (const name of names) {
      if (capabilities[capability] || implementation[group]?.[name] !== undefined)
        requireOperations(implementation, group, [name]);
    }
  }
  if (capabilities.taskQueue && !capabilities.nativeQueue)
    throw new TypeError('Tracked queue requires native queue operations');
  if ((implementation.submission.readQueue === undefined) !== (implementation.submission.queueAction === undefined))
    throw new TypeError('Native queue operations must be provided together');

  for (const group of ['files', 'ui', 'ledger', ...Object.keys(required)]) {
    if (implementation[group] === undefined) continue;
    if (!record(implementation[group])) throw new TypeError('Invalid driver group: ' + group);
  }
  const { ledger } = implementation;
  if (ledger && (Object.entries(ledger).some(([key, value]) => value !== undefined && typeof value !== (
      key === 'requiresSubmission' ? 'boolean' : key === 'interruptedNote' || key === 'submitNote' ? 'string' : 'function'
    ))
      || ledger.requiresCommit && !ledger.commit))
    throw new TypeError('Invalid task ledger evidence hooks');
  for (const group of ['files', 'ui', 'ledger', ...Object.keys(required)]) {
    if (implementation[group]) Object.freeze(implementation[group]);
  }
  return Object.freeze(implementation);
}

export function assertDriverSendRequest(request) {
  if (!sendModes.has(request?.mode)) throw new TaskAdapterError('unsupported', 'native_send_mode_unsupported');
  return request;
}

/** A mutation can be submitted even if it has yet to receive an ID (for example a reserved session). */
export function assertDriverReceipt(receipt) {
  if (!record(receipt) || !outcomes.has(receipt.outcome)) throw new TypeError('Invalid driver receipt outcome');
  const { binding, ids, proof, reason } = receipt;
  if (binding?.bindingVersion !== 1 || !binding.app || !binding.transportId) throw new TypeError('Invalid driver receipt binding');
  if (!record(ids) || Object.entries(ids).some(([key, value]) => !nativeIds.includes(key) || typeof value !== 'string' || !value))
    throw new TypeError('Invalid driver receipt native IDs');
  if (reason !== undefined && typeof reason !== 'string' || receipt.outcome !== 'submitted' && !reason)
    throw new TypeError('Invalid driver receipt reason');
  if (receipt.outcome === 'submitted' || proof !== undefined) {
    if (!proof?.kind || proof.source !== binding.transportId || !record(proof.exactIds)
        || binding.threadId && proof.exactIds.threadId !== binding.threadId
        || Object.entries(ids).some(([key, value]) => proof.exactIds[key] !== value))
      throw new TypeError('Invalid driver receipt evidence');
  }
  return receipt;
}
