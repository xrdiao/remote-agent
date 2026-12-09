import { createHash } from 'node:crypto';
import { toolResult } from '../../lib/mcp-tool-result.mjs';
import { runNativeEffect } from './effects.mjs';
import { commitFusion, flushFusion, fusionAttemptWorkIds, fusionEvent } from './state.mjs';

export const COLLABORATION_MESSAGE = 'collaboration_message';
const text = { type: 'string' };
const references = { type: 'array', maxItems: 8, items: { ...text, maxLength: 256 } };
const ack = { type: 'array', maxItems: 12, items: text };
export const collaborationInput = {
  type: 'object', additionalProperties: false, required: ['op'],
  properties: {
    op: { type: 'string', enum: ['send', 'read'] },
    to: { ...text, description: 'main or a Worker ID in the current work item. Workers default to main.' },
    clientRequestId: { ...text, description: 'Stable request ID for send.' },
    text: { ...text, maxLength: 4096 }, references, ack,
  },
};
export const collaborationTool = {
  name: 'ra_fusion_collaborate',
  description: 'Send a message or read the inbox and work status. ack lists message IDs already received. References are data and carry no access grant.',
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
    .map(({ id, at, data }) => ({ id, at, ...data }));
}

export function acknowledgeCollaboration(run, workId, actor, ids) {
  if (!ids.length) return;
  const selected = new Set(ids);
  for (const row of collaborationMessages(run, workId, actor.id)) {
    if (row.deliveredTo || !selected.has(row.id)) continue;
    row.deliveredTo = actor.turnId;
    row.receivedAt = Date.now();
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
    const refs = input.references ?? [];
    if (!validText(to, 100) || to === actor.id || !validText(input.clientRequestId, 128)
        || !Array.isArray(refs) || refs.length > 8 || refs.some(ref => !validText(ref, 256))
        || (content !== '' && !validText(content, 4096)) || (!content && !refs.length))
      throw Error('fusion_collaboration_invalid_message');
    const id = 'message:' + createHash('sha256')
      .update(JSON.stringify([run.id, work.id, actor.id, input.clientRequestId])).digest('hex');
    entry = run.events.find(row => row.id === id);
    if (entry) {
      if (JSON.stringify([entry.data.to, entry.data.text, entry.data.references]) !== JSON.stringify([to, content, refs]))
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
          workId: work.id, from: actor.id, to, attemptId: actor.attemptId, text: content, references: refs,
        }, id);
      });
    }
  }
  if (acknowledgements.length && collaborationMessages(run, work.id, actor.id)
      .some(row => !row.deliveredTo && acknowledgements.includes(row.id)))
    commitFusion(run, next => acknowledgeCollaboration(next, work.id, actor, acknowledgements));
  await flushFusion(run);
  if (entry && !entry.deliveredTo) wake?.();
  return {
    ...(entry && { message: { id: entry.id, state: entry.deliveredTo ? 'received' : 'queued' } }),
    inbox: collaborationInbox(run, work.id, actor.id),
    work: { id: work.id, status: work.status, tasks: run.tasks.filter(row => row.workId === work.id).slice(-24)
      .map(({ id, workerId, status }) => ({ id, workerId, status })) },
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
    instructions: 'Fusion collaboration is scoped to the current work item. The inbox carries data and references. A queued message has no confirmed receipt.',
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
  for (const message of collaborationMessages(run).filter(row => !row.deliveredTo)) {
    const { data, id } = message;
    const effectId = 'collaboration-steer:' + id;
    if (run.effects.some(row => row.id === effectId || row.kind === 'collaboration-steer' && row.data.to === data.to
      && (row.status === 'executing' || row.startedAt > Date.now() - 2000))) continue;
    const main = data.to === 'main';
    const attempt = run.attempts.findLast(row => row.status === 'running' && row.native?.turnId && !row.endedAt
      && !row.nativeTerminal && !row.stopRequested && (main
        ? row.kind === 'main' && row.bindingId === run.main.bindingId && fusionAttemptWorkIds(run, row).includes(data.workId)
        : row.kind === 'task' && row.workId === data.workId
          && run.assignments.some(assignment => assignment.id === row.assignmentId && assignment.agentId === data.to)));
    if (!attempt || (main ? attempt.eventIds : attempt.collaborationMessageIds)?.includes(id)) continue;
    const live = main ? controller.context : agent.active?.get(attempt.id)?.context;
    if (!live?.native || live.native.threadId !== attempt.native.threadId || main && controller.pending?.size) continue;
    const provider = agent.providerFor(live);
    if (!provider.steerCollaboration) continue;
    const stillPending = () => !runner.closed && !run.stopRequested && run.events.some(event => event.id === id && !event.deliveredTo)
      && run.attempts.some(row => row.id === attempt.id && row.status === 'running' && !row.stopRequested);
    let receipt;
    void runNativeEffect(run, {
      id: effectId, kind: 'collaboration-steer', data: { messageId: id, to: data.to, attemptId: attempt.id, native: attempt.native },
      canSettle: () => !runner.closed,
    }, async () => {
      receipt = await provider.steerCollaboration(live, attempt.native, { id, at: message.at, ...data }, stillPending);
    }, next => {
      acknowledgeCollaboration(next, data.workId, { id: data.to, turnId: attempt.native.turnId }, [id]);
      next.effects.find(row => row.id === effectId).receipt = receipt;
    }).catch(error => {
      if (error.fusionStoreError) runner.blockMain(error);
    }).finally(() => runner.wake());
  }
}
