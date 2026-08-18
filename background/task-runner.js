import { redactApiMessage } from '../api/errors.js';

const ALARM_PREFIX = 'pikpak-job:';
const WATCHDOG_MS = 30_000;
const WAKE_ALARM_MS = 1_000;
const TERMINAL_STATUS = new Set(['completed', 'cancelled', 'failed', 'paused-auth']);
const NULL_DIAGNOSTICS = Object.freeze({
  async record() {},
  async exportLogs() {},
});

async function safeDiagnostic(action) {
  try {
    return await action();
  } catch {
    console.warn('PikPak diagnostic logging failed');
    return null;
  }
}

export function createTaskRunner({
  repo,
  client,
  alarms,
  processNextScanPage,
  processNextTrashBatch,
  classifyRetry,
  diagnostics = NULL_DIAGNOSTICS,
  now = Date.now,
  schedule = callback => setTimeout(callback, 0),
}) {
  const taskDiagnostics = {
    record: diagnostics?.record || NULL_DIAGNOSTICS.record,
    exportLogs: diagnostics?.exportLogs || NULL_DIAGNOSTICS.exportLogs,
  };
  const running = new Set();
  const pendingWake = new Set();

  return { pump, wake, cancel, recover, resumePausedAuth, handleAlarm };

  async function pump(jobId) {
    if (running.has(jobId)) return { state: 'already-running' };
    running.add(jobId);
    try {
      let job = await repo.getJob(jobId);
      if (!job) return { state: 'missing' };
      if (TERMINAL_STATUS.has(job.status)) return { state: job.status };

      const nowMs = Number(now());
      if (job.status === 'retry-wait' && Number(job.nextRetryAt) > nowMs) {
        await createAlarm(jobId, Number(job.nextRetryAt));
        return { state: 'retry-wait' };
      }

      const watchdogAt = nowMs + WATCHDOG_MS;
      job = await repo.updateJob(jobId, { status: 'running', watchdogAt });
      await createAlarm(jobId, watchdogAt);
      job = await repo.getJob(jobId);
      if (job?.status === 'cancelled') {
        await clearAlarm(jobId);
        return { state: 'cancelled' };
      }

      let result;
      try {
        result = await processOne(job);
      } catch (error) {
        const current = await repo.getJob(jobId);
        if (current?.status === 'cancelled') {
          await clearAlarm(jobId);
          return { state: 'cancelled' };
        }
        return handleFailure(current || job, error);
      }

      const current = await repo.getJob(jobId);
      if (current?.status === 'cancelled') {
        await clearAlarm(jobId);
        return { state: 'cancelled' };
      }
      if (result?.state === 'continue') {
        await repo.updateJob(jobId, {
          status: 'running',
          attempt: 0,
          nextRetryAt: null,
          lastError: null,
        });
        await wake(jobId);
        return { state: 'continue' };
      }
      const status = result?.state === 'cancelled' ? 'cancelled' : 'completed';
      await repo.updateJob(jobId, {
        status,
        attempt: 0,
        nextRetryAt: null,
        watchdogAt: null,
        lastError: null,
      });
      await clearAlarm(jobId);
      await recordTaskEvent(job, `task-${status}`);
      return { state: status };
    } finally {
      running.delete(jobId);
    }
  }

  async function wake(jobId) {
    if (pendingWake.has(jobId)) return { state: 'already-scheduled' };
    pendingWake.add(jobId);
    try {
      await createAlarm(jobId, Number(now()) + WAKE_ALARM_MS);
      schedule(() => {
        pendingWake.delete(jobId);
        return pump(jobId);
      }, 0);
      return { state: 'scheduled' };
    } catch (error) {
      pendingWake.delete(jobId);
      throw error;
    }
  }

  async function cancel(jobId) {
    const job = await repo.getJob(jobId);
    if (!job || ['completed', 'cancelled'].includes(job.status)) return job || null;
    const cancelled = await repo.cancelJob(jobId);
    await clearAlarm(jobId);
    await recordTaskEvent(cancelled || job, 'task-cancelled');
    return cancelled;
  }

  async function recover() {
    for (const job of await repo.listResumableJobs()) {
      if (job.status === 'retry-wait' && Number(job.nextRetryAt) > Number(now())) {
        await createAlarm(job.id, Number(job.nextRetryAt));
      } else if (['pending', 'running', 'retry-wait'].includes(job.status)) {
        await wake(job.id);
      }
    }
  }

  async function resumePausedAuth() {
    for (const listed of await repo.listResumableJobs()) {
      const job = await repo.getJob(listed.id);
      if (job?.status !== 'paused-auth') continue;
      await repo.updateJob(job.id, {
        status: 'pending',
        nextRetryAt: null,
        watchdogAt: null,
        lastError: null,
      });
      await wake(job.id);
    }
  }

  async function handleAlarm(alarm) {
    const name = String(alarm?.name || '');
    if (!name.startsWith(ALARM_PREFIX)) return { state: 'ignored' };
    const jobId = name.slice(ALARM_PREFIX.length);
    if (running.has(jobId)) {
      const job = await repo.getJob(jobId);
      if (job?.status === 'cancelled') {
        await clearAlarm(jobId);
        return { state: 'cancelled' };
      }
      const watchdogAt = Number(now()) + WATCHDOG_MS;
      await repo.updateJob(jobId, { watchdogAt });
      await createAlarm(jobId, watchdogAt);
      return { state: 'already-running' };
    }
    return pump(jobId);
  }

  function processOne(job) {
    if (job.type === 'scan') {
      return processNextScanPage({ repo, client, scanId: job.scanId || job.id });
    }
    if (job.type === 'trash') {
      return processNextTrashBatch({ repo, client, jobId: job.id });
    }
    throw Object.assign(new Error('未知任务类型'), { reason: 'unknown-job-type' });
  }

  async function handleFailure(job, error) {
    const attempt = Math.max(0, Number(job.attempt) || 0);
    const decision = classifyRetry(error, { attempt, nowMs: Number(now()) });
    const lastError = redactApiMessage(decision.reason || error?.reason || error?.message || 'task-error');

    if (decision.kind === 'retry') {
      await repo.updateJob(job.id, {
        status: 'retry-wait',
        attempt: attempt + 1,
        nextRetryAt: decision.nextRetryAt,
        watchdogAt: null,
        lastError,
      });
      await createAlarm(job.id, decision.nextRetryAt);
      if (decision.delayMs < WATCHDOG_MS) {
        schedule(() => pump(job.id), decision.delayMs);
      }
      await recordFailureEvent(job, error, decision, attempt + 1);
      return { state: 'retry-wait' };
    }

    const status = decision.kind === 'pause-auth' ? 'paused-auth' : 'failed';
    await repo.updateJob(job.id, {
      status,
      nextRetryAt: null,
      watchdogAt: null,
      lastError,
    });
    await clearAlarm(job.id);
    await recordFailureEvent(job, error, decision, attempt);
    if (status === 'failed') {
      await safeDiagnostic(() => taskDiagnostics.exportLogs({
        jobId: job.id,
        taskType: job.type,
        automatic: true,
      }));
    }
    return { state: status };
  }

  function recordTaskEvent(job, event) {
    return safeDiagnostic(() => taskDiagnostics.record(compactEvent({
      level: 'info',
      event,
      jobId: job.id,
      scanId: job.type === 'scan' ? (job.scanId || job.id) : undefined,
      taskType: job.type,
    })));
  }

  function recordFailureEvent(job, error, decision, attempt) {
    const context = error?.diagnosticContext || {};
    return safeDiagnostic(() => taskDiagnostics.record(compactEvent({
      level: decision.kind === 'terminal' ? 'error' : 'warn',
      event: decision.kind === 'retry'
        ? 'task-retry'
        : decision.kind === 'pause-auth'
          ? 'task-paused-auth'
          : 'task-failed',
      jobId: job.id,
      scanId: context.scanId || (job.type === 'scan' ? (job.scanId || job.id) : undefined),
      taskType: job.type,
      status: error?.status,
      kind: error?.kind,
      reason: decision.reason || error?.reason,
      apiCode: error?.apiCode,
      operation: error?.operation,
      folderId: context.folderId,
      folderPath: context.folderPath,
      hasPageToken: context.hasPageToken,
      attempt,
      decision: decision.kind,
      nextRetryAt: decision.nextRetryAt,
    })));
  }

  function createAlarm(jobId, when) {
    return Promise.resolve(alarms.create(`${ALARM_PREFIX}${jobId}`, { when }));
  }

  function clearAlarm(jobId) {
    return Promise.resolve(alarms.clear(`${ALARM_PREFIX}${jobId}`));
  }
}

function compactEvent(event) {
  return Object.fromEntries(Object.entries(event).filter(([, value]) => value !== undefined));
}
