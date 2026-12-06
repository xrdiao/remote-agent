// Keep unresolved records even when all other entries have been evicted.
export function pruneAcpRecords(records, limit, canRemove, maxRemovals = Infinity) {
  for (const [id, record] of records) {
    if (records.size <= limit || maxRemovals === 0) break;
    if (!canRemove(record)) continue;
    records.delete(id);
    maxRemovals--;
  }
}

export function pruneAcpTurnHistory(turns, isFinished) {
  pruneAcpRecords(turns, 256, isFinished, 1);
}

export function createAcpRoutingSettings() {
  const records = new Map();
  return {
    read(id, project, client) {
      const row = records.get(id);
      return row && row.project === project && row.client === client && !client.closed ? row.config : undefined;
    },
    remember(id, project, client, config) {
      records.delete(id);
      records.set(id, { project, client, config });
      if (records.size > 128) records.delete(records.keys().next().value);
    },
  };
}

const stopStates = {
  end_turn: 'completed',
  cancelled: 'cancelled',
  refusal: 'failed',
  max_tokens: 'failed',
  max_turn_requests: 'failed',
};

export function acpPromptTerminalState(stopReason) {
  return typeof stopReason === 'string' && Object.hasOwn(stopStates, stopReason) ? stopStates[stopReason] : undefined;
}
