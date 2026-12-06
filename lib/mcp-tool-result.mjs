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
