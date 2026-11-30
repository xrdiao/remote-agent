import { createHash } from 'node:crypto';
import { desktopTerminalType } from './task-app-adapters.mjs';

export const eventScope = row => ({ owner: row.device, source: 'mcp', app: row.app, taskId: row.task_id,
  threadId: row.thread_id, project: row.project, projectScope: row.project_scope,
  nativeMessageId: row.native_message_id, nativeTurnId: row.native_turn_id ?? row.native_submission?.turnId });

export const taskEventId = task => 'evt_' + createHash('sha256').update(JSON.stringify([
  task.owner, task.source, task.taskId, task.runId, task.attemptId, task.name, task.occurrence,
])).digest('hex');

export function legacyDesktopEvent(row) {
  const saved = row.desktop_callback;
  if (!saved || saved.type !== desktopTerminalType(row) || !Number.isFinite(saved.at)) return;
  return { ...eventScope(row), name: 'task.' + saved.type, state: saved.type, occurrence: saved.type,
    at: saved.at, deliveries: saved.deliveries || {} };
}

export function taskOutbox(row) {
  const events = Array.isArray(row.outbound_events) ? row.outbound_events : [];
  const legacy = legacyDesktopEvent(row);
  if (!legacy) return events;
  const current = events.find(event => event?.name === legacy.name && event.occurrence === legacy.occurrence);
  if (!current) return [...events, legacy];
  const deliveries = { ...legacy.deliveries };
  for (const [key, result] of Object.entries(current.deliveries || {})) {
    if (deliveries[key]?.state !== 'accepted') deliveries[key] = result;
  }
  return events.map(event => event === current ? { ...current, ...legacy, deliveries } : event);
}

export function migrateDesktopEvent(row) {
  if (!legacyDesktopEvent(row)) return;
  row.outbound_events = taskOutbox(row);
  delete row.desktop_callback;
}
