import { choiceQuestionFields } from '../../../lib/shared-rules.mjs';
import { claudeCode } from './state.mjs';
import { claudeSettings, modeLabel, NATIVE_MODE } from './settings.mjs';
import { chatItems, contextUsage, isPrompt, taskItem, taskProgress, toolDiff, transcriptRow, transcriptRows } from './transcript.mjs';

function questionCard(pending) {
  return { i: 'question:' + pending.id, k: 'opencodeQuestion', kind: 'question', requestID: pending.id, keep: true, submitOnly: true,
    fields: choiceQuestionFields(pending.questions),
    buttons: [{ role: 'submit', action: 'reply' }, { role: 'decline', action: 'reject' }],
    questions: pending.questions.map(row => ({ question: row.question, header: row.header,
      multiple: row.allowMultiple, custom: row.allowCustom,
      options: row.options.map((label, index) => ({ label, description: row.optionDescriptions[index] })) })) };
}

function approvalCard(turn, pending) {
  const input = turn.requests.get(pending.id)?.input || {};
  const diff = toolDiff(pending.permission, input).map(([sign, line]) => sign + line).join('\n').slice(0, 20000);
  const command = pending.command || pending.blockedPath || pending.requestedPath;
  return { i: 'permission:' + pending.id, k: 'tool', src: 'claude', kind: 'command',
    t: '请求批准：' + (pending.title || pending.permission), cmd: command || JSON.stringify(input).slice(0, 2000),
    output: [pending.description, diff].filter(Boolean).join('\n'),
    actions: ['once', 'reject'], b: ['允许一次', '拒绝'], keep: true };
}

export function claudeWaitingText(pending) {
  if (!pending) return '';
  if (pending.kind === 'question') return pending.questions.map(row => row.question).join('\n');
  const detail = pending.command || pending.blockedPath || pending.requestedPath;
  const title = pending.title || pending.permission;
  return [title, detail !== title ? detail : ''].filter(Boolean).join('\n');
}

export function modelLabel(directory, value) {
  if (!value) return '默认模型';
  const { models } = claudeCode.cachedMetadata(directory);
  const row = models.find(item => item.value === value)
    || models.find(item => item.resolvedModel === value && item.value !== 'default');
  return row?.displayName || value;
}

export const settingsKey = ref => ref.threadId || ref.projectPath;

function permissionLabel(selected, turn) {
  if (turn && !turn.finished) return modeLabel(turn.mode) || turn.mode || modeLabel(NATIVE_MODE);
  return modeLabel(selected.mode || 'default');
}

// History rows first, then the running turn's frames that history does not hold yet.
export function conversationRows(rows, turn, live = turn?.live || []) {
  if (!turn || turn.finished && !live.length) return rows;
  const known = new Set(rows.flatMap(row => row.ids));
  const extra = [];
  if (turn.accepted && !known.has(turn.messageId))
    extra.push(transcriptRow({ type: 'user', uuid: turn.messageId, message: { content: turn.content || turn.prompt } }, turn.startedAt));
  extra.push(...live.filter(row => !known.has(row.id)));
  const merged = [...rows];
  for (const row of transcriptRows(extra.map(item => ({ ...item, type: item.role })))) {
    // A message can be partly persisted while its later blocks still stream.
    const at = row.msgId && row.role === 'assistant' ? merged.findLastIndex(item => item.role === 'assistant' && item.msgId === row.msgId) : -1;
    if (at < 0 || at < merged.findLastIndex(isPrompt)) merged.push(row);
    else merged[at] = { ...merged[at], ids: [...merged[at].ids, ...row.ids], content: [...merged[at].content, ...row.content],
      usage: row.usage || merged[at].usage, stop: row.stop || merged[at].stop };
  }
  return merged;
}

function performance(ref, turn, context) {
  if (!turn) return null;
  const busy = !turn.finished, usage = turn.result?.usage, durationMs = turn.result?.durationMs;
  if (!busy && !usage) return null;
  const elapsed = turn.firstOutputAt ? Date.now() - turn.firstOutputAt : 0;
  return { source: 'claude', runId: turn.messageId, busy, model: modelLabel(ref.projectPath, turn.model),
    startedAt: turn.startedAt, completedAt: busy ? null : turn.completedAt, unit: busy ? 'characters' : 'tokens',
    rate: busy ? elapsed > 0 ? turn.chars / (elapsed / 1000) : null
      : durationMs > 0 ? (usage.output_tokens || 0) / (durationMs / 1000) : null,
    durationMs: (busy ? Date.now() : turn.completedAt) - turn.startedAt,
    tokens: usage ? { input: usage.input_tokens || 0, output: usage.output_tokens || 0, reasoning: 0,
      cacheRead: usage.cache_read_input_tokens || 0, cacheWrite: usage.cache_creation_input_tokens || 0 } : null,
    cacheRate: context.cacheRate };
}

const finishedStatus = { completed: 'completed', cancelled: 'stopped', failed: 'error' };
const fastReceipt = { on: 'Claude 确认本轮 Fast 已开启', off: 'Claude 回执显示本轮 Fast 未开启', cooldown: 'Claude 回执显示 Fast 冷却中' };
// A result recorded by this relay wins while its prompt is still the latest one.
export function runOf(ref, native) {
  const active = claudeCode.viewing(ref);
  if (active) return { id: active.messageId, status: 'running', startedAt: active.startedAt, completedAt: 0 };
  const turn = claudeCode.latest(ref);
  if (turn?.released && (!native || native.id === turn.messageId)) {
    const status = finishedStatus[turn.snapshot().state];
    if (status) return { id: turn.messageId, status, startedAt: native?.startedAt || turn.startedAt, completedAt: turn.completedAt };
  }
  return native;
}

export function claudeChat(ref, rows, { start = 0, tools, turn = null } = {}) {
  const id = ref.threadId, active = claudeCode.viewing(ref), interactive = id ? claudeCode.interactive(ref) : null;
  const snapshot = turn?.snapshot(), pending = interactive?.snapshot().pending;
  const selected = claudeSettings.get(settingsKey(ref));
  const { items, todos } = chatItems(rows.slice(start), { all: rows, tools, busy: !!active, partial: active?.partialMessage });
  const latest = !turn || !rows.some(isPrompt) || rows.findLast(isPrompt).id === turn.messageId;
  if (turn?.finished && latest) {
    const replied = rows.slice(rows.findLastIndex(isPrompt) + 1).some(row => row.role === 'assistant' && row.model !== '<synthetic>');
    if (snapshot.output && !replied)
      items.push({ i: (snapshot.resultId || turn.messageId) + ':output', k: 'assistant', bodyFormat: 'markdown', t: snapshot.output });
    if (snapshot.state === 'cancelled' && items.findLast(item => item.k === 'notice')?.t !== '已停止')
      items.push({ i: turn.messageId + ':cancelled', k: 'notice', t: '已停止' });
    if (snapshot.state === 'unknown' || snapshot.state === 'failed')
      items.push({ i: turn.messageId + ':status', k: 'notice', t: snapshot.state === 'unknown' ? '原生结果待确认' : 'Claude Code 本轮失败' });
    if (turn.released && turn.fast === true && !snapshot.localOutput)
      items.push({ i: turn.messageId + ':fast', k: 'notice', t: fastReceipt[snapshot.fastMode] || '本轮 Fast 原生状态待确认' });
  }
  if (todos) items.push(taskItem(id, todos));
  if (pending) items.push(pending.kind === 'question' ? questionCard(pending) : approvalCard(interactive, pending));
  // The phone merges history pages by order; trailing items stay last.
  const order = Math.max(0, ...rows.slice(-1).map(row => row.time), active?.startedAt || 0);
  const goalOutput = turn?.snapshot().localOutput;
  if (goalOutput) items.push({ i: turn.messageId + ':goal', k: 'notice', t: goalOutput });
  for (const item of items) item.order ??= order;
  const last = rows.findLast(row => row.role === 'assistant' && row.model && row.model !== '<synthetic>')?.model || '';
  const label = value => modelLabel(ref.projectPath, value);
  const context = contextUsage(rows, { model: selected.model || active?.model || last, label,
    limits: claudeCode.contextLimits, result: turn?.result });
  const perf = performance(ref, active || turn, context);
  return { thread: id, items, busy: !!id && claudeCode.busy(id), tasks: taskProgress(todos),
    model: label(selected.model || active?.model || last), effort: selected.effort || '默认', permission: permissionLabel(selected, active), context,
    ...(turn?.nativeGoal !== undefined && { nativeGoal: turn.nativeGoal }),
    performance: perf, generation: perf ? { start: perf.startedAt, end: perf.completedAt } : null,
    waiting: pending?.kind === 'question' ? 'question' : pending ? 'approval' : '',
    waitingText: claudeWaitingText(pending),
    global: [], queued: [], subagents: [], questions: pending?.kind === 'question' ? { src: 'claude', ids: [pending.id] } : null, changed: 0 };
}
