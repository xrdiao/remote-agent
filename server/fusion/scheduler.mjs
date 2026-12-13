import { compareDispatchWaiters, dispatchQueueChanged } from '../core/driver.mjs';

export class FusionScheduler {
  constructor() {
    this.queue = [];
    this.mainSlots = new Map();
  }
  submit(job) {
    return new Promise((resolve, reject) => {
      this.queue.push({ ...job, resolve, reject });
      queueMicrotask(() => this.drain());
    });
  }
  canStart(job) {
    return (job.lane !== 'main' || !this.mainSlots.has(job.runId)) && job.ready();
  }
  *dispatchWaiters(app) {
    for (const job of this.queue) {
      if (job.dispatch?.app === app && !job.checkingGate && this.canStart(job)) yield job.dispatch;
    }
  }
  remove(job) {
    this.queue.splice(this.queue.indexOf(job), 1);
    if (job.dispatch) dispatchQueueChanged(job.dispatch.app);
  }
  checkGate(job) {
    if (job.checkingGate) return;
    job.checkingGate = true;
    job.gated().then(pending => {
      if (!this.queue.includes(job)) return;
      if (pending) {
        const timer = setTimeout(() => { job.checkingGate = false; this.drain(); }, 500);
        timer.unref();
      } else {
        job.checkingGate = false;
        this.drain(undefined, job);
      }
    }).catch(error => {
      if (this.queue.includes(job)) { this.remove(job); job.reject(error); }
    });
  }
  drain(app, checked) {
    const ordered = this.queue.filter(job => !app || (job.app || job.dispatch?.app) === app)
      .sort((a, b) => a.dispatch && b.dispatch ? compareDispatchWaiters(a.dispatch, b.dispatch)
        : Number(!!a.dispatch) - Number(!!b.dispatch) || (b.priority || 0) - (a.priority || 0));
    for (const job of ordered) {
      const main = job.lane === 'main';
      if (checked && checked !== job) continue;
      try {
        if (!this.canStart(job)) continue;
        if (job.gated && !checked) { this.checkGate(job); continue; }
        if (job.claim && !job.claim()) continue;
      }
      catch (error) {
        this.remove(job);
        job.reject(error);
        continue;
      }
      this.remove(job);
      if (main) this.mainSlots.set(job.runId, job);
      const finish = (value, error) => {
        if (this.mainSlots.get(job.runId) === job) this.mainSlots.delete(job.runId);
        if (error) job.reject(error); else job.resolve(value);
        this.drain();
      };
      Promise.resolve().then(job.execute).then(value => finish(value), error => finish(null, error));
    }
  }
  cancel(runId) {
    for (const job of [...this.queue]) if (job.runId === runId) {
      this.remove(job);
      job.reject(Object.assign(new Error('未提交的 Fusion 任务已取消'), { cancelled: true }));
    }
  }
  cancelAttempt(runId, attemptId) {
    const job = this.queue.find(row => row.runId === runId && row.attemptId === attemptId);
    if (!job) return;
    this.remove(job);
    job.reject(Object.assign(new Error('未提交的 Fusion 任务已取消'), { cancelled: true }));
  }
}
