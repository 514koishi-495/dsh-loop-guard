import { TERMINAL_JOBS, isFinished } from './task-state.js';
import { mark as markProgress } from './task-continuity.js';
export class JobController {
  constructor(runtime) { this.runtime=runtime; this.service=undefined; this.stoppableJobs=new WeakSet(); }
  refreshJobs(t) {
    let changed = false;
    for (const job of t.jobs) {
      if (isFinished(job)) continue;
      const before = job.status;
      let view;
      try { if (job.verified) view = this.service?.get(job.id, job.owner); } catch {}
      const owned = this.ownsJob(job, view);
      this.stoppableJobs.delete(job);
      if (owned && view.id === job.id && view.status === 'running' && t.members.has(job.owner) && typeof this.service?.kill === 'function') {
        this.stoppableJobs.add(job);
      }
      // A forced failure without producer confirmation can leave an orphan.
      if (!owned || job.uncertainSettlement && view.status === 'failed') job.status = 'unknown';
      else if (TERMINAL_JOBS.has(view.status) || ['running', 'stopping'].includes(view.status)) job.status = view.status;
      else job.status = 'unknown';
      if (job.status === 'unknown') {
        if (job.unknownSince == null) { job.unknownSince = this.runtime.wall(); changed = true; }
      } else delete job.unknownSince;
      if (isFinished(job)) { job.uncertainSettlement = false; markProgress(t); }
      if (job.status !== before) changed = true;
    }
    return changed;
  }
  ownsJob(job, view) {
    return job.verified === true && view?.owner === job.owner && (view.id === undefined || view.id === job.id) &&
    (job.startedAt == null || view.startedAt === job.startedAt) &&
    (view.toolCall?.callId == null || view.toolCall.callId === job.callId);
  }
  killJob(job, explicit = false) {
    try {
      this.stoppableJobs.delete(job);
      const view = job.verified && this.service?.get(job.id, job.owner);
      if (!this.ownsJob(job, view) || typeof this.service?.kill !== 'function' ||
        explicit && (view.id !== job.id || view.status !== 'running')) throw new Error('Unverified job ownership');
      const result = this.service.kill(job.id, job.owner, 'loop-guard task stopped');
      if (result === 'already-finished') return false;
      // kill() may synchronously publish a terminal event. Never overwrite it.
      if (!TERMINAL_JOBS.has(job.status) && !job.uncertainSettlement) job.status = 'stopping';
      return true;
    } catch { if (!isFinished(job)) job.status = 'unknown'; return false; }
  }
}
