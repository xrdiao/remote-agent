import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { connectKernel } from './ipc.mjs';
import { currentGate, diskRecord, ledgerDirectory, ownerOf } from './ledger-owners.mjs';
import { readComputerId, readShadowLedger } from './shadow-ledger.mjs';

const exec = promisify(execFile);
const windowMs = 24 * 60 * 60 * 1000;
export const shadowReportPath = path.join(ledgerDirectory, 'kernel-shadow-diff.json');
const drivers = ['codex', 'cursor', 'devin', 'claude', 'opencode', 'agy'];

export function shadowHistory(previous, sample, now = sample.at) {
  const cutoff = now - windowMs;
  const valid = entry => Number.isSafeInteger(entry?.at) && entry.at >= cutoff && entry.at <= now;
  const first = Number.isSafeInteger(previous?.coverage_since) ? previous.coverage_since : previous?.at;
  const historical = Array.isArray(previous?.nonzero_samples)
    ? previous.nonzero_samples.filter(entry => valid(entry) && Number.isSafeInteger(entry.differences) && entry.differences > 0)
    : valid(previous) && previous.differences?.length ? [{ at: previous.at, differences: previous.differences.length }] : [];
  const current = sample.differences?.length && valid(sample) ? [{ at: sample.at, differences: sample.differences.length }] : [];
  return { coverage_since: Number.isSafeInteger(first) ? Math.min(first, now) : now,
    nonzero_samples: [...historical.filter(entry => entry.at !== sample.at), ...current] };
}

export function summarizeOwnership(snapshot) {
  const objects = { relay: { task: 0, operation: 0, request_key: 0 },
    kernel: { task: 0, operation: 0, request_key: 0 }, unlinked_request_keys: 0 };
  const per_driver = Object.fromEntries(drivers.map(name => [name, 0]));
  const known = new Set();
  const native = new Set();
  let duplicate_dispatches = 0, native_id_samples = 0;
  for (const row of snapshot.tasks) {
    objects[ownerOf(row)].task++;
    if (ownerOf(row) !== 'kernel') continue;
    per_driver[row.app] = (per_driver[row.app] || 0) + 1;
    const ref = row.native_ref;
    if (!ref?.thread_id || !ref.native_message_id || !ref.transport) continue;
    native_id_samples++;
    const id = JSON.stringify([ref.computer_id, ref.app, ref.transport, ref.thread_id, ref.native_message_id]);
    if (native.has(id)) duplicate_dispatches++;
    else native.add(id);
  }
  for (const { value: operation } of snapshot.operations) {
    objects[ownerOf(operation)].operation++;
    known.add(operation.operation_id);
  }
  for (const [id, rows] of snapshot.bindings) {
    if (!known.has(id)) objects.unlinked_request_keys += rows.length;
    for (const row of rows) objects[ownerOf(row)].request_key++;
  }
  return { objects, kernel_tasks_by_driver: per_driver, duplicate_dispatches, native_id_samples };
}

async function serviceObservation(unit) {
  try {
    const { stdout } = await exec('systemctl', ['--user', 'show', '-p', 'MainPID', '-p', 'ActiveState', '-p',
      'LoadState', '-p', 'NRestarts', '--', unit], { timeout: 2000 });
    const entries = Object.fromEntries(stdout.trim().split('\n').map(line => line.split('=', 2)));
    const loaded = entries.LoadState === 'loaded';
    return { unit, active_state: entries.ActiveState ?? null,
      pid: loaded ? Number(entries.MainPID) || null : null,
      restarts: loaded && /^[0-9]+$/.test(entries.NRestarts) ? Number(entries.NRestarts) : null };
  } catch { return { unit, active_state: null, pid: null, restarts: null }; }
}

export async function grayStatus({ kernelUnit = 'ra-kernel.service', socketPath, now = Date.now() } = {}) {
  const computer = await readComputerId();
  const ledger = await readShadowLedger(computer || 'local-without-identity');
  const gate = currentGate();
  const latest = diskRecord(shadowReportPath)?.row;
  const history = latest && shadowHistory(latest, { at: now, differences: [] }, now);
  const service = await serviceObservation(kernelUnit);
  let generation;
  try {
    const client = await connectKernel({ socketPath, timeoutMs: 350 });
    generation = client.hello.boot_generation;
    client.close();
  } catch { /* the ledger remains readable while the kernel is unavailable */ }
  const counts = summarizeOwnership(ledger);
  return { observed_at: new Date(now).toISOString(), mode: gate.mode,
    cutover_at: Number.isSafeInteger(gate.cutover_at) ? new Date(gate.cutover_at).toISOString() : null,
    cutover_boot_generation: gate.boot_generation ?? null,
    kernel: { ...service, kernel_available: Boolean(generation), boot_generation: generation ?? null,
      restarts_basis: 'systemd NRestarts for the current unit activation' },
    ...counts,
    duplicate_dispatches_basis: 'multiple current kernel Task IDs referencing the same transport, thread and native message',
    shadow_last_24h: { difference_samples: history?.nonzero_samples.length ?? null,
      coverage_since: history ? new Date(Math.max(history.coverage_since, now - windowMs)).toISOString() : null,
      last_sample_at: Number.isSafeInteger(latest?.at) ? new Date(latest.at).toISOString() : null },
    ledger_issues: ledger.issues };
}
