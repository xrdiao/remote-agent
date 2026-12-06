import { taskTransport } from '../agents/definitions.mjs';

export const TASK_ADAPTER_VERSION = 1;
const errorKinds = new Set(['unsupported', 'temporarily_unavailable', 'outcome_unknown',
  'binding_mismatch', 'definitely_not_applied']);
const required = ['probeRuntime', 'listSessions', 'readSession', 'validateTask', 'planCreate',
  'createSession', 'verifyBinding', 'send', 'readProgress', 'reconcile',
  'prepareCancel', 'cancel', 'verifyCancel', 'prepareApproval', 'approve',
  'prepareQuestion', 'answerQuestion', 'subscribeSignals'];
const optional = { readSettings: 'readSettings', updateSettings: 'updateSettings',
  nativeQueue: 'readQueue', steer: 'steer', manageSession: 'manageSession' };
const ledgerOperations = ['preflight', 'commit', 'lateCreation', 'lateReceipt', 'classifySubmission', 'promotedReceipt',
  'approvalPlan', 'canReconcile', 'canInspectInterruptedRouting', 'preflightUncommitted', 'durableCommit', 'reset',
  'requiresCommit', 'reconcileApproval', 'confirmReject', 'confirmInterruption', 'capturePending', 'waitingEvidence',
  'directAddress', 'directProof', 'startDiagnostic', 'diagnosticError'];

export class TaskAdapterError extends Error {
  constructor(kind, code = kind, options) {
    if (!errorKinds.has(kind)) throw new TypeError(`Invalid task adapter error: ${kind}`);
    super(code, options);
    this.name = 'TaskAdapterError';
    this.kind = kind;
    this.code = code;
    this.outcomeUnknown = kind === 'outcome_unknown';
  }
}

export function defineTaskAdapter(implementation, capabilities = {}) {
  if (implementation.contractVersion !== TASK_ADAPTER_VERSION)
    throw new TypeError('Unsupported task adapter contract version');
  for (const name of required)
    if (typeof implementation[name] !== 'function') throw new TypeError(`Missing task adapter operation: ${name}`);
  for (const [capability, name] of Object.entries(optional))
    if (capabilities[capability] && typeof implementation[name] !== 'function')
      throw new TypeError(`Missing task adapter operation: ${name}`);
  if (capabilities.nativeQueue && typeof implementation.queueAction !== 'function')
    throw new TypeError('Missing task adapter operation: queueAction');
  if (capabilities.taskQueue && !capabilities.nativeQueue) throw new TypeError('Tracked queue requires native queue operations');
  const ledger = implementation.ledger;
  if (ledger) {
    if (typeof ledger !== 'object'
        || ledgerOperations.some(name => ledger[name] !== undefined && typeof ledger[name] !== 'function')
        || ledger.requiresCommit && !ledger.commit)
      throw new TypeError('Invalid task ledger evidence hooks');
    Object.freeze(ledger);
  }
  return Object.freeze(implementation);
}

export function taskBinding(definition, device, value = {}) {
  const { transports } = definition.task;
  const windowId = (value.window_id ?? value.windowId) || undefined;
  const threadId = value.thread_id ?? value.threadId;
  const address = taskTransport(definition.task, windowId, threadId);
  const transport = value.transportId || address?.transportId;
  if (!Object.values(transports).includes(transport) || (windowId || threadId) && transport !== address?.transportId)
    throw new TaskAdapterError('binding_mismatch', 'binding_mismatch');
  const project = value.project_path ?? value.workspace ?? value.project ?? value.projectPath;
  return {
    bindingVersion: 1,
    app: definition.id,
    transportId: transport,
    deviceId: typeof device === 'string' ? device : device?.id,
    projectScope: value.project_scope ?? value.projectScope,
    projectPath: typeof project === 'object' ? project?.root : project,
    threadId,
    nativeSessionId: value.nativeSessionId ?? threadId,
    windowId,
    generationId: value.native_generation_id ?? value.generationId,
  };
}

export function evidence(kind, binding, ids = {}) {
  return { kind, source: binding.transportId,
    exactIds: Object.fromEntries(Object.entries({ threadId: binding.threadId, ...ids })
      .filter(([, value]) => value !== '' && value != null)) };
}

export function sameBinding(binding, seen) {
  return !!seen && seen.app === binding.app && seen.deviceId === binding.deviceId
    && seen.transportId === binding.transportId && (!binding.threadId || binding.threadId === seen.threadId
      && binding.windowId === seen.windowId)
    && (!binding.windowId || binding.windowId === seen.windowId)
    && (!binding.projectPath || seen.projectPath === binding.projectPath)
    && (!binding.projectScope || seen.projectScope === binding.projectScope);
}
export function hasExactEvidence(binding, result) {
  const proof = result?.proof, seen = result?.binding;
  return sameBinding(binding, seen) && proof?.source === seen.transportId
    && !!seen.threadId && proof.exactIds?.threadId === seen.threadId;
}
