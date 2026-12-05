import { agentDefinitions, waitsForIdleQueue } from '../../agents/definitions.mjs';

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

export function assertTaskTransition(previous, row) {
  if (!taskStates.has(row.state)) throw Error('invalid_task_state');
  if (!previous || previous.state === row.state) return;
  if (previous.state === 'SUBMITTING' && row.state === 'QUEUED' && row.dispatch_intent && waitsForIdleQueue(row)) return;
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
