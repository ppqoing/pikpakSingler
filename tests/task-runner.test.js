import test from 'node:test';
import assert from 'node:assert/strict';

import { createTaskRunner } from '../background/task-runner.js';
import { classifyRetry } from '../core/retry-policy.js';
import { apiError } from './helpers/pikpak-fixtures.js';

const NOW = 1_700_000_000_000;

function createHarness({ jobs: initialJobs, processScan, processTrash, now = NOW } = {}) {
  const jobs = new Map((initialJobs || [{ id: 'scan-job', type: 'scan', status: 'pending', attempt: 0 }])
    .map(job => [job.id, { ...job }]));
  const events = [];
  const scheduled = [];
  let nowMs = now;
  const repo = {
    async getJob(jobId) { return jobs.get(jobId) || null; },
    async updateJob(jobId, patch) {
      const updated = { ...jobs.get(jobId), ...patch, id: jobId };
      jobs.set(jobId, updated);
      events.push(['persist', jobId, { ...patch }]);
      return updated;
    },
    async cancelJob(jobId) { return this.updateJob(jobId, { status: 'cancelled' }); },
    async listResumableJobs() { return [...jobs.values()].filter(job => !['completed', 'cancelled'].includes(job.status)); },
  };
  const alarms = {
    active: new Map(),
    created: [],
    async create(name, info) {
      const record = { name, when: info.when };
      this.active.set(name, record);
      this.created.push(record);
      events.push(['alarm', name, info.when]);
    },
    async clear(name) {
      events.push(['clear-alarm', name]);
      return this.active.delete(name);
    },
  };
  const runner = createTaskRunner({
    repo,
    alarms,
    now: () => nowMs,
    schedule: (callback, delayMs = 0) => {
      callback.delayMs = delayMs;
      scheduled.push(callback);
      events.push(['schedule', delayMs]);
      return scheduled.length;
    },
    classifyRetry,
    processNextScanPage: processScan || (async () => ({ state: 'complete' })),
    processNextTrashBatch: processTrash || (async () => ({ state: 'complete' })),
    client: {},
  });
  return {
    runner,
    repo,
    alarms,
    jobs,
    events,
    scheduled,
    setNow(value) { nowMs = value; },
  };
}

test('限流先持久化 nextRetryAt 再创建 alarm，alarm 后继续同一任务', async () => {
  let calls = 0;
  const harness = createHarness({
    processScan: async () => {
      calls += 1;
      if (calls === 1) throw apiError(429, { retryAfterMs: 5_000 });
      return { state: 'complete' };
    },
  });

  await harness.runner.pump('scan-job');

  assert.equal(harness.jobs.get('scan-job').nextRetryAt, NOW + 5_000);
  assert.equal(harness.jobs.get('scan-job').attempt, 1);
  assert.deepEqual(harness.alarms.active.get('pikpak-job:scan-job'), {
    name: 'pikpak-job:scan-job',
    when: NOW + 5_000,
  });
  const retryPersist = harness.events.findIndex(event => event[0] === 'persist' && event[2].status === 'retry-wait');
  const retryAlarm = harness.events.findIndex(event => event[0] === 'alarm' && event[2] === NOW + 5_000);
  assert.ok(retryPersist >= 0 && retryPersist < retryAlarm);

  harness.setNow(NOW + 5_000);
  await harness.runner.handleAlarm({ name: 'pikpak-job:scan-job' });
  assert.equal(calls, 2);
  assert.equal(harness.jobs.get('scan-job').status, 'completed');
});

test('同一进程重复 pump 不会并发处理同一 job', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started;
  const startedGate = new Promise(resolve => { started = resolve; });
  let calls = 0;
  const harness = createHarness({
    processScan: async () => { calls += 1; started(); await gate; return { state: 'complete' }; },
  });

  const first = harness.runner.pump('scan-job');
  await startedGate;
  const second = await harness.runner.pump('scan-job');
  assert.deepEqual(second, { state: 'already-running' });
  assert.equal(calls, 1);
  release();
  await first;
});

test('watchdog alarm 创建期间取消会在发 API 前复查终态并清除迟到 alarm', async () => {
  let releaseAlarm;
  let alarmStarted;
  const alarmGate = new Promise(resolve => { releaseAlarm = resolve; });
  const alarmStartedGate = new Promise(resolve => { alarmStarted = resolve; });
  let apiCalls = 0;
  const harness = createHarness({
    processScan: async () => { apiCalls += 1; return { state: 'complete' }; },
  });
  harness.alarms.create = async function create(name, info) {
    alarmStarted();
    await alarmGate;
    const record = { name, when: info.when };
    this.active.set(name, record);
    this.created.push(record);
    harness.events.push(['alarm', name, info.when]);
  };

  const pumping = harness.runner.pump('scan-job');
  await alarmStartedGate;
  await harness.runner.cancel('scan-job');
  releaseAlarm();

  assert.deepEqual(await pumping, { state: 'cancelled' });
  assert.equal(apiCalls, 0);
  assert.equal(harness.alarms.active.size, 0);
});

test('running job 的 one-shot alarm 被消费时重新持久化并布防 30 秒 watchdog', async () => {
  let releaseRequest;
  let requestStarted;
  const requestGate = new Promise(resolve => { releaseRequest = resolve; });
  const requestStartedGate = new Promise(resolve => { requestStarted = resolve; });
  let apiCalls = 0;
  const harness = createHarness({
    processScan: async () => {
      apiCalls += 1;
      requestStarted();
      await requestGate;
      return { state: 'complete' };
    },
  });

  const pumping = harness.runner.pump('scan-job');
  await requestStartedGate;
  harness.setNow(NOW + 30_000);
  const before = harness.alarms.created.length;

  assert.deepEqual(
    await harness.runner.handleAlarm({ name: 'pikpak-job:scan-job' }),
    { state: 'already-running' },
  );
  assert.equal(harness.alarms.created.length, before + 1);
  assert.deepEqual(harness.alarms.created.at(-1), {
    name: 'pikpak-job:scan-job',
    when: NOW + 60_000,
  });
  assert.equal(harness.jobs.get('scan-job').watchdogAt, NOW + 60_000);
  assert.equal(apiCalls, 1);

  releaseRequest();
  await pumping;
});

test('每页成功后零延迟调度下一页并刷新 30 秒 watchdog', async () => {
  let calls = 0;
  const harness = createHarness({
    processScan: async () => ({ state: ++calls === 1 ? 'continue' : 'complete' }),
  });

  await harness.runner.pump('scan-job');
  assert.equal(harness.scheduled.length, 1);
  assert.ok(harness.alarms.created.some(alarm => alarm.when === NOW + 30_000));
  await harness.scheduled.shift()();
  assert.equal(calls, 2);
  assert.equal(harness.jobs.get('scan-job').status, 'completed');
});

test('取消中的请求结束后不再发出下一页请求', async () => {
  let release;
  let started;
  const startedGate = new Promise(resolve => { started = resolve; });
  const requestGate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const harness = createHarness({
    processScan: async () => {
      calls += 1;
      started();
      await requestGate;
      return { state: 'continue' };
    },
  });

  const pumping = harness.runner.pump('scan-job');
  await startedGate;
  await harness.runner.cancel('scan-job');
  release();
  await pumping;

  assert.equal(harness.jobs.get('scan-job').status, 'cancelled');
  assert.equal(harness.scheduled.length, 0);
  assert.equal(calls, 1);
  await harness.runner.pump('scan-job');
  assert.equal(calls, 1);
});

test('无限次 retry 的 attempt 持续增长且不设固定上限', async () => {
  let calls = 0;
  const harness = createHarness({
    processScan: async () => { calls += 1; throw apiError(503); },
  });

  await harness.runner.pump('scan-job');
  for (let attempt = 1; attempt < 8; attempt += 1) {
    const retryAt = harness.jobs.get('scan-job').nextRetryAt;
    harness.setNow(retryAt);
    await harness.runner.handleAlarm({ name: 'pikpak-job:scan-job' });
  }

  assert.equal(calls, 8);
  assert.equal(harness.jobs.get('scan-job').attempt, 8);
  assert.equal(harness.jobs.get('scan-job').status, 'retry-wait');
});

test('短 retry 同时持久化 alarm 兜底和精确进程内唤醒，30 秒起只保留 alarm', async () => {
  for (const [attempt, delayMs] of [[0, 5_000], [1, 15_000], [2, 30_000]]) {
    const harness = createHarness({
      jobs: [{ id: 'scan-job', type: 'scan', status: 'pending', attempt }],
      processScan: async () => { throw apiError(503); },
    });

    await harness.runner.pump('scan-job');

    const retryPersist = harness.events.findIndex(event => (
      event[0] === 'persist' && event[2].status === 'retry-wait'
    ));
    const retryAlarm = harness.events.findIndex((event, index) => (
      index > retryPersist && event[0] === 'alarm' && event[2] === NOW + delayMs
    ));
    const retrySchedule = harness.events.findIndex(event => (
      event[0] === 'schedule' && event[1] === delayMs
    ));
    assert.ok(retryPersist >= 0 && retryPersist < retryAlarm);
    assert.equal(harness.jobs.get('scan-job').attempt, attempt + 1);
    assert.deepEqual(harness.alarms.created.at(-1), {
      name: 'pikpak-job:scan-job',
      when: NOW + delayMs,
    });

    if (delayMs < 30_000) {
      assert.ok(retryAlarm < retrySchedule);
      assert.equal(harness.scheduled.length, 1);
      assert.equal(harness.scheduled[0].delayMs, delayMs);
    } else {
      assert.equal(retrySchedule, -1);
      assert.equal(harness.scheduled.length, 0);
    }
  }
});

test('401 和 captcha 暂停认证且不保留循环 alarm，终端错误进入 failed', async () => {
  for (const kind of ['auth', 'captcha']) {
    const harness = createHarness({ processScan: async () => { throw apiError(401, { kind }); } });
    await harness.runner.pump('scan-job');
    assert.equal(harness.jobs.get('scan-job').status, 'paused-auth');
    assert.equal(harness.alarms.active.size, 0);
  }

  const terminal = createHarness({ processScan: async () => { throw apiError(400); } });
  await terminal.runner.pump('scan-job');
  assert.equal(terminal.jobs.get('scan-job').status, 'failed');
  assert.equal(terminal.alarms.active.size, 0);
});

test('新 token 将 auth 和 captcha 暂停任务原子改回 pending、清错后再唤醒', async () => {
  const calls = [];
  const harness = createHarness({
    jobs: [
      { id: 'auth-paused', type: 'scan', status: 'paused-auth', lastError: 'auth', nextRetryAt: 123 },
      { id: 'captcha-paused', type: 'trash', status: 'paused-auth', lastError: 'captcha', watchdogAt: 456 },
      { id: 'failed', type: 'scan', status: 'failed', lastError: 'terminal' },
    ],
    processScan: async () => { calls.push('scan'); return { state: 'complete' }; },
    processTrash: async () => { calls.push('trash'); return { state: 'complete' }; },
  });

  assert.equal(typeof harness.runner.resumePausedAuth, 'function');
  await harness.runner.resumePausedAuth();

  assert.deepEqual(harness.jobs.get('auth-paused'), {
    id: 'auth-paused',
    type: 'scan',
    status: 'pending',
    lastError: null,
    nextRetryAt: null,
    watchdogAt: null,
  });
  assert.deepEqual(harness.jobs.get('captcha-paused'), {
    id: 'captcha-paused',
    type: 'trash',
    status: 'pending',
    lastError: null,
    nextRetryAt: null,
    watchdogAt: null,
  });
  assert.equal(harness.jobs.get('failed').status, 'failed');
  assert.equal(calls.length, 0);
  assert.equal(harness.scheduled.length, 2);

  while (harness.scheduled.length) await harness.scheduled.shift()();
  assert.deepEqual(calls.toSorted(), ['scan', 'trash']);
});

test('取消和 terminal failed 都先持久化终态再清 alarm', async () => {
  const cancelled = createHarness();
  await cancelled.runner.cancel('scan-job');
  const cancelPersist = cancelled.events.findIndex(event => (
    event[0] === 'persist' && event[2].status === 'cancelled'
  ));
  const cancelClear = cancelled.events.findIndex(event => event[0] === 'clear-alarm');
  assert.ok(cancelPersist >= 0 && cancelPersist < cancelClear);

  const failed = createHarness({ processScan: async () => { throw apiError(400); } });
  await failed.runner.pump('scan-job');
  const failedPersist = failed.events.findIndex(event => (
    event[0] === 'persist' && event[2].status === 'failed'
  ));
  const failedClear = failed.events.findIndex(event => event[0] === 'clear-alarm');
  assert.ok(failedPersist >= 0 && failedPersist < failedClear);
});

test('按 job.type 分派且恢复 running、pending、到期 retry，并保留未来 retry alarm', async () => {
  const calls = [];
  const harness = createHarness({
    jobs: [
      { id: 'scan-running', type: 'scan', status: 'running' },
      { id: 'trash-pending', type: 'trash', status: 'pending' },
      { id: 'retry-due', type: 'scan', status: 'retry-wait', nextRetryAt: NOW - 1 },
      { id: 'retry-future', type: 'trash', status: 'retry-wait', nextRetryAt: NOW + 5_000 },
      { id: 'paused', type: 'scan', status: 'paused-auth' },
      { id: 'failed', type: 'scan', status: 'failed' },
    ],
    processScan: async ({ scanId }) => { calls.push(['scan', scanId]); return { state: 'complete' }; },
    processTrash: async ({ jobId }) => { calls.push(['trash', jobId]); return { state: 'complete' }; },
  });

  await harness.runner.recover();
  assert.equal(harness.scheduled.length, 3);
  while (harness.scheduled.length) await harness.scheduled.shift()();

  assert.deepEqual(calls.toSorted(), [
    ['scan', 'retry-due'],
    ['scan', 'scan-running'],
    ['trash', 'trash-pending'],
  ].toSorted());
  assert.deepEqual(harness.alarms.active.get('pikpak-job:retry-future'), {
    name: 'pikpak-job:retry-future',
    when: NOW + 5_000,
  });
  assert.equal(harness.jobs.get('paused').status, 'paused-auth');
  assert.equal(harness.jobs.get('failed').status, 'failed');
});
