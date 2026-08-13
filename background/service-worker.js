import { createPikPakClient } from '../api/pikpak-client.js';
import { createAuthStore } from '../auth/auth-store.js';
import { classifyRetry } from '../core/retry-policy.js';
import { createDiagnosticLogger } from '../diagnostics/diagnostic-logger.js';
import { openDedupDatabase } from '../storage/db.js';
import { createDedupRepository } from '../storage/dedup-repository.js';
import { createDiagnosticLogRepository } from '../storage/diagnostic-log-repository.js';
import { startNewScan, processNextScanPage } from '../tasks/scan-task.js';
import { createTrashJobFromSelection, processNextTrashBatch } from '../tasks/trash-task.js';
import { createMessageRouter, toPublicError } from './message-router.js';
import { createTaskRunner } from './task-runner.js';

const DASHBOARD_STATE_KEY = 'pikpakDashboardState';

export function installServiceWorker(chromeApi, loadServices = createServiceLoader(chromeApi)) {
  chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
    loadServices()
      .then(({ router }) => router.route(message, sender))
      .then(sendResponse, error => sendResponse(toPublicError(error)));
    return true;
  });

  chromeApi.alarms.onAlarm.addListener(async alarm => {
    const { runner } = await loadServices();
    await runner.handleAlarm(alarm);
  });

  chromeApi.runtime.onStartup.addListener(async () => {
    const { runner } = await loadServices();
    await runner.recover();
  });

  chromeApi.runtime.onInstalled.addListener(async () => {
    const { runner } = await loadServices();
    await runner.recover();
  });

  chromeApi.action.onClicked.addListener(async () => {
    await chromeApi.tabs.create({
      url: chromeApi.runtime.getURL('dashboard/index.html'),
    });
    const { runner } = await loadServices();
    await runner.recover();
  });
}

function createServiceLoader(chromeApi) {
  let servicesPromise;
  return () => {
    servicesPromise ||= createServices(chromeApi);
    return servicesPromise;
  };
}

async function createServices(chromeApi) {
  const db = await openDedupDatabase();
  const repo = createDedupRepository(db);
  const diagnosticRepository = createDiagnosticLogRepository(db);
  const diagnostics = createDiagnosticLogger({
    repository: diagnosticRepository,
    downloads: chromeApi.downloads,
    getVersion: () => chromeApi.runtime.getManifest().version,
  });
  const authStore = createAuthStore(chromeApi);
  const client = createPikPakClient({ authStore });
  const settings = createSettingsStore(chromeApi);
  const runner = createTaskRunner({
    repo,
    client,
    alarms: chromeApi.alarms,
    processNextScanPage,
    processNextTrashBatch,
    classifyRetry,
    diagnostics,
  });
  const router = createMessageRouter({
    repo,
    runner,
    authStore,
    settings,
    startNewScan,
    createTrashJobFromSelection,
    diagnostics,
    openLogin: () => chromeApi.tabs.create({ url: 'https://mypikpak.com/' }),
    createId: prefix => `${prefix}-${createUuid()}`,
  });
  return { db, repo, diagnosticRepository, diagnostics, authStore, client, settings, runner, router };
}

function createSettingsStore(chromeApi) {
  return {
    async get() {
      const stored = await chromeApi.storage.local.get(DASHBOARD_STATE_KEY);
      return { sortDirection: 'asc', ...(stored[DASHBOARD_STATE_KEY] || {}) };
    },
    async set(patch) {
      const current = await this.get();
      const next = { ...current, ...patch };
      await chromeApi.storage.local.set({ [DASHBOARD_STATE_KEY]: next });
      return next;
    },
  };
}

function createUuid() {
  return globalThis.crypto?.randomUUID?.()
    || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

if (globalThis.chrome?.runtime?.onMessage) {
  installServiceWorker(globalThis.chrome);
}
