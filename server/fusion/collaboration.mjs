import { createHash } from 'node:crypto';
import { toolResult } from '../../lib/mcp-tool-result.mjs';
import { agentMessageReceipt } from '../../lib/agent-message.mjs';
import { runNativeEffect } from './effects.mjs';
import { getFusionProvider } from '../agents/registry-access.mjs';
import { fusionWorkerCollaboration } from './provider-contract.mjs';
import { commitFusion, flushFusion, fusionAttemptWorkIds, fusionEvent } from './state.mjs';

export const COLLABORATION_MESSAGE = 'collaboration_message';
const messageKinds = ['info', 'help', 'proposal'];
export const collaborationKind = event => event.data.kind ?? 'info';
export const collaborationReceipt = event => agentMessageReceipt({ stored_at: event.at,
  delivered_at: event.receivedAt, read_at: event.readAt ?? (event.receiptSource === 'tool_ack' ? event.receivedAt : null) });
export const collaborationState = status => status === 'awaiting_review' ? 'reported' : status;
export const goalSummary = goal => Array.from(String(goal || '').replace(/\s+/g, ' ').trim()).slice(0, 160).join('');

export function collaborationTasks(run, workId) {
  return run.tasks.filter(task => task.workId === workId).sort((a, b) =>
    Number(['queued', 'preparing', 'submitting', 'running', 'stopping', 'unknown'].includes(a.status))
    - Number(['queued', 'preparing', 'submitting', 'running', 'stopping', 'unknown'].includes(b.status)))
    .slice(-24).map(task => {
      const assignment = run.assignments.findLast(row => row.taskId === task.id);
      const attempt = run.attempts.findLast(row => row.taskId === task.id);
      return { id: task.id, taskId: task.id, workerId: task.workerId, status: task.status, goal: goalSummary(task.goal),
        app: assignment?.app, host: task.workerProject?.host || run.works.find(w => w.id === workId)?.project?.host || 'local',
        worker_collaboration: fusionWorkerCollaboration(task, attempt, getFusionProvider(assignment?.app)) };
    });
}

export function collaborationEnvelope(run, event) {
  const { id, at, data } = event;
  const attempt = run.attempts.find(row => row.id === data.attemptId);
  const task = run.tasks.find(row => row.id === attempt?.taskId);
  return { id, at, ...data, kind: collaborationKind(event), receipt: collaborationReceipt(event),
    ...(task && { taskId: task.id, taskGoal: goalSummary(task.goal) }) };
}
const text = { type: 'string' };
const references = { type: 'array', maxItems: 8, items: { ...text, maxLength: 256 } };
const ack = { type: 'array', maxItems: 12, items: text };
export const collaborationInput = {
  type: 'object', additionalProperties: false, required: ['op'],
  properties: {
    op: { type: 'string', enum: ['send', 'read'] },
    to: { ...text, description: 'A different teammate in the current work item. Workers default to main. Main must name a Worker ID; for user attention use ask_user.' },
    clientRequestId: { ...text, description: 'Stable request ID for send.' },
    kind: { type: 'string', enum: messageKinds, description: 'info shares updates or references, help requests assistance, proposal suggests a task or coordination change.' },
    text: { ...text, maxLength: 4096 }, references, ack,
  },
};
export const collaborationTool = {
  name: 'ra_fusion_collaborate',
  description: 'Discover teammates and read the inbox with read. Use send for progress (info), help or proposals. Pass ack with received message IDs. References are data and carry no access grant.',
  inputSchema: collaborationInput,
};

export function collaborationMessages(run, workId, recipient) {
  return run.events.filter(event => event.type === COLLABORATION_MESSAGE && (!workId || event.data.workId === workId)
    && (!recipient || event.data.to === recipient));
}

const workerInWork = (run, workerId, workId) => run.tasks.some(row => row.workerId === workerId && row.workId === workId
  && !row.stopRequested && row.status !== 'cancelled');

export function collaborationInbox(run, workId, recipient) {
  return collaborationMessages(run, workId, recipient).filter(event => !event.deliveredTo).slice(0, 12)
    .map(event => collaborationEnvelope(run, event));
}

export function acknowledgeCollaboration(run, workId, actor, ids, source = 'tool_ack') {
  if (!ids.length) return;
  const selected = new Set(ids);
  const stamp = Date.now();
  for (const row of collaborationMessages(run, workId, actor.id)) {
    if (!selected.has(row.id)) continue;
    if (!row.deliveredTo) {
      row.deliveredTo = actor.turnId;
      row.receivedAt = stamp;
      row.receiptSource = source;
    }
    if (source === 'tool_ack') row.readAt ??= row.receiptSource === 'tool_ack' ? row.receivedAt : stamp;
  }
}

function validText(value, max) {
  return typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= max;
}

export async function communicate(run, actor, input, wake) {
  const work = run.works.find(row => row.id === actor.workId);
  if (!work || run.stopRequested || ['completed', 'stopped', 'stopping'].includes(work.status))
    throw Error('fusion_collaboration_work_closed');
  if (!input || !['read', 'send'].includes(input.op)) throw Error('fusion_collaboration_invalid_operation');
  const acknowledgements = input.ack ?? [];
  if (!Array.isArray(acknowledgements) || acknowledgements.length > 12 || acknowledgements.some(id => !validText(id, 80)))
    throw Error('fusion_collaboration_invalid_ack');
  let entry;
  if (input.op === 'send') {
    const to = input.to ?? 'main', content = input.text ?? '';
    const refs = input.references ?? [], kind = input.kind ?? 'info';
    const invalid = !messageKinds.includes(kind) ? ['kind', messageKinds]
      : !validText(to, 100) || to === actor.id ? ['to', 'Use another teammate ID in this work. To ask the user, use ask_user.']
      : !validText(input.clientRequestId, 128) ? ['clientRequestId', 'Use a stable identifier for this send.']
      : !Array.isArray(refs) || refs.length > 8 || refs.some(ref => !validText(ref, 256))
        ? ['references', 'Use up to eight reference strings.']
        : (content !== '' && !validText(content, 4096)) || (!content && !refs.length)
          ? ['text', 'Include message text or a reference. Text is limited to 4096 UTF-8 bytes.'] : null;
    if (invalid) {
      const [field, expected] = invalid;
      throw Object.assign(Error('fusion_collaboration_invalid_message'), { collaborationFeedback: { field, expected } });
    }
    const id = 'message:' + createHash('sha256')
      .update(JSON.stringify([run.id, work.id, actor.id, input.clientRequestId])).digest('hex');
    entry = run.events.find(row => row.id === id);
    if (entry) {
      if (JSON.stringify([entry.data.to, entry.data.text, entry.data.references, collaborationKind(entry)]) !== JSON.stringify([to, content, refs, kind]))
        throw Error('fusion_collaboration_request_conflict');
    } else {
      if (to !== 'main' && !workerInWork(run, to, work.id)) throw Error('fusion_collaboration_recipient_out_of_scope');
      const recent = run.events.filter(row => row.type === COLLABORATION_MESSAGE && row.data.from === actor.id
        && row.at > Date.now() - 10000);
      if (recent.length >= 6 || collaborationMessages(run, work.id, to).filter(row => !row.deliveredTo).length >= 48)
        throw Error('fusion_collaboration_rate_limited');
      entry = commitFusion(run, next => {
        acknowledgeCollaboration(next, work.id, actor, acknowledgements);
        return fusionEvent(next, COLLABORATION_MESSAGE, {
          workId: work.id, from: actor.id, to, attemptId: actor.attemptId, kind, text: content, references: refs,
        }, id);
      });
    }
  }
  if (acknowledgements.length && collaborationMessages(run, work.id, actor.id)
      .some(row => collaborationReceipt(row).state !== 'read' && acknowledgements.includes(row.id)))
    commitFusion(run, next => acknowledgeCollaboration(next, work.id, actor, acknowledgements));
  await flushFusion(run);
  if (entry && !entry.deliveredTo) wake?.();
  return {
    ...(entry && { message: { id: entry.id, state: entry.deliveredTo ? 'received' : 'queued', receipt: collaborationReceipt(entry) } }),
    inbox: collaborationInbox(run, work.id, actor.id),
    work: { id: work.id, status: work.status, tasks: collaborationTasks(run, work.id) },
  };
}

export function mainCollaborationActor(run, native, workId) {
  const attempt = run.attempts.find(row => row.kind === 'main' && row.status === 'running' && !row.endedAt && !row.nativeTerminal
    && row.bindingId === run.main.bindingId && row.native?.threadId === native.threadId && row.native.turnId === native.turnId);
  const works = attempt ? fusionAttemptWorkIds(run, attempt) : [];
  const selected = workId ?? (works.length === 1 ? works[0] : '');
  if (!works.includes(selected)) throw Error('fusion_collaboration_actor_out_of_scope');
  return { id: 'main', attemptId: attempt.id, turnId: native.turnId, workId: selected };
}

export function workerCollaborationTools({ run, binding, attemptId, active, wake }) {
  return {
    tools: [collaborationTool],
    instructions: 'Within this work item, read shows teammates and the inbox. send can target main or a teammate workerId. kind can be info, help, or proposal. queued means awaiting confirmed receipt. References do not grant access.',
    async invoke({ tool, arguments: args, ...native }, signal) {
      try {
        const attempt = run.attempts.find(row => row.id === attemptId && row.kind === 'task' && row.bindingId === binding.id
          && row.status === 'running' && !row.endedAt && !row.stopRequested);
        const assignment = run.assignments.find(row => row.id === attempt?.assignmentId);
        if (tool !== collaborationTool.name || signal?.aborted || !active() || !assignment || !native?.turnId
            || native.threadId !== binding.threadId || (attempt.native?.turnId && attempt.native.turnId !== native.turnId))
          throw Error('fusion_collaboration_actor_out_of_scope');
        return toolResult(await communicate(run, {
          id: assignment.agentId, turnId: native.turnId, attemptId, workId: attempt.workId,
        }, args, wake));
      } catch (error) {
        return toolResult({ error: error.fusionStoreError ? 'fusion_collaboration_store_unavailable' : error.message }, true);
      }
    },
  };
}

export function collaborateWithActiveTurns(runner) {
  const { run, agent, controller } = runner;
  if (run.stopRequested) return;
  const effects = run.effects.filter(row => row.kind === 'collaboration-steer');
  const attempted = new Set(effects.flatMap(row => row.data.messageIds || [row.data.messageId]));
  const batches = new Map();
  for (const message of collaborationMessages(run)) {
    if (message.deliveredTo || attempted.has(message.id)) continue;
    const key = JSON.stringify([message.data.workId, message.data.to]);
    if (!batches.has(key)) batches.set(key, []);
    batches.get(key).push(message);
  }
  for (const batch of batches.values()) {
    const { workId, to } = batch[0].data;
    const main = to === 'main';
    const attempt = run.attempts.findLast(row => row.status === 'running' && row.native?.turnId && !row.endedAt
      && !row.nativeTerminal && !row.stopRequested && (main
        ? row.kind === 'main' && row.bindingId === run.main.bindingId && fusionAttemptWorkIds(run, row).includes(workId)
        : row.kind === 'task' && row.workId === workId
          && run.assignments.some(assignment => assignment.id === row.assignmentId && assignment.agentId === to)));
    if (!attempt) continue;
    const live = main ? controller.context : agent.active?.get(attempt.id)?.context;
    if (!live?.native || live.native.threadId !== attempt.native.threadId) continue;
    const reserved = main ? attempt.eventIds : attempt.collaborationMessageIds;
    const messages = batch.filter(row => !reserved?.includes(row.id)).slice(0, 6);
    if (!messages.length) continue;
    const provider = agent.providerFor(live);
    if (!provider.steerCollaboration) continue;
    const previous = [...run.effects].reverse().find(row => row.kind === 'collaboration-steer' && row.data.to === to);
    if (previous?.status === 'executing') continue; // Its completion wakes the runner.
    const delay = Math.max(0, (previous?.startedAt ?? 0) + 2000 - Date.now());
    if (delay || main && controller.pending?.size) {
      const pendingKey = !delay && main ? JSON.stringify([...controller.pending.keys()]) : '';
      runner.rescanCollaboration?.(Math.max(delay, 250), pendingKey);
      continue;
    }
    const messageIds = messages.map(row => row.id);
    const id = 'collaboration-steer:' + messageIds[0];
    const stillPending = () => !runner.closed && !run.stopRequested && messageIds.every(messageId =>
      run.events.some(event => event.id === messageId && !event.deliveredTo))
      && run.attempts.some(row => row.id === attempt.id && row.status === 'running' && !row.stopRequested);
    let receipt;
    void runNativeEffect(run, {
      id, kind: 'collaboration-steer', data: { messageIds, to, attemptId: attempt.id, native: attempt.native },
      canSettle: () => !runner.closed,
    }, async () => {
      receipt = await provider.steerCollaboration(live, attempt.native, messages.map(row => collaborationEnvelope(run, row)), stillPending);
    }, next => {
      acknowledgeCollaboration(next, workId, { id: to, turnId: attempt.native.turnId }, messageIds, 'native_steer');
      next.effects.find(row => row.id === id).receipt = receipt;
    }).catch(error => {
      if (error.fusionStoreError) runner.blockMain(error);
    }).finally(() => runner.wake());
  }
}
