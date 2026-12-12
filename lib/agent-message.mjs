// Shared receipt semantics for work-item messages and Hub mailboxes.
export function agentMessageReceipt({ stored_at, delivered_at = null, read_at = null }) {
  return { stored_at, delivered_at, read_at,
    state: read_at !== null ? 'read' : delivered_at !== null ? 'delivered' : 'stored' };
}
