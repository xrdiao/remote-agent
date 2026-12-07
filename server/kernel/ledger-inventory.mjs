import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { readShadowLedger, readComputerId } from './shadow-ledger.mjs';
import { connectKernel } from './ipc.mjs';
import { diskRecord } from './ledger-owners.mjs';
import { shadowHistory, shadowReportPath } from './gray-status.mjs';

export async function ledgerInventory() {
  const computer = await readComputerId();
  if (!computer) throw Error('computer_identity_unavailable');
  const snapshot = await readShadowLedger(computer);
  const entries = [];
  for (const task of snapshot.tasks) {
    entries.push({ kind: 'task', id: task.task_id, device: task.owner_device_id, state: task.legacy.state,
      phase: task.legacy.phase, owner: task.owner, archive: task.archived, app: task.app,
      occupies: ['ACTIVE', 'DISPATCHING', 'WAITING_INTERACTION'].includes(task.state) });
  }
  for (const { value } of snapshot.operations) entries.push({ kind: 'operation', id: value.operation_id,
    state: value.legacy.state, owner: value.owner });
  for (const bindings of snapshot.bindings.values()) for (const item of bindings)
    entries.push({ kind: 'binding', id: item.binding_key, operation_id: item.operation_id, owner: item.owner });
  entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  const observed = [snapshot.tasks.map(row => [row.task_id, row.updated_at]).sort(),
    snapshot.operations.map(({ value }) => [value.operation_id, value.updated_at]).sort(),
    [...snapshot.bindings.values()].flatMap(group => group.map(row => [row.binding_key, row.fingerprint])).sort()];
  const revision = createHash('sha256').update(JSON.stringify([entries, observed, snapshot.issues])).digest('hex');
  return { entries, issues: snapshot.issues, revision };
}

export function compareInventories(relay, kernel, liveRows = []) {
  const identify = row => row.kind + ':' + row.id;
  const compare = new Map(kernel.entries.map(row => [identify(row), { kernel: row }]));
  for (const row of relay.entries) {
    const key = identify(row);
    const pair = compare.get(key) ?? {};
    pair.relay = row;
    compare.set(key, pair);
  }
  const differences = [];
  for (const [id, pair] of compare) {
    if (JSON.stringify(pair.relay) !== JSON.stringify(pair.kernel)) differences.push({ id, ...pair });
  }
  const live = new Map(liveRows.map(row => [row.taskId, row]));
  const holders = new Map(kernel.entries.filter(row => row.kind === 'task' && row.occupies).map(row => [row.id, row]));
  for (const [id, row] of holders) {
    if (!live.get(id)?.occupies) differences.push({ id, field: 'occupancy', kernel: row, relay: live.get(id) });
  }
  for (const [id, row] of live) {
    if (row.occupies && !holders.has(id)) differences.push({ id, field: 'occupancy', relay: row });
  }
  return { total: { relay: relay.entries.length, kernel: kernel.entries.length, expected_holders: holders.size,
    relay_holders: [...live.values()].filter(row => row.occupies).length }, differences, issues: { relay: relay.issues, kernel: kernel.issues } };
}

export async function stableShadowDiff(readRelay, readKernel, liveRows, attempts = 3) {
  const liveKey = rows => JSON.stringify(rows.filter(row => row.occupies).map(row => row.taskId).sort());
  for (let attempt = 0; attempt < attempts; attempt++) {
    const before = await readRelay();
    const liveBefore = liveKey(liveRows());
    const kernel = await readKernel();
    const after = await readRelay();
    const liveAfter = liveRows();
    if (before.revision === after.revision && liveBefore === liveKey(liveAfter))
      return compareInventories(after, kernel, liveAfter);
  }
  throw Error('shadow_snapshot_unstable');
}

let reported;
export async function writeContinuousShadowDiff(liveRows) {
  const client = await connectKernel();
  try {
    const report = await stableShadowDiff(ledgerInventory, () => client.request('ledger_inventory', {}), liveRows);
    report.boot_generation = client.hello.boot_generation;
    report.at = Date.now();
    const file = shadowReportPath;
    Object.assign(report, shadowHistory(diskRecord(file)?.row, report));
    const tmp = file + '.' + process.pid + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, file);
    } finally { fs.rmSync(tmp, { force: true }); }
    const differences = report.differences.length || Object.values(report.issues).some(group => Object.keys(group).length);
    const signature = differences ? createHash('sha256').update(JSON.stringify([report.differences, report.issues])).digest('hex') : undefined;
    if (signature && signature !== reported)
      console.warn(JSON.stringify({ event: 'kernel_shadow_difference', report: file, differences: report.differences.length }));
    reported = signature;
    return report;
  } finally { client.close(); }
}
