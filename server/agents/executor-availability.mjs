// Readiness, occupancy and successful inference are independent facts.
// An unknown observation must never become a positive slot count.
export function serviceReady(agent) {
  if (agent.ready !== undefined) return agent.ready === true;
  return (agent.runtime_availability?.state ?? agent.state) === 'ready';
}

export function dispatchAvailability({ready, can_create_task}, counts) {
  if (ready === false || can_create_task === false) return false;
  const remaining = 'remaining_slots' in counts ? counts.remaining_slots : counts.available;
  if (ready !== true || can_create_task !== true || counts.capacity_unconfirmed
      || (counts.caller_complete ?? counts.complete) === false || !Number.isInteger(remaining) || remaining < 0) return null;
  return remaining > 0;
}

// The Core returns observations newest first. A newer failure supersedes a
// success only for the affected model. Never promote a submitted model name.
export function recentInference(rows, now = Date.now()) {
  const models = new Set(), unconfirmed = new Set(), results = [];
  for (const row of rows) {
    const {state, model, requested_model, at, reason} = row;
    const success = state === 'succeeded';
    if (!success && state !== 'temporarily_unavailable') continue;
    // A request without native model proof must not suppress an exact observation.
    if (!Number.isSafeInteger(at) || at > now) continue;
    const identity = model || requested_model || '';
    if (models.has(identity)) continue;
    const anonymous = success && !model;
    if (anonymous && unconfirmed.has(identity)) continue;
    // An expired failure still masks older successes in the observation window.
    (anonymous ? unconfirmed : models).add(identity);
    if (now - at > (success ? 1800000 : 300000)) continue;
    results.push({state, at, ...(model && {model}),
      ...(requested_model && {requested_model}), ...(reason && {reason})});
  }
  return results;
}

// A summary may be short, but must preserve a match for verified_only.
export function inferenceSummary(samples, model) {
  if (model) {
    const match = samples.find(row => row.model === model ||
      (row.state === 'temporarily_unavailable' && row.requested_model === model));
    if (match) return [match];
    const requested = samples.find(row => row.state === 'succeeded' && !row.model && row.requested_model === model);
    return requested ? [requested] : [];
  }
  const recent = samples.slice(0, 12);
  if (samples.length > recent.length && !recent.some(row => row.state === 'succeeded')) {
    const success = samples.find(row => row.state === 'succeeded');
    if (success) recent[recent.length-1] = success;
  }
  return recent;
}

export function modelAvailability(catalog, samples = []) {
  const observed = new Map(samples.filter(row => row.model || row.state === 'temporarily_unavailable')
    .map(row => [row.model || row.requested_model, row]));
  // Keep bounded summaries useful even when the native provider advertises hundreds of models.
  const items = catalog.items.length <= 12 ? catalog.items : [...catalog.items]
    .sort((a,b) => {
      const left = observed.get(a.id), right = observed.get(b.id);
      return Number(right?.state === 'succeeded') - Number(left?.state === 'succeeded')
        || (right?.at ?? 0) - (left?.at ?? 0);
    }).slice(0,12);
  return { ...catalog, items: items.map(item => {
    const sample = observed.get(item.id);
    return { ...item, inference: sample ? {state:sample.state, at:sample.at, ...(sample.reason && {reason:sample.reason})}
      : {state:'unobserved'} };
  }) };
}
