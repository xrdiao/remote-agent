import { computerId } from '../../lib/auth.mjs';
import { allFusionRuns, assertFusionReady, findFusionRun } from './state.mjs';
import { fusionObservationView, safeFusionControllerView } from './presenter.mjs';

export const FUSION_OWNER = {
  fusionWorkspace(message = {}) {
    assertFusionReady();
    this.fusionWatching = true;
    this.emit({ t: 'fusionWorkspace', computer: computerId(), requestId: message.requestId,
      runs: allFusionRuns().map(run => safeFusionControllerView(run)).filter(Boolean).sort((a, b) => b.updated - a.updated) });
  },
  fusionRead(message) {
    const computer = computerId();
    if (message.computer && message.computer !== computer) throw new Error('Fusion 请求不属于这台电脑');
    if (message.view === 'close') {
      if (this.fusionDetail === message.runId) this.fusionDetail = null;
      return;
    }
    const run = findFusionRun(message.runId);
    if (!run || run.removedAt) throw new Error('未找到 Fusion 工作台');
    this.fusionWatching = true;
    this.fusionDetail = run.id;
    this.emit({ t: 'fusionState', computer, runId: run.id, requestId: message.requestId, run: fusionObservationView(run) });
  },
  fusionEmit() {
    if (this.app !== 'fusion') return;
    const run = this.fusionRun;
    this.emit({ t: 'chat', sel: this.selectionKey(), chat: { items: [], earlier: false, global: [], queued: [], questions: null,
      busy: false, changed: 0, readonly: true, title: 'Fusion', thread: run?.id || '', model: '',
      fusionRun: run && !run.removedAt ? fusionObservationView(run) : null } });
  },
};
