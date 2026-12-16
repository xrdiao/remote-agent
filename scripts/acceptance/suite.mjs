import { receiptTask } from '../../lib/mcp-tool-result.mjs';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const apps = ['codex', 'cursor', 'devin', 'claude', 'opencode', 'agy', 'dsh'];
export const cases = ['new', 'continue', 'queue', 'approval', 'cancel', 'settings', 'history', 'cleanup', 'capacity', 'restart'];
export const terminal = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
const active = new Set(['RUNNING', 'WAITING', 'ACKNOWLEDGED', 'STARTING', 'CREATED', 'SUBMITTING']);
const unavailable = new Set(['native_catalog_not_ready', 'native_window_not_ready', 'native_api_unavailable',
  'native_creation_window_missing_or_ambiguous', 'native_project_context_pending', 'native_creation_adapter_unavailable',
  'native_operation_unsupported', 'native_task_control_receipt_unavailable', 'claude_authentication_failed',
  'native_setting_not_available', 'native_menu_unavailable', 'native_settings_receipt_unconfirmed',
  'agy_cli_unavailable', 'agy_wrapper_unavailable', 'agy_wrapper_path_invalid', 'agy_wrapper_bypass_refused', 'agy_wrapper_required',
  'agy_handshake_failed', 'agy_protocol_unsupported', 'agy_authentication_failed',
  'dsh_wrapper_unavailable', 'dsh_wrapper_path_invalid', 'dsh_bridge_unavailable', 'dsh_bridge_launcher_invalid',
  'dsh_handshake_failed', 'dsh_protocol_unsupported']);
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function identity(run, app, label) {
  const hash = sha([run, app, label]);
  return {
    client_request_id: 'ra-accept:' + run + ':' + hash.slice(0, 20),
    marker: 'RA_ACCEPT_' + app.toUpperCase() + '_' + hash.slice(0, 12).toUpperCase(),
  };
}

class Blocked extends Error {}
const need = (condition, code) => { if (!condition) throw Error(code); };
const block = (condition, code) => { if (!condition) throw new Blocked(code); };
const reason = (row, fallback) => row?.error || row?.reason || row?.note || fallback;
const keys = ['operation_id', 'task_id', 'app', 'state', 'reason', 'error', 'note', 'window_id', 'thread_id', 'project',
  'native_message_id', 'native_turn_id', 'native_result_id', 'native_queue_id', 'approval_initialization', 'sessionRoute',
  'approval_response', 'cancel_requested', 'cancel_acknowledged', 'cancel_waiting', 'occupancy_release', 'history_status',
  'state_source', 'fresh', 'state_observed_at', 'waiting_reason', 'native_submit_observation', 'value', 'kind', 'archived', 'ok',
  'transport', 'route_reason', 'status_known'];

export function receipt(row) {
  if (!row) return;
  const result = Object.fromEntries(keys.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
  if (row.pending) result.pending = {
    id: row.pending.id, kind: row.pending.kind, permission: row.pending.permission,
    command: row.pending.command, native: row.pending.native && {
      messageId: row.pending.native.messageId, turnId: row.pending.native.turnId, requestId: row.pending.native.requestId,
    },
  };
  if (row.result && typeof row.result === 'object') result.result = receipt(row.result);
  return result;
}

const taskOf = row => receiptTask(row) ?? (row?.task_id ? row : undefined);
const sameSession = (a, b) => a?.thread_id && a.thread_id === b?.thread_id && (a.window_id || '') === (b.window_id || '');
const sessionArgs = task => ({
  app: task.app, thread_id: task.thread_id, ...(task.window_id ? { window_id: task.window_id } : { project_path: task.project }),
});

const commandFor = (seconds, marker) => seconds
  ? `python3 -c 'import time; time.sleep(${seconds}); print("${marker}")'`
  : `printf '%s\\n' '${marker}'`;
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
export function approvedCommand(pending, expected) {
  if (pending?.kind !== 'permission' || !pending.id || !expected || !pending.command) return false;
  const command = pending.command.trim();
  // Accept the two exact shell encodings used by native command approvals.
  // Escaping shell metacharacters keeps the evaluated command identical.
  const doubleQuoted = '"' + expected.replace(/[\\$`"]/g, '\\$&') + '"';
  return command === expected || ['/bin/bash', 'bash', '/usr/bin/bash'].some(shell =>
    [shellQuote(expected), doubleQuoted].some(quoted => command === shell + ' -lc ' + quoted));
}
const replyPrompt = marker => `Reply with exactly ${marker}. Do not call any tools, run commands, or change files.`;
const toolPrompt = (command, marker) => `This is an isolated acceptance test. Run exactly this one shell command using the native shell tool and, only after it exits successfully, reply with exactly ${marker}:\n${command}\nDo not run any other command, change any files, or access the network. If permission is required, let the native approval prompt appear. Do not simulate the command or print the final marker before it finishes.`;
const settingId = item => item?.id ?? item?.value;
const checkedSetting = row => row.value ?? settingId(row.items?.find(item => item.checked));
const outputMatches = (output, marker) => String(output || '').trim().replace(/^[`"']|[`"'。.]$/g, '') === marker;

export function matchHistory(rows, expected) {
  return expected.map(({ marker, native_message_id: id, receipt_id_kind: receiptKind }) => {
    const users = rows.filter(row => row.role === 'user' && String(row.text || '').includes(marker));
    const replies = rows.filter(row => row.role === 'assistant' && outputMatches(row.text, marker));
    const nativeId = users[0]?.id_kind === 'ra_display' || receiptKind === 'acp_request' ? null : users[0]?.id;
    need(users.length === 1 && replies.length >= 1 && (!nativeId || nativeId === id),
      'native_history_marker_or_identity_mismatch');
    return { marker, native_message_id: id, history_user_id: nativeId || null,
      history_reply_ids: replies.filter(row => row.id_kind !== 'ra_display').map(row => row.id).filter(Boolean),
      identity_evidence: nativeId ? 'native_message_id_and_marker' : 'unique_marker_history_omits_ids' };
  });
}

export function assessCapacity(row, taskIds) {
  if (!row?.complete || row.unknown_in_use) return 'capacity_observation_incomplete';
  if (!Array.isArray(row.holders)) {
    if (!Number.isInteger(row.in_use) || !Number.isInteger(row.limit)
        || row.remaining_slots !== Math.max(0, row.limit - row.in_use)) return 'capacity_count_mismatch';
    return row.in_use === 0 ? '' : 'dispatch_slots_in_use';
  }
  if (!Number.isInteger(row.in_use) || row.in_use !== row.holders.length
      || row.remaining_slots !== Math.max(0, row.limit - row.in_use)) return 'capacity_count_mismatch';
  for (const group of row.holders) {
    if (!Array.isArray(group.entries) || !group.entries.length) return 'capacity_holder_without_source';
    for (const item of group.entries) {
      if (taskIds.has(item.task_id)) return 'qa_task_still_holds_capacity';
      if (!item.source || item.stale || item.expired || item.invalid_record || !item.native_observed_at)
        return 'unowned_or_stale_capacity_holder';
      if (!item.binding?.redacted && !item.binding?.thread_id && !item.binding?.id)
        return 'capacity_holder_without_binding';
    }
  }
  return '';
}

export function gate(report, required) {
  const selected = report.results.filter(row => required.has(row.case) || required.has(row.app + '.' + row.case));
  if (report.fatal || selected.some(row => row.status === 'FAIL')) return 1;
  if (!selected.length || selected.some(row => row.status === 'BLOCKED')) return 2;
  return 0;
}

export async function runSuite({ transport, report, journal, persist, timeoutMs, phase, bootId, pollMs = 1000 }) {
  let deadline;
  const left = () => Math.max(1, deadline - Date.now());
  const read = (action, params = {}) => transport.call('rd_read', action, params, Math.min(left(), 55_000));
  function value(row, fallback) {
    if (!row?.mcp_error) return row;
    const code = reason(row, fallback);
    if (unavailable.has(code) || code === 'unknown_action') throw new Blocked(code);
    throw Error(code);
  }
  let notes;
  function observe(action, row) {
    const projected = receipt(row);
    if (!projected) return;
    const entry = { action, elapsed_ms: Date.now() - notes.started, receipt: projected };
    const previous = notes.receipts.at(-1);
    if (!previous || JSON.stringify(previous.receipt) !== JSON.stringify(projected) || previous.action !== action) {
      if (notes.receipts.length >= 60) notes.receipts.splice(12, 1);
      notes.receipts.push(entry);
    }
  }
  function remember(row) {
    const task = taskOf(row);
    if (!task) return;
    if (task.task_id && task.project === notes.project && task.app === notes.app) {
      journal.tasks[task.task_id] = receipt(task);
      notes.taskIds.add(task.task_id);
    }
  }
  async function control(app, label, action, params) {
    const { client_request_id } = identity(report.run_id, app, label);
    const request = { ...params, client_request_id };
    const signature = sha([action, request]);
    const existing = journal.operations[client_request_id];
    if (existing) need(existing.signature === signature, 'stable_operation_input_changed');
    const entry = existing || { action, signature, app, label, client_request_id };
    if (!existing) {
      journal.operations[client_request_id] = entry;
      await persist();
    }
    let row;
    if (!existing) {
      try { row = await transport.call('rd_control', action, request, Math.min(left(), 50_000)); }
      catch { /* An interrupted request can still have a recorded operation. */ }
      if (row?.operation_id) {
        entry.receipt = receipt(row);
        await persist();
      }
      if (row) { observe(action, row); remember(row); }
    }
    if (existing || !row || row.state === 'UNKNOWN' || row.state === 'STARTED') {
      const operation_id = entry.receipt?.operation_id;
      try {
        const seen = await read('operation_status', operation_id ? { operation_id } : { action, client_request_id });
        observe('operation_status', seen);
        remember(seen);
        if (!seen.mcp_error) row = seen;
      } catch { /* Continue only if the original operation was observable. */ }
    }
    if (!row && entry.receipt && entry.receipt.state !== 'UNKNOWN') row = entry.receipt;
    if (!row) {
      observe('operation_status', { state: 'UNKNOWN', reason: 'operation_receipt_unavailable' });
      throw Error('operation_receipt_unavailable');
    }
    if (row.operation_id) {
      need(!entry.receipt?.operation_id || row.operation_id === entry.receipt.operation_id, 'operation_id_mismatch');
      entry.receipt = receipt(row);
      await persist();
    }
    // Tool errors can still carry a durable task receipt and ID.
    return row;
  }
  async function taskState(id) {
    const row = value(await read('get_task', { task_id: id, detail: true }), 'task_read_failed');
    need(row.task_id === id && row.app === notes.app && row.project === notes.project, 'task_binding_mismatch');
    observe('get_task', row);
    remember(row);
    return row;
  }
  async function until(initial, predicate, label, command, { approvalRequired = false } = {}) {
    let task = initial;
    let responded = false;
    while (true) {
      if (predicate(task) || terminal.has(task.state)) {
        if (approvalRequired && !responded && task.state === 'COMPLETED') throw new Blocked('native_permission_prompt_not_observed');
        return task;
      }
      if (task.state === 'WAITING') {
        block(approvedCommand(task.pending, command), 'native_request_is_not_the_exact_fixture_command');
        if (!responded) {
          const id = task.pending.id;
          const approved = await control(task.app, label + '.approve.' + sha(id).slice(0, 12), 'approve_task',
            { task_id: task.task_id, kind: 'permission', request_id: id, decision: 'once' });
          responded = true;
          if (approved.mcp_error && !taskOf(approved)) throw Error(reason(approved, 'native_approval_rejected'));
          notes.approvalId = id;
        }
      }
      need(Date.now() < deadline, task.state === 'UNKNOWN' ? 'unknown_after_original_id_readback' : 'case_timeout_' + task.state);
      await delay(Math.min(left(), pollMs));
      task = await taskState(task.task_id);
    }
  }
  async function send(app, label, fields) {
    const row = await control(app, label, 'submit_task', { detail: true,
      ...(!fields.continue_task_id && { app, project_path: notes.project }), ...fields });
    const initial = taskOf(row);
    if (!initial && (row.mcp_error && !['UNKNOWN', 'STARTED'].includes(row.state) || !row.task_id))
      value(row, 'submit_task_failed');
    need(initial || row.task_id, 'submit_task_id_missing');
    const task = initial && initial.state !== 'COMPLETED' ? initial : await taskState(row.task_id);
    need(task.app === app && task.project === notes.project, 'task_binding_mismatch');
    if (task.state === 'FAILED' && unavailable.has(reason(task))) throw new Blocked(reason(task));
    return task;
  }
  function completed(row, marker, anchor) {
    need(row.state === 'COMPLETED', reason(row, 'unexpected_task_state_' + row.state));
    need(row.thread_id && row.native_message_id, 'native_acceptance_receipt_missing');
    if (anchor) need(sameSession(row, anchor), 'continuation_switched_session');
    need(outputMatches(row.output_preview?.preview, marker), 'completion_marker_mismatch');
    notes.markers.push({ marker, task_id: row.task_id, native_message_id: row.native_message_id,
      receipt_id_kind: row.native_submit_observation?.receipt_id_kind });
  }

  const base = report.project;
  async function step(app, name, run) {
    if (phase === 'run' && report.selected_cases && !report.selected_cases.includes(name)) return;
    const previous = report.results.find(row => row.phase === phase && row.app === app && row.case === name);
    if (previous) return previous.status;
    notes = { started: Date.now(), app, project: base + '/' + report.run_id + '/' + app,
      receipts: [], markers: [], taskIds: new Set() };
    deadline = notes.started + timeoutMs;
    let status = 'PASS', detail;
    try { detail = await run(); }
    catch (error) { status = error instanceof Blocked ? 'BLOCKED' : 'FAIL'; detail = error.message; }
    const row = { phase, app, case: name, status, detail, elapsed_ms: Date.now() - notes.started,
      case_marker: identity(report.run_id, app, 'case.' + phase + '.' + name).marker,
      task_ids: [...notes.taskIds], markers: notes.markers, receipts: notes.receipts };
    report.results.push(row);
    await persist();
    return status;
  }
  const capacity = async app => {
    const result = value(await read('list_tasks', { app, limit: 1, include_capacity: true }), 'capacity_read_failed');
    const row = result.capacity?.find(item => item.app === app);
    if (!notes.receipts.length || notes.receipts.at(-1).action !== 'list_tasks')
      notes.receipts.push({ action: 'list_tasks', elapsed_ms: Date.now() - notes.started });
    notes.receipts.at(-1).capacity = row;
    return row;
  };
  async function seats(app) {
    const ids = new Set(Object.values(journal.tasks).filter(task => task.app === app).map(task => task.task_id));
    let code;
    do {
      code = assessCapacity(await capacity(app), ids);
      if (!code) return;
      await delay(Math.min(left(), pollMs));
    } while (Date.now() < deadline);
    if (['capacity_observation_incomplete', 'dispatch_slots_in_use'].includes(code)) throw new Blocked(code);
    throw Error(code);
  }

  deadline = Date.now() + timeoutMs;
  const host = value(await read('list_devices'), 'relay_identity_unavailable').devices?.[0];
  need(host?.computer_id === report.computer_id, 'relay_computer_id_mismatch');
  if (journal.device) need(journal.device === host.device_id, 'paired_device_changed');
  journal.device = host.device_id;

  if (phase !== 'run') {
    for (const app of report.apps) await step(app, 'restart', async () => {
      const saved = journal.checkpoint?.[app];
      const known = Object.values(journal.tasks).filter(row => row.app === app);
      block(known.length, 'no_original_qa_tasks_for_restart_check');
      if (phase === 'after-restart') {
        block(saved && saved.boot_id !== bootId, 'distinct_relay_boot_id_required');
        for (const before of saved.tasks) {
          const after = await taskState(before.task_id);
          need(after.state === before.state && after.native_message_id === before.native_message_id
            && after.native_result_id === before.native_result_id && after.thread_id === before.thread_id,
          'original_task_changed_after_restart');
        }
        await seats(app);
        return { before: saved.boot_id, after: bootId, states: saved.tasks.map(row => [row.task_id, row.state]) };
      }
      const snapshots = [];
      for (const task of known) {
        const current = await taskState(task.task_id);
        block(terminal.has(current.state), 'original_task_not_terminal_before_restart');
        snapshots.push(receipt(current));
      }
      await seats(app);
      const all = value(await read('list_tasks', { limit: 1, include_capacity: true }), 'capacity_read_failed').capacity;
      block(all?.length && all.every(item => item.complete && !item.unknown_in_use && item.in_use === 0), 'relay_has_inflight_capacity');
      (journal.checkpoint ||= {})[app] = { boot_id: bootId, tasks: snapshots };
      return { boot_id: bootId, tasks: snapshots.map(row => [row.task_id, row.state]) };
    });
    return;
  }

  const catalog = value(await read('list_app_capabilities', {}), 'catalog_read_failed').apps || {};
  for (const app of report.apps) {
    const capability = catalog[app];
    const gateReady = () => block(capability && (capability.available || capability.service_available || capability.can_create_task),
      capability?.limitations?.[0] || capability?.runtime_availability?.reason || 'native_app_unavailable');
    const previousAnchor = report.results.find(row => row.phase === 'run' && row.app === app && row.case === 'new' && row.status === 'PASS');
    let anchor = previousAnchor && journal.tasks[previousAnchor.task_ids.at(-1)];
    const continuation = fields => {
      block(anchor, 'no_owned_qa_session');
      return { continue_task_id: anchor.task_id, ...fields };
    };
    const simple = async (label, fields) => {
      const { marker } = identity(report.run_id, app, label);
      const task = await send(app, label, { ...fields, prompt: replyPrompt(marker) });
      const result = await until(task, () => false, label);
      completed(result, marker, label === 'new' ? undefined : anchor);
      return result;
    };
    await step(app, 'new', async () => {
      gateReady();
      // The paired file reader verifies every directory component without
      // following symlinks. Check the exact checkout before any dispatch.
      const root = host.root?.replace(/\/+$/, '');
      block(root && notes.project.startsWith(root + '/'), 'qa_project_outside_paired_root');
      const relative = notes.project.slice(root.length + 1);
      const directory = await read('list_files', { path: relative });
      block(!directory.mcp_error && directory.path === relative && Array.isArray(directory.entries),
        reason(directory, 'qa_project_directory_unverified'));
      anchor = await simple('new', { session_policy: 'new', approval_mode: 'ask', ...(app === 'codex' && { window_id: 'backend' }) });
      need(anchor.sessionRoute === 'created', 'independent_creation_evidence_missing');
      return { approval_initialization: anchor.approval_initialization, thread_id: anchor.thread_id };
    });
    await step(app, 'continue', () => simple('continue', continuation()).then(task => ({ thread_id: task.thread_id })));
    await step(app, 'queue', async () => {
      block(capability?.task_submission_modes?.includes('queue'), 'native_queue_not_supported');
      const confirmedTuple = {};
      if (app === 'codex') {
        block(anchor, 'no_owned_qa_session');
        for (const kind of ['model', 'effort']) {
          const setting = value(await read('read_session', { ...sessionArgs(anchor), view: 'settings', kind }), 'native_queue_setting_read_failed');
          observe('read_session', setting);
          const selected = checkedSetting(setting);
          block(typeof selected === 'string' && selected.length, 'codex_queue_native_tuple_unavailable');
          confirmedTuple[kind] = selected;
        }
      }
      const { marker } = identity(report.run_id, app, 'queue-blocker');
      const command = commandFor(45, marker);
      const blocker = await send(app, 'queue-blocker', continuation({ prompt: toolPrompt(command, marker) }));
      const running = await until(blocker, row => row.state === 'RUNNING' && row.native_message_id, 'queue-blocker', command);
      need(running.state === 'RUNNING', 'queue_blocker_never_observed_running');
      let queued, ended;
      try {
        const queuedMarker = identity(report.run_id, app, 'queue').marker;
        const queue = { ...confirmedTuple, when: 'queue', prompt: replyPrompt(queuedMarker) };
        // Codex native queue admission is allowed through project routing.
        // The project is this run's dedicated checkout and its chosen thread
        // must still match the exact QA anchor.
        const incoming = await send(app, 'queue', app === 'codex' ? queue : continuation(queue));
        if (incoming.state === 'FAILED') throw Error(reason(incoming, 'queue_admission_failed'));
        need(incoming.state === 'QUEUED' || incoming.native_queue_id, 'no_queue_admission_evidence');
        need(sameSession(incoming, anchor), 'queue_switched_session');
        queued = await until(incoming, () => false, 'queue');
        completed(queued, queuedMarker, anchor);
      } finally {
        // Do not let a rejected queue request contaminate the next case.
        ended = await until(await taskState(blocker.task_id), () => false, 'queue-blocker', command);
      }
      completed(ended, marker, anchor);
      need(queued.native_message_id !== ended.native_message_id, 'queue_native_message_reused');
      return { blocker_id: blocker.task_id, queued_id: queued.task_id, thread_id: queued.thread_id };
    });
    await step(app, 'approval', async () => {
      const { marker } = identity(report.run_id, app, 'approval');
      const command = ['claude', 'codex'].includes(app) ? `python3 -c 'print("${marker}")'` : commandFor(0, marker);
      const approvalPrompt = app === 'codex'
        ? toolPrompt(command, marker) + '\nRequest native command approval for this exact read-only command (require_escalated if available). Wait for the decision before running it.'
        : toolPrompt(command, marker);
      const task = await send(app, 'approval', continuation({ prompt: approvalPrompt }));
      try {
        const ended = await until(task, () => false, 'approval', command, { approvalRequired: true });
        completed(ended, marker, anchor);
        need(ended.approval_response?.state === 'CONFIRMED' && ended.approval_response.request_id === notes.approvalId,
          'approval_confirmation_missing');
        return { request_id: notes.approvalId };
      } catch (error) {
        // A request the fixture cannot approve may still hold its own turn.
        // Settle that original turn so the following cancel case can start.
        const current = await taskState(task.task_id).catch(() => null);
        if (current && active.has(current.state) && current.native_message_id && sameSession(anchor, current)) {
          const stop = await control(app, 'approval.stop', 'cancel_task', { task_id: current.task_id });
          await until(taskOf(stop) || await taskState(current.task_id), row => row.state === 'UNKNOWN', 'approval.stop')
            .catch(() => {});
        }
        throw error;
      }
    });
    await step(app, 'cancel', async () => {
      const { marker } = identity(report.run_id, app, 'cancel-turn');
      const command = commandFor(60, marker);
      const task = await send(app, 'cancel-turn', continuation({ prompt: toolPrompt(command, marker) }));
      const running = await until(task, row => row.state === 'RUNNING' && row.native_message_id, 'cancel-turn', command);
      need(running.state === 'RUNNING' && sameSession(anchor, running), 'original_turn_never_observed_running');
      const cancelled = await control(app, 'cancel-turn.cancel', 'cancel_task', { task_id: task.task_id });
      const result = await until(taskOf(cancelled) || await taskState(task.task_id), () => false, 'cancel-turn.cancel');
      need(result.state === 'CANCELLED', reason(result, 'native_cancellation_not_confirmed'));
      need(result.native_message_id === running.native_message_id, 'cancelled_different_native_message');
      need(result.note !== 'native_submit_never_dispatched', 'cancellation_did_not_interrupt_running_turn');
      return { native_message_id: result.native_message_id, native_result_id: result.native_result_id };
    });
    await step(app, 'settings', async () => {
      block(anchor, 'no_owned_qa_session');
      const address = sessionArgs(anchor);
      const examined = [];
      for (const kind of ['effort', 'fast', 'model', 'permission']) {
        try {
          const original = value(await read('read_session', { ...address, view: 'settings', kind }), 'setting_read_failed');
          observe('read_session', original);
          const before = checkedSetting(original);
          const alternate = original.items?.find(item => !item.disabled && typeof settingId(item) === 'string' && settingId(item)
            && settingId(item) !== before && (kind !== 'permission' || ['ask', 'plan'].includes(settingId(item))));
          if (!alternate || typeof before !== 'string' || !before) { examined.push({ kind, reason: 'no_restorable_alternative' }); continue; }
          const selected = settingId(alternate);
          const args = { ...address, kind };
          const readBack = async expected => {
            const seen = value(await read('read_session', { ...args, view: 'settings' }), 'setting_readback_failed');
            observe('read_session', seen);
            need(checkedSetting(seen) === expected, 'setting_readback_mismatch');
          };
          value(await control(app, 'settings.' + kind, 'set_session_setting', { ...args, value: selected }), 'setting_write_failed');
          await readBack(selected);
          value(await control(app, 'settings.' + kind + '.restore', 'set_session_setting', { ...args, value: before }), 'setting_restore_failed');
          await readBack(before);
          return { kind, before, exercised: selected, restored: true, examined };
        } catch (error) {
          if (!(error instanceof Blocked)) throw error;
          examined.push({ kind, reason: error.message });
        }
      }
      throw new Blocked('no_supported_restorable_setting: ' + JSON.stringify(examined));
    });
    await step(app, 'history', async () => {
      block(anchor, 'no_owned_qa_session');
      const successful = report.results.filter(row => row.app === app && row.status === 'PASS').flatMap(row => row.markers);
      need(successful.length, 'no_completed_marker');
      const rows = [];
      let before;
      for (let page = 0; page < 4; page++) {
        const history = value(await read('read_session', { ...sessionArgs(anchor), limit: 30, ...(before && { before }) }), 'history_read_failed');
        observe('read_session', history);
        block(Array.isArray(history.messages) && history.history_status !== 'unavailable', 'native_history_unavailable');
        rows.push(...history.messages);
        before = history.next_before;
        if (!before) break;
      }
      return { markers: matchHistory(rows, successful) };
    });
    await step(app, 'cleanup', async () => {
      const owned = Object.values(journal.tasks).filter(row => row.app === app && row.project === notes.project);
      if (!owned.length) return 'no_qa_tasks_created';
      let unresolved = false;
      const threads = new Map();
      for (const saved of owned) {
        const row = await taskState(saved.task_id);
        if (row.state === 'QUEUED' && !row.native_queue_id || active.has(row.state) && row.native_message_id) {
          const original = await control(app, 'cleanup.cancel.' + row.task_id, 'cancel_task', { task_id: row.task_id });
          const final = await until(taskOf(original) || await taskState(row.task_id), candidate => candidate.state === 'UNKNOWN', 'cleanup');
          if (!terminal.has(final.state)) unresolved = true;
        } else if (!terminal.has(row.state) && row.thread_id) unresolved = true;
        if (row.sessionRoute === 'created' && row.thread_id) threads.set(row.thread_id, row);
      }
      block(!unresolved, 'qa_turn_outcome_unresolved_archive_skipped');
      const archived = [], closed = [];
      for (const task of threads.values()) {
        const address = sessionArgs(task);
        const choices = value(await read('read_session', { ...address, view: 'actions' }), 'session_actions_unavailable').actions;
        const action = choices?.some(choice => (typeof choice === 'string' ? choice : choice.id ?? choice.action) === 'archive')
          ? 'archive' : capability?.static_capabilities?.closeSession ? 'close' : '';
        block(action, 'native_archive_not_supported');
        const row = await control(app, 'cleanup.' + action + '.' + sha(task.thread_id).slice(0, 16), 'manage_session', { ...address, action });
        if (row.mcp_error) value(row, 'session_cleanup_failed');
        need(row.state === 'SUCCEEDED' && row.result?.ok !== false, 'native_session_cleanup_unconfirmed');
        (action === 'close' ? closed : archived).push(task.thread_id);
      }
      return { archived, ...(closed.length && { closed }) };
    });
    await step(app, 'capacity', () => seats(app));
    await step(app, 'restart', () => { throw new Blocked('external_relay_restart_and_distinct_boot_ids_required'); });
  }
}
