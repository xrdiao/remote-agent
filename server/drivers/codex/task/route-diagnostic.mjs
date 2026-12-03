let armedProject = process.env.RA_CODEX_ROUTE_DIAGNOSTIC_PROJECT;
const candidateLimit = 24;
const stepLimit = 16;
const threadKey = id => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id ?? '') ? { thread_id: id } : {};

export function startCodexRouteDiagnostic(row) {
  if (!armedProject || row.project !== armedProject || row.app !== 'codex' || !row.automatic_route || row.when !== 'idle') return;
  armedProject = undefined;
  const trace = row.route_diagnostic = {
    version: 1, candidate_counts: {}, candidates: [], omitted_candidates: 0, steps: [],
  };
  return {
    candidate(reason, id, detail) {
      trace.candidate_counts[reason] = (trace.candidate_counts[reason] ?? 0) + 1;
      if (!id) return;
      if (trace.candidates.length === candidateLimit) { trace.omitted_candidates++; return; }
      trace.candidates.push({ at: Date.now(), ...threadKey(id), reason, ...detail });
    },
    step(stage, reason, id, detail) {
      if (trace.steps.length < stepLimit)
        trace.steps.push({ at: Date.now(), stage, reason, ...threadKey(id), ...detail });
    },
  };
}

// Existing errors can include native output. Record only the dispatch codes.
export function codexRouteError(error) {
  const code = error.routingReason || error.code || error.message;
  return ['tuple_mismatch', 'tuple_unconfirmed', 'target_busy', 'native_session_claimed', 'session_busy_or_waiting',
    'native_window_busy_waiting_or_draft', 'codex_backend_native_owner', 'codex_backend_unavailable',
    'native_cdp_unavailable', 'native_window_context_changed', 'native_thread_selection_failed',
    'session_not_found_or_ambiguous', 'session_not_allowed', 'task_project_mismatch', 'device_pairing_revoked',
    'durable_dispatch_not_authorized', 'native_task_approval_initialization_blocked',
    'native_submit_not_confirmed', 'native_submission_receipt_missing'].includes(code) ? code : 'unclassified';
}
