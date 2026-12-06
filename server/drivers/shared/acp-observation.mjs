export async function observeAcp(promise, timeout, fallback) {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, timeout, fallback); })]);
  } finally { clearTimeout(timer); }
}

export function acceptAcpTurn(turn) {
  if (turn.accepted) return false;
  turn.accepted = true;
  turn.acceptance.resolve(true);
  return true;
}

export function ownsAcpTurn(active, turn) {
  return active.get(turn.binding.threadId) === turn && !turn.terminal && !turn.client.closed;
}

export function acpProbeDetails(client, error) {
  const acpDiagnostic = error?.acpDiagnostic || client?.identity?.();
  return acpDiagnostic ? { acpDiagnostic } : {};
}
