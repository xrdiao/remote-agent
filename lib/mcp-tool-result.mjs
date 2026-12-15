// A tool result carries the JSON payload in one MCP TextContent block.
export function toolResult(value, isError = false, attachments = []) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }, ...attachments],
    isError };
}

export function toolPayload(packet) {
  const text = packet?.content?.find(item => item.type === 'text')?.text;
  if (typeof text !== 'string') return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

// Combine a receipt's task identity with its historical snapshot for local consumers.
export function receiptTask(receipt) {
  return receipt?.task_id && receipt?.result ? { ...receipt.result, task_id: receipt.task_id } : undefined;
}

// Older synthetic receipts used failed when the native turn succeeded but its
// report was missing. Only normalize that case. Keep actual worker replies intact.
export function workerReportView(report, completed) {
  if (!completed || report?.source !== 'fallback' || report.status !== 'failed') return report;
  return { ...report, status: 'awaiting_review',
    summary: 'Native execution completed. The worker report is missing. Verify the task output.' };
}

// Keep the signed Hub wire protocol and existing OAuth grants unchanged.
// Translate only protocol fields. File contents, prompts and native output are opaque.
export const publicNames = value => value.replace(/\bra_(read|control)\b/g, 'rd_$1');
export function publicResult(packet, describe) {
  if (!/\bra_(read|control)\b/.test(packet?.content?.[0]?.text)) return packet;
  const body = toolPayload(packet);
  if (!body) return packet;
  function expose(row) {
    if (!row || typeof row !== 'object') return;
    if (Array.isArray(row)) return row.forEach(expose);
    for (const call of [row.next_call, row.feedback_subscription, row.terminal_subscription, row.main_terminal_subscription])
      if (call?.arguments && typeof call.name === 'string') call.name = publicNames(call.name);
    for (const key of ['correct_tool', 'hint', ...(describe ? ['guidance','tool','description'] : [])])
      if (typeof row[key] === 'string') row[key] = publicNames(row[key]);
    if (row.supported_actions) for (const key of ['ra_read','ra_control']) {
      if (!Array.isArray(row.supported_actions[key])) continue;
      row.supported_actions[publicNames(key)] = row.supported_actions[key];
      delete row.supported_actions[key];
    }
    for (const key of ['result','current_task','tasks','nodes','works','attention','choices','pending','recovery','quick_start'])
      expose(row[key]);
  }
  expose(body);
  return { ...packet, content: [{ ...packet.content[0], text: JSON.stringify(body) }, ...packet.content.slice(1)] };
}

export const wireToolName = name => name === 'rd_read' ? 'ra_read' : name === 'rd_control' ? 'ra_control' : name;
export const publicTool = tool => ({ ...tool, name: publicNames(tool.name), description: publicNames(tool.description) });
