import { nativeSettingUnavailable } from '../../../agent/setting-feedback.mjs';

export async function preflightCodexCreate(task, { readConfig, readModels, readSpeed }) {
  if (!task.model && !task.effort && !task.fast) return;
  const config = await readConfig(task.project);
  const models = await readModels(config?.model_provider);
  const id = model => model.model || model.id;
  const requested = task.routing_settings?.model || task.model;
  const visible = models.filter(model => !model.hidden);
  const matches = requested ? visible.filter(model => id(model) === requested || model.displayName === requested) : [];
  if (requested && matches.length !== 1) throw nativeSettingUnavailable('model', visible.map(model => ({ value: id(model) })));
  const selected = matches[0] || models.find(model => id(model) === config?.model)
    || (!config?.model && models.find(model => model.isDefault));
  if (!selected) return;
  const effort = task.routing_settings?.effort || task.effort;
  if (effort && Array.isArray(selected.supportedReasoningEfforts)
      && !selected.supportedReasoningEfforts.some(item => item.reasoningEffort === effort))
    throw nativeSettingUnavailable('effort', selected.supportedReasoningEfforts.map(item => ({ value: item.reasoningEffort })));
  if (task.fast) {
    const options = await readSpeed(selected);
    const matching = options.filter(item => item.label === task.fast || (item.id ?? 'default') === task.fast
      || task.fast === 'on' && item.icon === 'fast' || task.fast === 'off' && item.id === null);
    if (matching.length !== 1) throw nativeSettingUnavailable('fast', options);
  }
}

export async function readCodexRoutingSettings(backend, id, diagnostic) {
  if (!backend.hasWriter(id)) await backend.client.connect();
  const writer = backend.hasWriter(id), generation = backend.client.generation;
  const live = backend.threads.get(id), revision = live?.revision;
  const thread = writer ? live
    : (await backend.client.request('thread/read', { threadId: id, includeTurns: false })).thread;
  if (thread?.id !== id || thread.disconnected) return null;
  const status = typeof thread.status === 'string' ? thread.status : thread.status?.type;
  const busy = status === 'active' || thread.turns?.some(turn => turn.status === 'inProgress') ? true
    : (writer || backend.canWrite?.(id)) && ['idle', 'notLoaded'].includes(status) ? false : undefined;
  const approval = [...backend.requests.values()].some(request => request.params?.threadId === id);
  const queued = busy === false && !approval ? !!(await backend.readNativeQueue(id)).length : null;
  const waiting = approval ? 'approval' : queued ? 'queue' : '';
  if (!backend.client.ready || backend.client.generation !== generation || backend.hasWriter(id) !== writer
      || backend.threads.get(id) !== live || live?.revision !== revision) return null;
  return { model: thread.settings?.model || thread.model,
    effort: thread.settings?.effort ?? thread.settings?.reasoningEffort ?? thread.reasoningEffort,
    busy, waiting, authoritativeStatus: true, queuePredecessor: queued === true, statusKnown: typeof busy === 'boolean',
    ...(diagnostic ? { routingEvidence: { writer,
      status: ['active', 'idle', 'notLoaded', 'systemError'].includes(status) ? status : 'unknown',
      approval, queue: queued === null ? 'unread' : queued ? 'occupied' : 'empty' } } : {}) };
}
