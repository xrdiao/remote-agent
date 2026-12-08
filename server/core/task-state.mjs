import { checkLegacyTaskTransition } from './contract-views.mjs';
import { agentDefinitions, hasTaskAddress, taskAddressCapability, waitsForIdleQueue } from '../agents/definitions.mjs';

const active = ['ACKNOWLEDGED', 'RUNNING', 'WAITING'];
const terminal = ['COMPLETED', 'FAILED', 'CANCELLED'];
export const settled = new Set(terminal);
const observed = [...active, ...terminal, 'UNKNOWN'];
const transitions = new Map(Object.entries({
  QUEUED: ['STARTING', 'CANCELLED'],
  STARTING: ['QUEUED', 'CREATED', 'SUBMITTING', 'CANCELLED', 'FAILED', 'UNKNOWN'],
  CREATED: ['SUBMITTING', 'CANCELLED', 'FAILED', 'UNKNOWN'],
  SUBMITTING: ['STARTING', 'CREATED', ...observed],
  ACKNOWLEDGED: observed,
  RUNNING: observed,
  WAITING: observed,
  UNKNOWN: observed,
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
}));
export const taskStates = new Set(transitions.keys());

export function ledgerTaskPhase(row) {
  if (settled.has(row.state)) return 'finished';
  if (row.state === 'UNKNOWN') return 'unknown';
  if (row.state === 'WAITING') return 'waiting';
  if (row.state === 'ACKNOWLEDGED' && row.native_queued) return 'native_queued';
  if (active.includes(row.state)) return 'executing';
  if (row.state === 'QUEUED') return row.dispatch_intent ? 'awaiting_dispatch' : 'awaiting_start';
  return 'dispatching';
}

// For a reused session on a fenced transport, the durable submit_preflight
// phase precedes both the original prompt and any native session creation.
export function recoverableFencedPreflight(row) {
  const intent = row.dispatch_intent;
  return row.state === 'SUBMITTING' && row.when === 'idle'
    && !!intent?.client && !!intent.operation_id && Number.isFinite(intent.order)
    && row.mode === 'existing_session' && row.sessionRoute === 'reused'
    && row.dispatch_boundary?.phase === 'submit_preflight' && row.native_request_id === row.task_id
    && !row.native_creation && !row.submitted && !row.native_message_id
    && !row.native_submission && !row.native_queue_id && !row.native_queued
    && (row.native_turn_id == null || row.native_turn_id === '') && !row.native_generation_id
    && hasTaskAddress(row.app, row.window_id, row.thread_id)
    && taskAddressCapability(row.app, row.window_id, 'recoverFencedPreflight');
}

export function assertTaskTransition(previous, row) {
  if (!taskStates.has(row.state)) throw Error('invalid_task_state');
  if (!previous || previous.state === row.state) return;
  checkLegacyTaskTransition(previous.state, row.state);
  if (previous.state === 'SUBMITTING' && row.state === 'QUEUED' && row.dispatch_intent
      && (waitsForIdleQueue(row) || recoverableFencedPreflight(previous))) return;
  if (!transitions.get(previous.state)?.includes(row.state)) throw Error('invalid_task_state_transition');
}

export function taskStartFailure(row, error, isWindows, preflightUncommitted) {
  const phase = row.dispatch_boundary.phase;
  if (phase === 'submitting' && error.outcomeUnknown === false && error.code === 'native_devin_submission_not_triggered'
      && error.nativeSubmitObservation?.failure_reason && !error.nativeSubmitObservation.handler_called_at)
    return { state: 'FAILED', note: error.code };
  if (agentDefinitions[row.app]?.task?.preflightFailureDuringSubmit && phase === 'submitting' && error.outcomeUnknown === false
      && error.code === 'native_opencode_submission_failed') return { state: 'FAILED', note: error.code };
  const approvalBlocked = error.message === 'native_task_approval_initialization_blocked' && row.approval_initialization?.state === 'blocked';
  if (phase === 'submit_preflight' && error.outcomeUnknown === false && (preflightUncommitted || approvalBlocked)) {
    return { state: 'FAILED', note: '' };
  }
  const attempted = ['creating', 'submitting'].includes(phase) && error.outcomeUnknown !== false;
  const storageUnknown = isWindows && error.message === 'write_outcome_unknown' && error.outcomeUnknown === true;
  if (!row.native_creation && !attempted && !storageUnknown) return { state: 'FAILED', note: row.note };
  return { state: 'UNKNOWN', note: row.note || (phase === 'creating' ? 'native_creation_unconfirmed' : 'native_submit_unconfirmed') };
}
