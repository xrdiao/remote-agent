
import { channelRequestId, checked } from './runtime.mjs';

const fold = value => String(value ?? '').trim().toLowerCase();
const applications = new Map([
  ['codex', 'codex'], ['claude', 'claude'], ['claude code', 'claude'],
  ['grok', 'cursor'], ['cursor', 'cursor'], ['grok build', 'cursor'],
  ['devin', 'devin'], ['opencode', 'opencode'], ['antigravity', 'agy'], ['agy', 'agy'],
  ['deepseek harness', 'dsh'], ['dsh', 'dsh'],
]);
export const routeId = binding => channelRequestId('route', 'session',
  JSON.stringify([binding.target, binding.app, binding.project_path, binding.session_id]));

async function sessions(call, target, app, title) {
  const candidate = new Map();
  let cursor;
  do {
    const page = await checked(call, 'list_sessions', { ...(app && { app }), ...(cursor && { cursor }), limit: 40 }, target);
    for (const row of page.sessions ?? []) {
      if (row.session_id && (!title || [row.session_id, row.thread_id, row.title, row.name].some(x => fold(x) === fold(title))))
        candidate.set(row.session_id, row);
      if (candidate.size > 1) break;
    }
    cursor = page.next_cursor;
  } while (cursor && candidate.size < 2);
  if (candidate.size !== 1) throw Error(candidate.size ? '会话有多个匹配，请提供精确会话名称或 ID。' : '在已授权范围内找不到匹配的会话。');
  return candidate.values().next().value;
}

// Routing is a small explicit language over resources returned by the authorized Hub.
// Everything outside the routing prefix remains ordinary user text, including quoted commands.
export async function routeChannelText(call, text, current, defaults, messageId) {
  const command = /^(?:请)?(切回默认助手|切回默认|切换到|切换至|切到|打开会话|新建|用)(.*)$/s.exec(text.trim());
  if (!command) return { binding: current, prompt: text };
  const [, verb, expression] = command;
  if (verb === '新建' && !expression.split(/[，,：:\n]/, 1)[0].includes('会话'))
    return { binding: current, prompt: text };
  const delimiter = expression.search(/[，,：:\n]/);
  let destination = (delimiter < 0 ? expression : expression.slice(0, delimiter)).trim();
  const prompt = delimiter < 0 ? '' : expression.slice(delimiter + 1).trim();
  if (verb.startsWith('切回默认') && !destination) return { binding: defaults, prompt, switched: true };
  let session;
  if (verb === '打开会话') {
    session = destination;
    destination = '';
  } else {
    const reference = /(?:^|[\s的])(?:现有)?会话\s*(.+)$/s.exec(destination);
    if (reference) {
      session = reference[1].trim();
      destination = destination.slice(0, reference.index).trim();
    }
  }
  let fresh = verb === '新建' || /(?:^|[\s的])新建(?:会话)?$/.test(destination);
  destination = destination.replace(/(?:^|[\s的])新建(?:会话)?$/, '').replace(/\s*(?:里|上)?会话$/, '').trim();
  if (verb === '新建' && destination === '会话') destination = '';
  destination = destination.replace(/(?:上|里)的/g, '的');
  const parts = destination.split(/(?:\s+的\s*|的|\s+上\s*)/).map(fold).filter(Boolean);
  if (parts.length === 1 && !applications.has(parts[0])) {
    const suffix = [...applications.keys()].sort((a, b) => b.length - a.length)
      .find(key => parts[0].endsWith(' ' + key));
    if (suffix) parts.splice(0, 1, parts[0].slice(0, -suffix.length).trim(), suffix);
  }
  let node = { computer_id: current.target }, app, nodeChanged = false;
  const last = parts.at(-1);
  if (applications.has(last)) app = applications.get(parts.pop());
  else if (verb === '用') return { binding: current, prompt: text };
  else if (parts.length > 1) throw Error('请指定可识别的软件，例如 Claude、Codex 或 OpenCode。');
  if (parts.length) {
    const pages = await checked(call, 'list_nodes', {});
    const matches = pages.nodes?.filter(row => row.effective_access === 'control' &&
      [row.alias, row.computer_id].some(key => fold(key) === parts[0])) ?? [];
    if (matches.length !== 1) throw Error('找不到唯一可控制的电脑，请使用已授权的电脑别名。');
    node = matches[0];
    nodeChanged = node.computer_id !== current.target;
  }
  if (!fresh && !session && !parts.length && !app) throw Error('请指定要切换的电脑、软件或会话。');
  const software = app ?? (nodeChanged ? defaults.app : current.app);
  const project = defaults.projects?.[node.computer_id] ?? defaults.projects?.[node.alias]
    ?? (nodeChanged ? undefined : current.project_path)
    ?? (node.computer_id === defaults.target ? defaults.project_path : undefined);
  if (session || (!fresh && nodeChanged && !project)) {
    const chosen = await sessions(call, node.computer_id, app, session);
    return { binding: { target: node.computer_id, app: chosen.app ?? software,
      project_path: chosen.workspace, session_id: chosen.session_id }, prompt, switched: true };
  }
  if (!project || !software) throw Error('请为该电脑配置默认工作区，或指定一个已授权的现有会话。');
  if (node.capability_state === 'observed' && !node.applications?.some(row => row.app === software && row.can_create_task !== false))
    throw Error('所选软件当前无法创建任务。');
  return { binding: { target: node.computer_id, app: software, project_path: project,
    ...(fresh && { generation: messageId }) }, prompt, switched: true };
}
