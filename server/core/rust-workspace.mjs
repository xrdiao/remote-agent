import { RaCoreError, hash, workspaceActions } from './workspace-contract.mjs';
import { activationView } from './workspace-journal.mjs';

const status = new Map([
  ['activation_exists', 409], ['activation_capacity', 409], ['activation_missing', 409],
  ['activation_required', 403], ['action_not_activated', 403], ['activation_exhausted', 403],
  ['binding_stale', 409], ['operation_id_conflict', 409], ['operation_id_out_of_window', 409],
  ['journal_capacity', 409], ['invalid_activation_limits', 400],
]);
const key = row => ({ device: row.device, origin: row.origin, id: row.id });

export class RustWorkspaceJournal {
  #runtime;

  constructor(runtime) { this.#runtime = runtime; }

  async #call(action, params) {
    try { return await this.#runtime.request('grant_' + action, params); }
    catch (error) {
      const http = status.get(error.code);
      throw http ? new RaCoreError(http, error.code) : new RaCoreError(503, 'journal_unavailable');
    }
  }

  activations(device, origin) { return this.#call('activations', { device, origin }); }
  work(device, origin, id) { return this.#call('work', { device, origin, id }); }
  assertCanActivate(device, origin, node, workspace, now) {
    return this.#call('can_activate', { device, origin, node, workspace, now });
  }
  activate(row, now) {
    if (!Array.isArray(row.actions) || row.actions.some(action => !workspaceActions.includes(action)))
      throw new RaCoreError(400, 'invalid_activation_limits');
    return this.#call('activate', { ...row, now });
  }
  revoke(device, origin, id, now) { return this.#call('revoke', { device, origin, id, now }); }
  async requireAction(device, origin, activationId, node, workspace, action, now) {
    const row = await this.#call('verify', { device, origin, activationId, node, workspace, action, now });
    return { row, view: activationView(row, now) };
  }
  reserve({ origin, args, ...input }, clock) {
    return this.#call('reserve', { ...input, device: origin.deviceId, origin: origin.id,
      request_hash: hash([input.node, input.workspace, input.action, args]),
      evidence: { computer: origin.computerId, app: origin.app, thread: origin.threadId,
        project: origin.projectId, artifact: args?.path }, now: clock() });
  }
  start(row, clock) { return this.#call('start', { ...key(row), now: clock() }); }
  finish(row, outcome, now) { return this.#call('finish', { ...key(row), outcome, now }); }
}
