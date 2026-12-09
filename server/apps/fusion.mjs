import { agentDefinitions } from '../agents/definitions.mjs';
import { fusionState, findFusionRun } from '../fusion/state.mjs';
import { rememberSelection } from '../../lib/auth.mjs';

export const capabilities = agentDefinitions.fusion.ui.capabilities;

export const adapter = {
  async attach(req) {
    const selected = req.threadId ? findFusionRun(req.threadId) : null;
    if (selected) fusionState.select(this.deviceId, selected);
    this.detach();
    this.clearViewState();
    this.app = this.targetId = this.windowId = 'fusion';
    this.fusionRun = selected;
    this.threadId = selected?.id || '';
    this.selectedThread = undefined;
    this.winTitle = 'Fusion';
    this.bindingReady = true;
    if (selected) {
      rememberSelection(this.deviceId, { id: 'fusion', app: 'fusion', windowId: 'fusion', threadId: selected.id, project: null });
    }
    this.emit({ t: 'attached', id: 'fusion', title: 'Fusion', app: 'fusion', appName: 'Fusion', project: selected?.project?.name || '',
      windowId: 'fusion', threadId: this.threadId, sel: this.selectionKey(), initial: req.initial === true, ready: true });
    this.fusionEmit();
  },
  listAgents() { return this.fusionWorkspace(); },
  openAgent(id) { return adapter.attach.call(this, { threadId: id }); },
  sendMessage() { throw new Error('Fusion 工作台在 PWA 中为只读'); },
  stopAgent() { throw new Error('Fusion 工作台在 PWA 中为只读'); },
  pollChat() { return this.fusionEmit(); },
};

export const nativeCapabilities = {
  orchestrator: {
    actions: {
      stop: adapter.stopAgent,
      async sendMessage(text, submit, _when, _mentions, receipt) {
        if (submit && receipt) this.draftEpoch = receipt.draftEpoch || '';
        const queued = await adapter.sendMessage.call(this, text, receipt?.requestId);
        if (receipt) this.emit({ t: 'sent', ...receipt, queued, sentAt: Date.now(), sel: this.selectionKey() });
        return queued;
      },
    },
  },
};
