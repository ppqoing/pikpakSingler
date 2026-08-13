import test from 'node:test';
import assert from 'node:assert/strict';
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';

import { createMessageRouter, toPublicError } from '../background/message-router.js';
import { installServiceWorker } from '../background/service-worker.js';

const COMPLETE_AUTH = Object.freeze({
  sessionId: 'session-1',
  accessToken: 'access',
  refreshToken: 'refresh',
  userId: 'user',
  clientId: 'client',
  deviceId: 'device',
  accessExpiresAt: 1_800_000_000_000,
});

function createHarness(overrides = {}) {
  const calls = [];
  const jobs = [];
  let auth = null;
  let sequence = 0;
  const repo = {
    async listResumableJobs() { return jobs.filter(job => !['completed', 'cancelled'].includes(job.status)); },
    async createTrashJob(job) {
      const stored = { candidateCount: job.type === 'scan' ? 0 : 2, ...job };
      jobs.push(stored);
      calls.push(['create-job', stored]);
      return stored;
    },
    async getScan(scanId) { return { id: scanId, status: 'scanning' }; },
    async getJob(jobId) { return jobs.find(job => job.id === jobId) || null; },
    async replaceSelection(...args) { calls.push(['replace-selection', ...args]); return { selectedCount: 2, selectedBytes: 30 }; },
    async clearSelection(scanId) { calls.push(['clear-selection', scanId]); return { selectedCount: 0, selectedBytes: 0 }; },
    async setManualSelection(...args) { calls.push(['manual-selection', ...args]); },
    async listGroupsPage(query) { calls.push(['list-groups', query]); return { groups: [], nextCursor: null }; },
    async getSelectionSummary(scanId) { calls.push(['selection-summary', scanId]); return { selectedCount: 2, selectedBytes: 30 }; },
    ...overrides.repo,
  };
  if (typeof overrides.requeueFailedTrash === 'function') {
    repo.requeueFailedTrash = async jobId => {
      calls.push(['requeue-failed', jobId]);
      return overrides.requeueFailedTrash(jobId);
    };
  }
  const runner = {
    async wake(jobId) { calls.push(['wake', jobId]); },
    async cancel(jobId) {
      calls.push(['cancel', jobId]);
      const job = jobs.find(item => item.id === jobId);
      if (job) job.status = 'cancelled';
    },
    async recover() { calls.push(['recover']); },
    async resumePausedAuth() { calls.push(['resume-paused-auth']); },
    ...overrides.runner,
  };
  const authStore = {
    async get() { return auth; },
    async save(snapshot) { auth = snapshot; calls.push(['save-auth', snapshot]); },
    async saveIssue(issue) { calls.push(['save-auth-issue', issue]); },
    async clear() { auth = null; calls.push(['clear-auth']); },
  };
  const settings = {
    value: { activeScanId: 'scan-current', sortDirection: 'asc' },
    async get() { return { ...this.value }; },
    async set(patch) { Object.assign(this.value, patch); calls.push(['settings', patch]); return { ...this.value }; },
  };
  const diagnostics = {
    async exportLogs(input) {
      calls.push(['export-logs', input]);
      return {
        downloadId: 7,
        filename: 'PikPak-Deduplicator/logs/test.ndjson',
        count: 3,
      };
    },
    ...overrides.diagnostics,
  };
  const router = createMessageRouter({
    repo,
    runner,
    authStore,
    settings,
    now: () => 1_700_000_000_000,
    createId: prefix => `${prefix}-${++sequence}`,
    startNewScan: async input => { calls.push(['start-scan', input.scanId]); return { id: input.scanId }; },
    createTrashJobFromSelection: async input => repo.createTrashJob({
      id: input.jobId,
      scanId: input.scanId,
      type: 'trash',
      status: 'pending',
    }),
    diagnostics,
    openLogin: async () => { calls.push(['open-login']); },
  });
  return { router, repo, runner, authStore, settings, jobs, calls };
}

test('EXPORT_DIAGNOSTIC_LOGS 只导出当前任务日志', async () => {
  const { router, calls } = createHarness();

  const result = await router.route({ type: 'EXPORT_DIAGNOSTIC_LOGS' });

  assert.deepEqual(result, {
    ok: true,
    downloadId: 7,
    filename: 'PikPak-Deduplicator/logs/test.ndjson',
    count: 3,
  });
  assert.deepEqual(calls.at(-1), [
    'export-logs',
    { jobId: 'scan-current', taskType: 'scan', automatic: false },
  ]);
});

test('固定白名单拒绝未知消息且 token 消息只接受 mypikpak.com 来源', async () => {
  const { router, calls } = createHarness();

  assert.deepEqual(await router.route({ type: 'PERMANENT_DELETE' }, {}), {
    ok: false,
    code: 'unknown-message',
  });
  assert.deepEqual(
    await router.route({ type: 'TOKEN_SYNC', snapshot: { accessToken: 'secret' } }, { url: 'https://evil.example/' }),
    { ok: false, code: 'forbidden-sender' },
  );
  assert.deepEqual(
    await router.route({ type: 'TOKEN_SYNC_ISSUE', issue: { reason: 'captcha' } }, { url: 'https://sub.mypikpak.com/' }),
    { ok: false, code: 'forbidden-sender' },
  );
  assert.equal(calls.length, 0);

  assert.deepEqual(
    await router.route({ type: 'TOKEN_SYNC', snapshot: COMPLETE_AUTH }, { url: 'https://mypikpak.com/drive' }),
    { ok: true },
  );
  assert.deepEqual(
    await router.route({ type: 'TOKEN_SYNC_ISSUE', issue: { reason: 'captcha' } }, { url: 'https://mypikpak.com/' }),
    { ok: true },
  );
  assert.deepEqual(calls.slice(-3), [
    ['save-auth', COMPLETE_AUTH],
    ['resume-paused-auth'],
    ['save-auth-issue', { reason: 'captcha' }],
  ]);
});

test('TOKEN_SYNC 先保存新凭证再恢复 paused-auth，captcha issue 本身不恢复任务', async () => {
  const { router, calls } = createHarness();

  await router.route(
    { type: 'TOKEN_SYNC_ISSUE', issue: { reason: 'captcha' } },
    { url: 'https://mypikpak.com/' },
  );
  assert.equal(calls.some(call => call[0] === 'resume-paused-auth'), false);

  await router.route(
    { type: 'TOKEN_SYNC', snapshot: { ...COMPLETE_AUTH, captchaToken: 'new-captcha-context' } },
    { url: 'https://mypikpak.com/' },
  );
  assert.deepEqual(calls.slice(-2).map(call => call[0]), ['save-auth', 'resume-paused-auth']);
});

test('不完整登录态不恢复任务且 GET_STATE 不再误报已同步', async () => {
  const { router, authStore, calls } = createHarness();
  const incomplete = {
    accessToken: 'access',
    refreshToken: 'refresh',
    userId: 'user',
    clientId: 'client',
    deviceId: '',
    accessExpiresAt: 1_800_000_000_000,
  };

  const sync = await router.route(
    { type: 'TOKEN_SYNC', snapshot: incomplete },
    { url: 'https://mypikpak.com/drive' },
  );
  assert.deepEqual(sync, {
    ok: false,
    code: 'incomplete-auth-context',
    diagnostics: { missingFields: ['deviceId'] },
  });
  assert.equal(calls.some(call => call[0] === 'resume-paused-auth'), false);

  await authStore.save(incomplete);
  const state = await router.route({ type: 'GET_STATE' }, {});
  assert.equal(state.authenticated, false);
  assert.deepEqual(state.authMissingFields, ['deviceId']);
});

test('缺少可选字段的有效网页快照保存后恢复认证任务', async () => {
  const { router, calls } = createHarness();
  const snapshot = {
    sessionId: 'pikpak:user::device:credentials_web',
    accessToken: 'access',
    refreshToken: '',
    userId: '',
    clientId: '',
    deviceId: 'device',
    accessExpiresAt: 1_800_000_000_000,
  };

  assert.deepEqual(
    await router.route(
      { type: 'TOKEN_SYNC', snapshot },
      { url: 'https://mypikpak.com/drive' },
    ),
    { ok: true },
  );
  assert.deepEqual(calls.slice(-2), [
    ['save-auth', snapshot],
    ['resume-paused-auth'],
  ]);
});

test('每次 START_SCAN 取消旧 scan 并创建不会走 trash task 的持久 scan job', async () => {
  const { router, jobs, calls } = createHarness();

  const first = await router.route({ type: 'START_SCAN' }, {});
  const second = await router.route({ type: 'START_SCAN' }, {});

  assert.deepEqual(first, { ok: true, scanId: 'scan-1', jobId: 'scan-1' });
  assert.deepEqual(second, { ok: true, scanId: 'scan-2', jobId: 'scan-2' });
  assert.equal(jobs[0].type, 'scan');
  assert.equal(jobs[0].candidateCount, 0);
  assert.equal(jobs[1].type, 'scan');
  assert.equal(jobs[1].candidateCount, 0);
  assert.ok(calls.some(call => call[0] === 'cancel' && call[1] === 'scan-1'));
  assert.deepEqual(calls.filter(call => call[0] === 'wake').map(call => call[1]), ['scan-1', 'scan-2']);
});

test('状态、选择、列表、预览和删除消息都路由到明确能力', async () => {
  const { router, calls } = createHarness({
    requeueFailedTrash: async jobId => ({ id: jobId, status: 'pending' }),
  });

  assert.equal((await router.route({ type: 'GET_STATE', scanId: 'scan-current' }, {})).ok, true);
  assert.deepEqual(await router.route({ type: 'OPEN_LOGIN' }, {}), { ok: true });
  assert.deepEqual(await router.route({ type: 'SET_SORT_DIRECTION', direction: 'desc' }, {}), { ok: true, direction: 'desc' });
  assert.deepEqual(
    await router.route({ type: 'APPLY_SELECTION_STRATEGY', mode: 'non-first' }, {}),
    { ok: true, selection: { selectedCount: 2, selectedBytes: 30 } },
  );
  assert.deepEqual(
    await router.route({ type: 'CLEAR_SELECTION' }, {}),
    { ok: true, selection: { selectedCount: 0, selectedBytes: 0 } },
  );
  assert.deepEqual(await router.route({ type: 'SET_FILE_SELECTION', fileId: 'f1', selected: true }, {}), { ok: true });
  assert.deepEqual(
    await router.route({ type: 'LIST_GROUPS', afterDuplicateKey: 'g0', limit: 10 }, {}),
    { ok: true, groups: [], nextCursor: null },
  );
  assert.deepEqual(
    await router.route({ type: 'GET_DELETE_PREVIEW' }, {}),
    { ok: true, selectedCount: 2, selectedBytes: 30 },
  );
  const trash = await router.route({ type: 'START_TRASH' }, {});
  assert.deepEqual(trash, { ok: true, jobId: 'trash-1' });
  assert.deepEqual(await router.route({ type: 'RETRY_FAILED_TRASH', jobId: 'trash-1' }, {}), { ok: true, jobId: 'trash-1' });
  assert.deepEqual(await router.route({ type: 'CANCEL_JOB', jobId: 'trash-1' }, {}), { ok: true });
  assert.deepEqual(await router.route({ type: 'CLEAR_AUTH' }, {}), { ok: true });

  assert.ok(calls.some(call => call[0] === 'recover'));
  assert.ok(calls.some(call => call[0] === 'replace-selection' && call[1] === 'scan-current' && call[2] === 'non-first' && call[3] === 'desc'));
  assert.ok(calls.some(call => call[0] === 'clear-selection' && call[1] === 'scan-current'));
  assert.ok(calls.some(call => call[0] === 'manual-selection' && call[2] === 'f1' && call[3] === true));
  assert.ok(calls.some(call => call[0] === 'requeue-failed' && call[1] === 'trash-1'));
});

test('缺少失败重排能力时 RETRY_FAILED_TRASH 明确返回 unsupported', async () => {
  const { router } = createHarness();
  assert.deepEqual(await router.route({ type: 'RETRY_FAILED_TRASH', jobId: 'trash-1' }, {}), {
    ok: false,
    code: 'unsupported',
  });
});

test('公开错误仅保留脱敏 code、message 和安全 diagnostics', () => {
  const error = Object.assign(new Error('Authorization: Bearer top-secret access_token=abc'), {
    code: 'api-error',
    diagnostics: {
      status: 429,
      retryAt: 1_700_000_005_000,
      refreshToken: 'refresh-secret',
      nested: { deviceId: 'device-secret', detail: 'ordinary' },
    },
    response: { body: 'must not escape' },
  });

  const result = toPublicError(error);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'api-error');
  assert.doesNotMatch(JSON.stringify(result), /top-secret|abc|refresh-secret|device-secret|must not escape/);
  assert.deepEqual(result.diagnostics, {
    status: 429,
    retryAt: 1_700_000_005_000,
    nested: { detail: 'ordinary' },
  });
});

test('GET_STATE 只返回公开字段，不透传仓储中的未知凭证字段', async () => {
  const opaqueSecret = 'opaque-credential-value-123';
  const { router } = createHarness({
    repo: {
      async getScan(scanId) {
        return {
          id: scanId,
          status: 'scanning',
          fileCount: 12,
          credentialBundle: opaqueSecret,
          rawPayload: { harmlessName: opaqueSecret },
        };
      },
      async getJob(jobId) {
        return {
          id: jobId,
          scanId: 'scan-current',
          type: 'scan',
          status: 'retry-wait',
          skippedCount: 7,
          nextRetryAt: 1_700_000_005_000,
          opaqueAuth: opaqueSecret,
          requestContext: { harmlessName: opaqueSecret },
        };
      },
    },
  });

  const state = await router.route({ type: 'GET_STATE', scanId: 'scan-current' }, {});
  assert.deepEqual(state.scan, { id: 'scan-current', status: 'scanning', fileCount: 12 });
  assert.deepEqual(state.job, {
    id: 'scan-current',
    scanId: 'scan-current',
    type: 'scan',
    status: 'retry-wait',
    skippedCount: 7,
    nextRetryAt: 1_700_000_005_000,
  });
  assert.doesNotMatch(JSON.stringify(state), new RegExp(opaqueSecret));
});

test('service worker 注册消息和恢复事件，点击管理页会重新唤醒任务', async () => {
  const makeEvent = () => {
    const listeners = [];
    return {
      listeners,
      addListener(listener) { listeners.push(listener); },
      async fire(...args) { return Promise.all(listeners.map(listener => listener(...args))); },
    };
  };
  const chromeApi = {
    runtime: {
      onMessage: makeEvent(),
      onStartup: makeEvent(),
      onInstalled: makeEvent(),
      getURL: path => `chrome-extension://id/${path}`,
    },
    alarms: { onAlarm: makeEvent() },
    action: { onClicked: makeEvent() },
    tabs: {
      created: [],
      async create(options) { this.created.push(options); },
    },
  };
  const calls = [];
  const services = {
    router: {
      async route(message) {
        calls.push(['route', message.type]);
        if (message.type === 'CLEAR_AUTH') {
          throw new Error('Authorization: Bearer top-secret');
        }
        return { ok: true };
      },
    },
    runner: {
      async recover() { calls.push(['recover']); },
      async handleAlarm(alarm) { calls.push(['alarm', alarm.name]); },
    },
  };

  installServiceWorker(chromeApi, async () => services);
  assert.equal(chromeApi.runtime.onMessage.listeners.length, 1);
  assert.equal(chromeApi.runtime.onStartup.listeners.length, 1);
  assert.equal(chromeApi.runtime.onInstalled.listeners.length, 1);
  assert.equal(chromeApi.alarms.onAlarm.listeners.length, 1);
  assert.equal(chromeApi.action.onClicked.listeners.length, 1);

  await chromeApi.runtime.onStartup.fire();
  await chromeApi.runtime.onInstalled.fire();
  await chromeApi.alarms.onAlarm.fire({ name: 'pikpak-job:scan-1' });
  await chromeApi.action.onClicked.fire();
  assert.deepEqual(chromeApi.tabs.created, [{ url: 'chrome-extension://id/dashboard/index.html' }]);
  assert.equal(calls.filter(call => call[0] === 'recover').length, 3);

  let response;
  const keepChannel = chromeApi.runtime.onMessage.listeners[0](
    { type: 'GET_STATE' },
    {},
    value => { response = value; },
  );
  assert.equal(keepChannel, true);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(response, { ok: true });

  chromeApi.runtime.onMessage.listeners[0](
    { type: 'CLEAR_AUTH' },
    {},
    value => { response = value; },
  );
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(response.ok, false);
  assert.doesNotMatch(JSON.stringify(response), /top-secret/);
});

test('service worker 默认 loader 真实装配 auth、仓储、runner 和 router', async () => {
  const previousIndexedDB = globalThis.indexedDB;
  const previousKeyRange = globalThis.IDBKeyRange;
  globalThis.indexedDB = indexedDB;
  globalThis.IDBKeyRange = IDBKeyRange;

  const makeEvent = () => {
    const listeners = [];
    return {
      listeners,
      addListener(listener) { listeners.push(listener); },
    };
  };
  const stored = {};
  const downloads = [];
  const chromeApi = {
    runtime: {
      onMessage: makeEvent(),
      onStartup: makeEvent(),
      onInstalled: makeEvent(),
      getURL: path => `chrome-extension://id/${path}`,
      getManifest: () => ({ version: '1.0.0' }),
    },
    alarms: {
      onAlarm: makeEvent(),
      create() {},
      clear() { return true; },
    },
    action: { onClicked: makeEvent() },
    tabs: { async create() {} },
    downloads: {
      async download(options) {
        downloads.push(options);
        return downloads.length;
      },
    },
    storage: {
      local: {
        async get(key) { return { [key]: stored[key] }; },
        async set(value) { Object.assign(stored, value); },
        async remove(keys) { for (const key of keys) delete stored[key]; },
      },
    },
  };

  try {
    installServiceWorker(chromeApi);
    const send = (message, sender = {}) => new Promise(resolve => {
      const keepChannel = chromeApi.runtime.onMessage.listeners[0](
        message,
        sender,
        resolve,
      );
      assert.equal(keepChannel, true);
    });
    const response = await send({
      type: 'TOKEN_SYNC',
      snapshot: {
        ...COMPLETE_AUTH,
        sessionId: 'pikpak:user:client:device:credentials',
        sourceKey: 'credentials',
      },
    }, { url: 'https://mypikpak.com/drive' });

    assert.deepEqual(response, { ok: true });
    assert.equal(stored.pikpakAuth.deviceId, 'device');
    assert.equal(stored.pikpakAuth.sessionId, 'pikpak:user:client:device:credentials');

    const started = await send({ type: 'START_SCAN' });
    assert.equal(started.ok, true);
    assert.deepEqual(await send({ type: 'CANCEL_JOB', jobId: started.jobId }), { ok: true });
    const exported = await send({ type: 'EXPORT_DIAGNOSTIC_LOGS' });
    assert.equal(exported.ok, true);
    assert.equal(exported.count, 1);
    assert.equal(downloads.length, 1);
    assert.match(downloads[0].filename, /^PikPak-Deduplicator\/logs\/pikpak-scan-/);
  } finally {
    globalThis.indexedDB = previousIndexedDB;
    globalThis.IDBKeyRange = previousKeyRange;
  }
});
