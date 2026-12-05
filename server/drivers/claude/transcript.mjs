import { contentText } from './protocol.mjs';
import { chatImageReaders } from '../../page/chat-image-sources.mjs';

// Pure projections of native Claude Code rows. A row is one native message as
// returned by the SDK's history reader or carried by a live query frame.
const { markdownImageSources, imageSource } = chatImageReaders();
const TOOL_KIND = { Read: 'read', Grep: 'search', Glob: 'explore', LS: 'explore', Bash: 'command', BashOutput: 'command',
  Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit', WebSearch: 'search' };
const FILE_CHANGES = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const FINAL_STOP = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);
export const completedClaudeMessage = stop => FINAL_STOP.has(stop);
const LOCAL_OUTPUT = /^\s*<(local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|bash-stdout|bash-stderr|task-notification)>/;

const blocksOf = content => Array.isArray(content) ? content.map(block => typeof block === 'string' ? { type: 'text', text: block } : block).filter(Boolean)
  : typeof content === 'string' && content ? [{ type: 'text', text: content }] : [];
const toTime = value => typeof value === 'number' ? value : Date.parse(value) || 0;

export function transcriptRow(message, time = message.timestamp) {
  const native = message.message || {};
  return { id: message.uuid, role: message.type === 'assistant' ? 'assistant' : 'user', time: toTime(time),
    content: blocksOf(native.content), msgId: native.id || '', model: native.model || '', usage: native.usage || null,
    stop: native.stop_reason || '', hidden: message.is_meta === true || message.isSynthetic === true,
    compact: message.isCompactSummary === true };
}

// The CLI writes one assistant record per content block. Parallel tool results
// may sit between the records of one API message.
export function transcriptRows(messages) {
  const rows = [], byMessage = new Map();
  for (const message of messages) {
    if (message.type !== 'user' && message.type !== 'assistant') continue;
    const row = message.content ? message : transcriptRow(message);
    const previous = row.role === 'assistant' && row.msgId && byMessage.get(row.msgId);
    if (previous) {
      previous.content = [...previous.content, ...row.content];
      previous.usage = row.usage || previous.usage;
      previous.stop = row.stop || previous.stop;
      previous.ids.push(row.id);
      continue;
    }
    row.ids = [row.id];
    if (row.role === 'assistant' && row.msgId) byMessage.set(row.msgId, row);
    else if (isPrompt(row)) byMessage.clear();
    rows.push(row);
  }
  return rows;
}

// Claude Code records slash commands and local output as tagged user text.
export function userText(text) {
  const command = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (command) {
    const args = /<command-args>([^<]*)<\/command-args>/.exec(text)?.[1] || '';
    return { text: [command[1].trim(), args.trim()].filter(Boolean).join(' ') };
  }
  if (LOCAL_OUTPUT.test(text)) return null;
  if (/^\[Request interrupted by user/.test(text.trim())) return { notice: '已停止' };
  return { text };
}

// Only inline data and web addresses are shown; a transcript cannot name a local file here.
function imageUrl(block) {
  const source = block?.source;
  if (source?.type === 'base64') return imageSource(`data:${source.media_type};base64,${source.data}`);
  return source?.type === 'url' && /^https?:\/\//i.test(source.url || '') ? source.url : '';
}

// A row that starts a turn: text, image or document written by the user.
export function isPrompt(row) {
  if (row.role !== 'user' || row.hidden || row.compact || row.content.some(block => block.type === 'tool_result')) return false;
  return row.content.some(block => block.type === 'image' || block.type === 'document'
    || block.type === 'text' && userText(block.text || '')?.text?.trim());
}

export function toolDiff(name, input = {}) {
  const lines = (sign, text) => text == null || text === '' ? [] : String(text).split('\n').map(line => [sign, line]);
  if (name === 'Write') return lines('+', input.content);
  if (name === 'NotebookEdit') return lines('+', input.new_source);
  const edits = name === 'Edit' ? [input] : name === 'MultiEdit' && Array.isArray(input.edits) ? input.edits : [];
  return edits.flatMap(edit => [...lines('-', edit?.old_string), ...lines('+', edit?.new_string)]);
}

export const toolKind = name => TOOL_KIND[name] || 'other';
const short = value => typeof value === 'string' ? value.slice(0, 120) : '';

function toolItem(block, result, details, live) {
  const input = block.input || {}, kind = toolKind(block.name);
  const f = [input.file_path, input.notebook_path, input.path].find(value => typeof value === 'string' && value) || '';
  const diff = kind === 'edit' ? toolDiff(block.name, input) : [];
  const mcp = /^mcp__(.+?)__(.+)$/.exec(block.name);
  const status = result ? result.error ? 'error' : 'completed' : live ? 'running' : 'error';
  const label = short(input.description) || short(input.pattern) || f
    || short(input.command) || short(input.url) || short(input.query) || short(input.prompt);
  return { i: block.id, k: 'tool', src: 'claude', kind,
    t: (status === 'error' && result ? '错误：' : '') + block.name + (label ? ' ' + label : ''),
    f, chips: f ? [f] : [], lazy: true, details,
    ...(mcp && { tool: `${mcp[1]}.${mcp[2]}`, execution: true }),
    ...(details ? { cmd: typeof input.command === 'string' ? input.command
      : kind === 'edit' ? '' : JSON.stringify(input, null, 2).slice(0, 4000),
    output: result ? result.text : live ? '' : '未完成', diff } : {}),
    ...(kind === 'edit' && { add: diff.filter(([sign]) => sign === '+').length, del: diff.filter(([sign]) => sign === '-').length }),
    status, done: kind !== 'edit' && status !== 'running', keep: status === 'error' };
}

// `all` supplies tool results that may sit outside the rendered window.
export function chatItems(rows, { all = rows, tools = new Set(), busy = false, partial = null } = {}) {
  const items = [], results = new Map();
  let todos = null;
  for (const row of all) for (const block of row.content) {
    if (row.role === 'user' && block.type === 'tool_result')
      results.set(block.tool_use_id, { text: contentText(block.content), error: block.is_error === true });
    else if (row.role === 'assistant' && block.type === 'tool_use' && block.name === 'TodoWrite') todos = block.input?.todos || todos;
  }
  for (const row of rows) {
    const order = row.time;
    if (row.compact) {
      items.push({ i: row.id + ':compact', k: 'notice', t: '上下文已压缩', order });
      continue;
    }
    if (row.hidden) continue;
    if (row.role === 'user') {
      const texts = [], images = [];
      for (const block of row.content) {
        if (block.type === 'text') {
          const parsed = userText(block.text || '');
          if (parsed?.notice) items.push({ i: row.id + ':notice', k: 'notice', t: parsed.notice, order });
          else if (parsed?.text?.trim()) texts.push(parsed.text);
        } else if (block.type === 'image') {
          const url = imageUrl(block);
          if (url) images.push(url);
          else texts.push('[图片]');
        } else if (block.type === 'document') texts.push('[附件：' + (block.title || block.source?.media_type || '文件') + ']');
      }
      if (texts.length || images.length)
        items.push({ i: row.id, k: 'human', t: texts.join('\n'), ...(images.length ? { images } : {}), sentAt: row.time, order });
      continue;
    }
    for (const [index, block] of row.content.entries()) {
      const key = (row.msgId || row.id) + ':' + index;
      if (block.type === 'text' && block.text?.trim()) {
        const images = markdownImageSources(block.text);
        // An empty provenance list limits referenced images to the session project.
        items.push({ i: key, k: 'assistant', bodyFormat: 'markdown', t: block.text,
          ...(images.length ? { images, imageSources: [] } : {}),
          ...(completedClaudeMessage(row.stop) && { forkMessageId: row.ids?.at(-1) || row.id }), order });
      } else if (block.type === 'thinking' && block.thinking?.trim()) {
        items.push({ i: key, k: 'thinking', t: '思考\n' + block.thinking, order });
      } else if (block.type === 'tool_use' && block.name !== 'TodoWrite') {
        items.push({ ...toolItem(block, results.get(block.id), tools.has(block.id), busy), order });
      }
    }
  }
  const order = rows.at(-1)?.time || 0;
  for (const [index, block] of (partial?.blocks || []).entries()) {
    const i = (partial.id || 'live') + ':' + index;
    if (!block?.text?.trim() || items.some(item => item.i === i)) continue;
    items.push(block.type === 'thinking' ? { i, k: 'thinking', t: '思考\n' + block.text, live: true, order }
      : { i, k: 'assistant', bodyFormat: 'markdown', t: block.text, live: true, order });
  }
  return { items, todos: Array.isArray(todos) && todos.length ? todos : null };
}

export function taskProgress(todos) {
  if (!todos) return null;
  const current = todos.find(todo => todo.status === 'in_progress');
  return { done: todos.filter(todo => todo.status === 'completed').length, total: todos.length,
    current: current?.activeForm || current?.content || '' };
}

export function taskItem(id, todos) {
  return { i: id + ':tasks', k: 'tasks', total: todos.length, done: todos.filter(todo => todo.status === 'completed').length,
    items: todos.map(todo => ({ t: todo.content, status: todo.status === 'completed' ? 'done' : todo.status })) };
}

// The SDK reports the exact window with a result; this covers history read before one exists.
const contextLimit = model => /opus-(4-[6-9]|5)|sonnet-(4-6|5)|haiku-5|fable|mythos/.test(model) || /\[1m\]/.test(model) ? 1_000_000 : 200_000;

export function contextUsage(rows, { model = '', label = value => value, limits = new Map(), result } = {}) {
  const call = rows.findLast(row => row.role === 'assistant' && row.usage && row.model !== '<synthetic>');
  const usage = call?.usage, native = call?.model || model;
  const cacheRead = usage?.cache_read_input_tokens || 0, cacheWrite = usage?.cache_creation_input_tokens || 0;
  const input = usage?.input_tokens || 0, output = usage?.output_tokens || 0, cacheIn = input + cacheRead + cacheWrite;
  const limit = limits.get(native) || contextLimit(native);
  const used = usage ? cacheIn + output : null, durationMs = result?.durationMs ?? null;
  return { source: 'claude', basis: 'used', used, limit, model: label(native),
    tokens: usage ? { input, output, reasoning: 0, cache: { read: cacheRead, write: cacheWrite } } : null,
    durationMs, nativeCostUsd: Number.isFinite(result?.nativeCostUsd) ? result.nativeCostUsd : null,
    nativeRateLimit: result?.rateLimit || null, speedTokS: usage && durationMs > 0 ? output / (durationMs / 1000) : null,
    cacheRate: usage && cacheIn > 0 ? Math.round(cacheRead / cacheIn * 1000) / 10 : null,
    pct: used == null ? null : Math.round(used / limit * 1000) / 10, updated: call?.time || null };
}

export function claudeAccountUsage(rateLimit) {
  const labels = { five_hour: '5 小时额度', seven_day: '每周额度', seven_day_opus: 'Opus 每周额度',
    seven_day_sonnet: 'Sonnet 每周额度', seven_day_overage_included: '每周额度（含额外用量）', overage: '额外用量' };
  const label = labels[rateLimit?.rateLimitType], usage = rateLimit?.utilization;
  if (!label || !Number.isFinite(usage) || usage < 0)
    return { quota: [], limits: [], missing: true, detail: 'Claude SDK 尚未返回可显示的账号额度比例' };
  const reset = rateLimit.resetsAt > 0 ? new Date(rateLimit.resetsAt * 1000).toLocaleString('zh-CN') : '';
  return { quota: [], limits: [{ label, kind: 'limit', basis: 'used', pct: usage * 100, reset }],
    updated: rateLimit.observedAt };
}

// A transcript proves a finished turn only by its final assistant stop or interrupt marker.
export function lastRun(rows) {
  const at = rows.findLastIndex(isPrompt);
  if (at < 0) return null;
  let status = 'unknown', completedAt = 0;
  for (const row of rows.slice(at + 1)) {
    if (row.hidden || row.compact) continue;
    if (row.role === 'user') {
      const interrupted = row.content.some(block => block.type === 'text' && userText(block.text || '')?.notice);
      status = interrupted ? 'stopped' : 'unknown';
    } else if (row.model === '<synthetic>') status = status === 'stopped' ? status : 'unknown';
    else status = FINAL_STOP.has(row.stop) ? 'completed' : 'unknown';
    completedAt = status === 'unknown' ? 0 : row.time;
  }
  return { id: rows[at].id, status, startedAt: rows[at].time, completedAt };
}

export function fileChanges(rows) {
  const files = new Map();
  for (const row of rows) for (const block of row.content) {
    if (block.type !== 'tool_use' || !FILE_CHANGES.has(block.name)) continue;
    const file = block.input?.file_path || block.input?.notebook_path;
    if (typeof file !== 'string' || !file) continue;
    const diff = toolDiff(block.name, block.input), entry = files.get(file) || { file, add: 0, del: 0 };
    entry.add += diff.filter(([sign]) => sign === '+').length;
    entry.del += diff.filter(([sign]) => sign === '-').length;
    files.set(file, entry);
  }
  return [...files.values()];
}
