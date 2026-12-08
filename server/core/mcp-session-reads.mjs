import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { computerId, computerName } from '../../lib/auth.mjs';
import { localFilePath, samePath, insidePath as inside } from '../../lib/platform.mjs';
import { mcpOverviewSnapshot } from '../overview.mjs';
import { workspaceAllowsSession, workspaceRoot } from '../integrations/ra-mcp/workspace.mjs';
import { sessionAddress, DEFAULT_LIST_PAGE_SIZE } from '../integrations/ra-mcp/schemas.mjs';
import { getHostResources } from '../integrations/ra-mcp/host-resources.mjs';
import { readPairedCluster } from '../integrations/ra-mcp/cluster-overview.mjs';
import { summarizeSession } from '../integrations/ra-mcp/session-summary.mjs';
import { listNativeSessions, readNativeSession } from './native-apps.mjs';
import { getValidDevice } from './operation-receipt.mjs';

const selected = async (device, args, snapshotOptions) => {
  const snapshot=await mcpOverviewSnapshot(device.id,args.app,{...snapshotOptions,threadId:args.thread_id,allowSession:workspaceAllowsSession});
  const list=snapshot.sessions.filter(s=>s.app===args.app&&s.windowId===args.window_id&&s.threadId===args.thread_id&&!s.dormant&&workspaceAllowsSession(s));
  if(list.length!==1 || list[0].host)throw Error('session_not_found_or_remote');
  if (args.project_path && (!list[0].workspace || !samePath(fs.realpathSync(list[0].workspace), args.project_path)))
    throw Error('task_project_mismatch');
  return list[0];
};
export function readSession(device, args, observeSession) {
  return readNativeSession(device, args, { auth: { scope: 'ra:read', allowSession: workspaceAllowsSession },
    selectSession: (ref, snapshotOptions) => selected(device, ref, observeSession ? { ...snapshotOptions, rememberStatus: false } : snapshotOptions),
    observeSession,
    assertDevice: () => getValidDevice(device.id) });
}

export async function readSessionSummary(device, args) {
  let observation;
  const history = await readSession(device, args, value => { observation = value; });
  return summarizeSession(args, history, observation);
}

export async function listClusterOverview(device, options) {
  const local = { computer_id: computerId(), name: computerName(), online: true, local: true };
  const nodes = await readPairedCluster(device, local, getHostResources, options);
  return { nodes };
}

export function exactSessionArgs(args) {
  const { windowId, projectAlias } = sessionAddress(args);
  let project;
  if (args.project_path) {
    const directory = localFilePath(args.project_path);
    if (!path.isAbsolute(directory)) throw Error('invalid_project_path');
    project = localFilePath(fs.realpathSync(directory));
    if (!fs.statSync(project).isDirectory()) throw Error('invalid_project_path');
    if (projectAlias && !samePath(project, fs.realpathSync(localFilePath(projectAlias)))) throw Error('task_project_mismatch');
  }
  return { ...args, window_id: windowId, ...(project && { project_path: project }) };
}

export async function listSessions(device, { app, active_only = false, workspace, limit = DEFAULT_LIST_PAGE_SIZE, cursor }) {
  const authorized = new Map();
  const prefix = workspace && path.resolve(workspaceRoot(), localFilePath(workspace));
  let snapshot;
  const sessionSnapshot = () => snapshot ??= mcpOverviewSnapshot(device.id, app, { allowSession: workspaceAllowsSession });
  for (const row of await listNativeSessions(device, { app, limit, cursor }, {
    auth: { scope: 'ra:read', allowSession: workspaceAllowsSession }, sessionSnapshot,
  })) {
    if (row.host || (app && row.app !== app) || !workspaceAllowsSession(row)
        || active_only && !row.busy && !row.waiting
        || prefix && (!row.workspace || !inside(prefix, localFilePath(row.workspace)))) continue;
    const key = JSON.stringify([row.app, row.windowId, row.threadId]);
    if (!authorized.has(key)) authorized.set(key, row);
  }

  const timestamps = row => [row.updated, row.updatedAt, row.lastUsed, row.lastMessageAt, row.lastActivityAt,
    row.run?.startedAt, row.run?.completedAt];
  const recency = new Map([...authorized].map(([key, row]) => [key, Math.max(0, ...timestamps(row).filter(Number.isFinite))]));
  const keys = [...authorized.keys()].sort((a, b) => recency.get(b) - recency.get(a) || a.localeCompare(b));
  const digest = cursor || keys.length > limit ? createHash('sha256').update(JSON.stringify([device.id, app ?? null, active_only, prefix || null, limit, keys])).digest('hex') : null;
  let offset = 0;
  if (cursor) {
    const [position, recorded] = cursor.split('.');
    if (recorded !== digest) throw Error('session_cursor_stale');
    offset = Number(position);
    if (offset >= keys.length) throw Error('invalid_cursor');
  }
  const sessions = keys.slice(offset, offset + limit).map(key => {
    const x = authorized.get(key);
    return { app: x.app, window_id: x.windowId, thread_id: x.threadId, title: x.title, workspace: x.workspace,
      busy: x.busy, waiting: x.waiting, dormant: !!x.dormant,
      ...(x.transport && { transport: x.transport, route_reason: x.routeReason, status_known: x.statusKnown }) };
  });
  const next = offset + sessions.length;
  return { sessions, next_cursor: next < keys.length ? `${next}.${digest}` : null };
}
