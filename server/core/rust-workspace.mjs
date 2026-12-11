import { RaCoreError } from './workspace-contract.mjs';

export class RustWorkspaceJournal {
  #runtime;
  constructor(runtime) { this.#runtime = runtime; }
  async #call(action, params) {
    try { return await this.#runtime.request('grant_' + action, params); }
    catch { throw new RaCoreError(503, 'journal_unavailable'); }
  }
  activations(device, origin) { return this.#call('activations', { device, origin }); }
  work(device, origin, id) { return this.#call('work', { device, origin, id }); }
}
