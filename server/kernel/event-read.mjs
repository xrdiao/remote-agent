import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { readComputerId, readShadowLedger } from './shadow-ledger.mjs';

const maxEvents = 4096;
const maxSnapshots = 8;
const snapshotLifetime = 60000;
const defaultPage = 100;

function inWorkspace(project, workspace) {
  if (!workspace) return true;
  if (!project) return false;
  try {
    const relative = path.relative(workspace, realpathSync(project));
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  } catch { return false; }
}

export function createShadowReader(bootGeneration) {
  const snapshots = new Map();
  let computerId, refreshing, sequence = 0, seen = new Set(), history = [];
  const cursorAt = value => bootGeneration + ':' + value;

  async function scan() {
    const ledger = await readShadowLedger(computerId);
    const nextSeen = new Set();
    const ordered = ledger.events.sort((a, b) => a.at - b.at || a.event_id.localeCompare(b.event_id));
    for (const event of ordered) {
      if (nextSeen.has(event.event_id)) continue;
      nextSeen.add(event.event_id);
      if (seen.has(event.event_id)) continue;
      history.push({ ...event, cursor: cursorAt(++sequence) });
    }
    history = history.slice(-maxEvents);
    for (const event of history) nextSeen.add(event.event_id);
    seen = nextSeen;
    return { ...ledger, history, sequence };
  }

  async function view({ authority, app, project_path, task_id, cursor, limit = defaultPage, snapshot_token }) {
    computerId ??= await readComputerId();
    if (!computerId || authority.computer_id !== computerId || authority.action !== 'event_read') throw Error('scope_denied');
    let workspace;
    if (authority.workspace_scope) {
      try {
        if (!path.isAbsolute(authority.workspace_scope)) throw Error('invalid_workspace');
        workspace = realpathSync(authority.workspace_scope);
      } catch { throw Error('scope_denied'); }
    }
    const identity = JSON.stringify([authority.principal_id, authority.device_id, authority.computer_id,
      authority.authorization_ref, authority.workspace_scope, workspace, app, project_path, task_id]);
    const match = (owner, project, objApp, objTask) => owner === authority.device_id && inWorkspace(project, workspace)
      && (!app || app === objApp) && (!project_path || project_path === project) && (!task_id || task_id === objTask);

    for (const [id, snapshot] of snapshots) {
      if (snapshot.expires <= Date.now()) snapshots.delete(id);
    }

    function page(id, frozen, start) {
      const objects = frozen.objects.slice(start, start + limit);
      const finish = start + objects.length;
      const has_more = finish < frozen.objects.length;
      const tasks = [], operations = [], request_bindings = [];
      for (const object of objects) {
        if (object.task) tasks.push(object.task);
        else {
          operations.push(object.operation);
          request_bindings.push(...object.bindings);
        }
      }
      return { cursor_reset: true, cursor: frozen.cursor, has_more,
        snapshot: { tasks, operations, request_bindings, shadow_issues: frozen.issues },
        ...(has_more && { next_snapshot_token: id + ':' + finish }) };
    }

    if (snapshot_token) {
      const [id, offset, extra] = snapshot_token.split(':');
      const snapshot = snapshots.get(id);
      const start = Number(offset);
      if (extra !== undefined || !snapshot || snapshot.identity !== identity || cursor && cursor !== snapshot.cursor
          || !Number.isSafeInteger(start) || start < 1 || start >= snapshot.objects.length || String(start) !== offset)
        throw Error('snapshot_token_expired');
      return page(id, snapshot, start);
    }

    const ledger = await (refreshing ??= scan().finally(() => { refreshing = undefined; }));
    const [generation, offset] = cursor?.split(':') ?? [];
    const after = Number(offset);
    const lowerBound = ledger.sequence - ledger.history.length;
    const current = cursorAt(ledger.sequence);
    if (generation === bootGeneration && Number.isSafeInteger(after) && after >= lowerBound && after <= ledger.sequence) {
      const events = ledger.history.slice(after - lowerBound).filter(event =>
        match(event.owner_device_id, event.payload.project_path, event.payload.app, event.task_id));
      const has_more = events.length > limit;
      return { cursor_reset: false, cursor: has_more ? events[limit - 1].cursor : current,
        has_more, events: events.slice(0, limit) };
    }

    const tasks = ledger.tasks.filter(task => match(task.owner_device_id, task.project_path, task.app, task.task_id))
      .sort((a, b) => a.task_id.localeCompare(b.task_id));
    const operations = ledger.operations.filter(({ value, controller, externalOwner }) =>
      !externalOwner && (!controller || controller === authority.principal_id)
      && match(value.authority.device_id, value.project_path, value.app, value.task_id))
      .sort((a, b) => a.value.operation_id.localeCompare(b.value.operation_id));
    const objects = tasks.map(task => ({ task }));
    for (const { value } of operations) objects.push({ operation: value, bindings: ledger.bindings.get(value.operation_id) ?? [] });
    const id = randomUUID();
    const frozen = { identity, cursor: current, objects, issues: ledger.issues, expires: Date.now() + snapshotLifetime };
    if (objects.length > limit) {
      if (snapshots.size >= maxSnapshots) snapshots.delete(snapshots.keys().next().value);
      snapshots.set(id, frozen);
    }
    return page(id, frozen, 0);
  }

  return view;
}
