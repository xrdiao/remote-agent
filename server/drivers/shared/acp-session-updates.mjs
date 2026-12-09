export const acpMessageRole = Object.freeze({
  user_message_chunk: 'user', agent_message_chunk: 'assistant', agent_thought_chunk: 'thinking',
});

export const acpText = blocks => blocks.filter(block => block?.type === 'text').map(block => block.text || '').join('');
export const isAcpToolUpdate = update => ['tool_call', 'tool_call_update'].includes(update.sessionUpdate);
export const hasAcpToolProgress = update => update.sessionUpdate === 'tool_call_update'
  && ['in_progress', 'completed', 'failed'].includes(update.status);

export function appendAcpUpdate(rows, update, { messageId, validToolId, displayPrefix }) {
  const { sessionUpdate, content, toolCallId } = update;
  const role = acpMessageRole[sessionUpdate];
  if (role && content?.type) {
    const nativeId = messageId(update, role);
    const last = rows.at(-1);
    if (last?.role === role && last.nativeId === nativeId) last.blocks.push(content);
    else rows.push({ id: nativeId || displayPrefix + rows.length, nativeId, role, blocks: [content] });
  } else if (isAcpToolUpdate(update) && validToolId(toolCallId)) {
    let row = rows.findLast(item => item.tool?.toolCallId === toolCallId);
    if (!row) rows.push(row = { id: toolCallId, nativeId: toolCallId, role: 'tool', blocks: [], tool: {} });
    Object.assign(row.tool, update);
  }
}

export function rememberAcpTool(tools, update) {
  const previous = tools.get(update.toolCallId);
  tools.set(update.toolCallId, { ...previous, ...update,
    ...(update._meta && { _meta: { ...previous?._meta, ...update._meta } }) });
}

export const acpModelCategories = Object.freeze({ model: 'model', thought_level: 'effort' });
export const acpModeCategories = Object.freeze({ ...acpModelCategories, mode: 'permission' });

export const acpChoice = (value, label, current) => ({
  id: value, value, label: String(label || value), checked: current === value,
});

export function normalizeAcpSettings(options, {
  categories = acpModelCategories, validId, validCurrent = validId, includeDisabled = false, requireCurrentChoice = false,
}) {
  const settings = {};
  for (const option of Array.isArray(options) ? options : []) {
    const kind = Object.hasOwn(categories, option?.category) && categories[option.category];
    if (!kind || !validId(option.id) || !validCurrent(option.currentValue)) continue;
    const groups = Array.isArray(option.options) ? option.options : [];
    const items = groups.flatMap(row => Array.isArray(row?.options) ? row.options : [row])
      .filter(row => validId(row?.value) && (includeDisabled || !row.disabled))
      .map(row => acpChoice(row.value, row.name, option.currentValue));
    if (!requireCurrentChoice || items.some(item => item.checked))
      settings[kind] = { id: option.id, kind, value: option.currentValue, items };
  }
  return settings;
}
