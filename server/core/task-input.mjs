import { agentDefinitions, isTaskCreationAddress, taskTransport, taskTransports,
  validTaskAddress, waitsForIdleQueue } from '../agents/definitions.mjs';
import { appApprovalModes, CLAUDE_PROJECT_EDITS } from '../agent/new-task-approval.mjs';
import { assertTaskQueue, validateTaskInput } from './task-projection.mjs';

export function prepareTaskInput(args, options) {
  const definition = agentDefinitions[args.app]?.task;
  if (args.transport) {
    const selected = taskTransports(definition).find(route => route.transportId === args.transport);
    if (!selected) throw Error('binding_mismatch');
    if (args.window_id) {
      if (taskTransport(definition, args.window_id, args.thread_id)?.transportId !== args.transport) throw Error('binding_mismatch');
    } else if (args.thread_id && selected.windowId || !args.thread_id && !options?.continuation && selected.transportId !== definition.createTransport && selected.windowId) {
      args = { ...args, window_id: selected.windowId };
    } else if (args.thread_id && !selected.windowless
        || !args.thread_id && !options?.continuation && selected.transportId !== definition.createTransport) {
      throw Error('task_native_session_must_be_complete');
    }
  }
  const namedCreation = isTaskCreationAddress(args.app, args.window_id, args.thread_id);
  if (namedCreation && taskTransport(definition, args.window_id)?.transportId === definition.createTransport) {
    args = { ...args };
    delete args.window_id;
  }
  const forced = namedCreation || options?.sessionPolicy === 'new' || args.new_session === true;
  const explicit = !!args.thread_id;
  if (!namedCreation && !validTaskAddress(args.app, args.window_id, args.thread_id)) throw Error('task_native_session_must_be_complete');
  if (forced && explicit) throw Error('invalid_session_policy');
  if (forced && options?.continuation) throw Error('task_continuation_mismatch');
  if (forced && waitsForIdleQueue(args)) throw Error('invalid_when');
  if (options?.publicCall && args.approval_mode !== undefined) {
    if (!appApprovalModes(args.app).includes(args.approval_mode) || explicit || options.continuation)
      throw Error('native_approval_mode_unsupported');
    if (args.approval_mode === CLAUDE_PROJECT_EDITS && !forced) throw Error('invalid_session_policy');
  }
  if (args.exclusive_approval && (!definition?.exclusiveNewApproval || !forced || args.approval_mode !== 'ask'
      || args.when && args.when !== 'idle' || !options?.compact || options.source !== 'mcp' || !options.controllerClient))
    throw Error('invalid_exclusive_approval');
  if (!forced && !explicit && !options?.continuation) {
    if (args.when === 'now') throw Error('invalid_when');
    if (args.when === 'queue') assertTaskQueue(args.app);
  }
  validateTaskInput(args);
  return { args, forced, explicit };
}
