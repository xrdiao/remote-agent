import { commitFusion, flushFusion, fusionEffect } from './state.mjs';

export async function runNativeEffect(run, { id, kind, data, canSettle = () => true, recover }, perform, accept) {
  const existing = run.effects.find(row => row.id === id);
  if (existing?.status === 'done') return existing.operationReceipt;
  // Only an explicitly classified native preflight rejection is retryable.
  // Transport failures and post-submit outcomes remain unknown and non-replayable.
  const recoverOnly = existing && ['executing', 'outcomeUnknown'].includes(existing.status) && recover;
  if (existing && existing.status !== 'preflightRejected' && !recoverOnly)
    throw new Error(existing.status === 'failed' ? existing.error || 'native_operation_failed' : '该原生操作的结果待核对');
  if (!recoverOnly) commitFusion(run, next => {
    const effect = fusionEffect(next, kind, data, id);
    Object.assign(effect, { status: 'executing', startedAt: Date.now() });
    if (existing) { effect.retryAfterPreflight = (effect.retryAfterPreflight || 0) + 1; delete effect.error; }
  });
  const settle = (status, error, receipt) => {
    if (!canSettle() || !['executing', 'outcomeUnknown'].includes(run.effects.find(row => row.id === id)?.status)) return;
    commitFusion(run, next => {
      const effect = next.effects.find(row => row.id === id);
      if (status === 'done') accept?.(next);
      Object.assign(effect, { status, endedAt: Date.now(), ...(error ? { error: error.message } : {}),
        ...(receipt && { operationReceipt: receipt }) });
      if (!error) delete effect.error;
    });
  };
  await flushFusion(run);
  let receipt;
  try { receipt = await (recoverOnly ? recover() : perform()); }
  catch (error) { settle(error.nativeRejected ? 'failed' : 'outcomeUnknown', error, error.receipt); await flushFusion(run); throw error; }
  settle('done', undefined, recover ? receipt : undefined);
  await flushFusion(run);
  return receipt;
}

export const nativeStopId = (attemptId, native) => 'native-stop:' + attemptId + ':' + native.turnId;

export function runNativeStop(run, attemptId, native, canSettle, perform) {
  return runNativeEffect(run, {
    id: nativeStopId(attemptId, native), kind: 'native-stop', data: { attemptId, native }, canSettle,
  }, perform);
}

export function markFusionSubmitting(attempt, intent, duplicateMessage) {
  if (attempt.submission !== 'not_submitted') throw new Error(duplicateMessage);
  Object.assign(attempt, { status: 'submitting', submission: 'submitting',
    submittedAt: Date.now(), submitIntent: intent });
}

export function nativeTerminalOf(turn) {
  return { text: turn.text || '', completed: !turn.supersededBy && !!turn.completed, error: turn.error || '',
    endedAt: Date.now(), stopped: !!turn.supersededBy || !!turn.stopped,
    confirmedCancellation: turn.stopped === true && !turn.supersededBy,
    ...(turn.supersededBy ? { supersededBy: turn.supersededBy } : {}) };
}

export function recordNativeTerminal(run, attempt, terminal) {
  Object.assign(attempt, { nativeTerminal: terminal, nativeGenerationEndedAt: terminal.endedAt });
  delete attempt.stopError;
  delete attempt.stopOutcomeUnknown;
  delete attempt.outcomeUnknown;
  const stop = run.effects.find(row => row.kind === 'native-stop' && row.data.attemptId === attempt.id
    && row.data.native?.threadId === attempt.native?.threadId && row.data.native?.turnId === attempt.native?.turnId);
  if (stop) {
    stop.observedEndedAt = terminal.endedAt;
    if (['executing', 'outcomeUnknown'].includes(stop.status)) stop.status = 'reconciled';
  }
}
