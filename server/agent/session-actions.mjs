import { agentDefinitions } from '../agents/definitions.mjs';
import { parseAgentRef } from '../../lib/shared-rules.mjs';
import { sessionId } from '../../lib/session-library.mjs';
import { leaseWindow } from '../window-use.mjs';
import { fusionBindingInUse } from '../fusion/state.mjs';

export const methods = {
  beginSessionBatch(requestId) {
    if (this.sessionBatch) throw new Error('已有批量操作正在执行');
    return this.sessionBatch = { requestId, app: this.app, cancelled: false };
  },
  async batchSessions(ids, requestId, remove) {
    const batch = this.sessionBatch || this.beginSessionBatch(requestId);
    if (batch.requestId !== requestId) throw new Error('已有批量操作正在执行');
    const app = batch.app, api = agentDefinitions[app]?.ui?.kind === 'api';
    const rows = [...new Set(ids)].map(id => api ? { id, app } : this.sessionEntries?.get(id)).filter(row => row?.app === app);
    if (!rows.length) { this.sessionBatch = null; throw new Error('请刷新会话列表后重新选择'); }
    rows.sort((a, b) => Number(sessionId(app, a.id) === this.threadId) - Number(sessionId(app, b.id) === this.threadId));
    const results = [], releases = [];
    const progress = done => this.emit({ t: 'sessionBatchProgress', app, requestId, total: rows.length, results, done, cancelled: batch.cancelled });
    progress(false);
    try {
      for (const window of new Set((api ? [] : rows).map(row => /^(?:project|thread):/.test(row.id) ? parseAgentRef(row.id).windowId : this.targetId))) releases.push(leaseWindow(app, window, this, true));
      for (const row of rows) {
        if (batch.cancelled || this.app !== app) break;
        try {
          const id = sessionId(app, row.id);
          const windowId = /^(?:project|thread):/.test(row.id) ? parseAgentRef(row.id).windowId : this.windowId;
          const fusion = fusionBindingInUse(app, id, windowId);
          if (row.running || fusion) throw new Error('会话正在运行，已跳过');
          if (remove) await remove(row);
          else if (this.adapter?.archiveBatchSession) await this.adapter.archiveBatchSession.call(this, row);
          else {
            await this.manageSession(row.id, 'remove');
          }
          results.push({ id: row.id, ok: true });
        } catch (error) { results.push({ id: row.id, ok: false, error: error.message }); }
        progress(false);
      }
    } finally {
      this.sessionBatch = null;
      for (const release of releases) release();
      progress(true);
    }
  },
};
