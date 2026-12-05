import { timing } from '../../task-timing.mjs';
import { ConversationRef } from '../../session/binding.mjs';
import { PAGE_SRC } from '../../page/build.mjs';
import { markSendSubmitted } from '../../ws/send-lifecycle.mjs';
import { currentTaskDiagnostic, diagnosticEvent } from '../../agent/task-diagnostics.mjs';
import { normalizeReceiptText, withoutAttachmentLabels } from '../../../lib/shared-rules.mjs';

function readWindowTranscript(cdp, target, timeout) {
  return cdp.evaluate(`(() => {
    const h = ${PAGE_SRC}, chat = h.extract();
    return { thread: chat?.thread || '', draft: h.composerDraft(),
      human: (chat?.items || []).filter(it => it.k === 'human'), queued: chat?.queued || [] };
  })()`, { timeout });
}

// Cursor and Devin compare a baseline to the native transcript after writing.
// Each adapter supplies the evidence source and matching rules it supports.
export async function submitPromptKey(key, queued, submit, target, {
  readEvidence = readWindowTranscript, allowRepeatedQueueText = false, requireUniqueEvidence = false, observeDuringSubmit = false,
  preHandlerWindow = 0, matchesText = (native, expected) => normalizeReceiptText(native) === normalizeReceiptText(expected),
  isNewUser = () => true, observeSubmission = () => {}, canAcceptReceipt = () => true,
} = {}) {
  const binding = ConversationRef.capture(this), cdp = binding.cdp, receipt = this.sendNativeReceipt;
  const stillSelected = () => binding.isCurrent(this);
  const imageCount = target?.imageCount || 0;
  const read = timeout => readEvidence(cdp, target, timeout);
  const norm = normalizeReceiptText;
  const trace = currentTaskDiagnostic();
  const record = (phase, details) => diagnosticEvent(phase, { thread_id: binding.threadId, ...details }, trace);
  let before;
  try { before = await read(); }
  catch (error) {
    record('baseline', { reason: 'baseline_read_failed', native_reason: error });
    throw error;
  }
  if (trace) record('baseline', {
    reason: 'baseline_read', baseline_count: before.confirmedCount ?? before.human.length,
    baseline_message_ids: before.human.map(item => item.i), baseline_queue_ids: before.queued.map(item => item.id),
  });
  if (!stillSelected() || target && (target.cdp !== cdp || before.thread !== target.thread)) {
    record('baseline', { reason: 'composer_binding_changed' });
    throw new Error('会话已切换，消息未发送');
  }
  const text = target?.text ?? before.draft;
  const expected = norm(text);
  const human = new Set(before.human.map(it => `${it.i}:${it.sentAt || ''}`));
  const queues = new Set(before.queued.map(it => it.id));
  const queueText = norm(text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 4000));
  const queuedMatches = rows => rows.filter(it => norm(it.t) === queueText).length;
  markSendSubmitted();
  this.lastDraft = text;
  let result, submitError, transportError;
  const dispatch = async () => {
    try { result = submit ? await submit(before) : await this.key(key, { cdp }); }
    catch (error) {
      if (error.code === 'CDP_TRANSPORT') transportError = error.message;
      else submitError = error;
    }
  };
  const dispatchedAt = Date.now();
  record('submit', { reason: 'native_write_started', method: 'desktop-submit', ...(key && { handler: 'key' }) });
  const dispatching = dispatch();
  // Some native composer promises settle at the end of the turn, including
  // any intervening permission or question. Read the native echo meanwhile.
  if (!observeDuringSubmit) await dispatching;
  const queuedResult = () => {
    if (!result?.queueId || (result.imageCount || 0) < imageCount) return false;
    receipt.queueId = result.queueId;
    if (result.message) receipt.message = result.message;
    record('receipt', { reason: 'readback_matched', exact: true, native_queue_id: result.queueId });
    return true;
  };
  const rejectSubmit = () => {
    if (!submitError) return;
    record('receipt', { reason: 'native_write_rejected', native_reason: submitError });
    throw submitError;
  };
  rejectSubmit();
  observeSubmission(result?.submission);
  if (queuedResult()) return true;
  const receiptWindow = timing('desktop_prompt_ack');
  let deadline = Date.now() + Math.max(receiptWindow, preHandlerWindow), handlerObserved = false;
  let previousRead, reason = 'readback_unconfirmed';
  const compareReadback = details => {
    if (!trace) return;
    const signature = JSON.stringify(details);
    if (signature === previousRead) return;
    previousRead = signature;
    record('receipt', details);
  };
  while (Date.now() < deadline) {
    if (!stillSelected()) { reason = 'composer_binding_changed'; break; }
    let after;
    try { after = await read(Math.max(1, deadline - Date.now())); }
    catch (error) {
      rejectSubmit();
      reason = 'readback_failed';
      compareReadback({ reason, native_reason: error });
      if (!observeDuringSubmit) break;
      await new Promise(resolve => setTimeout(resolve, timing('desktop_prompt_poll')));
      continue;
    }
    if (!stillSelected() || before.thread && after.thread && after.thread !== before.thread) {
      reason = 'composer_binding_changed';
      break;
    }
    const observation = result?.submission ?? after.submission;
    observeSubmission(observation);
    const handlerAt = observation?.handler_called_at;
    if (!handlerObserved && Number.isSafeInteger(handlerAt) && handlerAt >= dispatchedAt && handlerAt <= Date.now()) {
      // Devin can spend part of the original window committing the React draft.
      // Start the acceptance budget at the verified native handler, once.
      deadline = Math.max(deadline, handlerAt + receiptWindow);
      handlerObserved = true;
    }
    if (queuedResult()) return true;
    const observed = trace ? { observed_count: after.human.length,
      observed_message_ids: after.human.map(item => item.i), observed_queue_ids: after.queued.map(item => item.id) } : {};
    if (!canAcceptReceipt()) {
      rejectSubmit();
      reason = 'composer_handler_not_called';
      compareReadback({ ...observed, reason, handler_pending: true });
      await new Promise(resolve => setTimeout(resolve, timing('desktop_prompt_poll')));
      continue;
    }
    let stale = 0, imageMismatch = 0, textMismatch = 0;
    const users = after.human.filter(item => {
      if (human.has(`${item.i}:${item.sentAt || ''}`) || !isNewUser(item, before, dispatchedAt)) { stale++; return false; }
      if ((item.images?.length || 0) < imageCount) { imageMismatch++; return false; }
      if (expected && !matchesText(withoutAttachmentLabels(item.t), text)) { textMismatch++; return false; }
      return true;
    });
    const newQueues = users.length && !requireUniqueEvidence ? [] : after.queued.filter(item => norm(item.t) === queueText
      && (item.imageCount || 0) >= imageCount
      && (!queues.has(item.id) || allowRepeatedQueueText && queuedMatches(after.queued) > queuedMatches(before.queued)));
    const matched = users.length + newQueues.length;
    const ambiguous = requireUniqueEvidence && matched > 1;
    reason = ambiguous ? 'readback_ambiguous' : matched ? 'readback_matched'
      : textMismatch ? 'native_candidate_text_mismatch'
        : imageMismatch ? 'native_candidate_attachment_mismatch' : 'no_new_native_message';
    compareReadback({ ...observed, reason, exact: !!matched && !ambiguous, stale_count: stale,
      new_count: after.human.length - stale, text_mismatch_count: textMismatch, image_mismatch_count: imageMismatch,
      matched_count: matched, matched_message_ids: users.map(item => item.i), matched_queue_ids: newQueues.map(item => item.id) });
    if (ambiguous) break;
    if (users.length) {
      receipt.messageId = users[0].i;
      if (users[0].turnId != null) receipt.turnId = users[0].turnId;
      if (before.turnId != null) receipt.previousTurnId = before.turnId;
      return false;
    }
    if (newQueues.length) { receipt.queueId = newQueues[0].id; return true; }
    rejectSubmit();
    await new Promise(resolve => setTimeout(resolve, timing('desktop_prompt_poll')));
  }
  rejectSubmit();
  observeSubmission(result?.submission);
  record('receipt', { reason: 'readback_unconfirmed', native_reason: reason, available: !transportError });
  receipt.pending = true;
  if (transportError) receipt.message = transportError;
  return queued;
}
