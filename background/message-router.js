import { redactApiMessage } from '../api/errors.js';
import { getMissingAuthFields } from '../auth/auth-store.js';

const TOKEN_MESSAGES = new Set(['TOKEN_SYNC', 'TOKEN_SYNC_ISSUE']);
const ALLOWED_MESSAGES = new Set([
  'GET_STATE',
  'OPEN_LOGIN',
  'TOKEN_SYNC',
  'TOKEN_SYNC_ISSUE',
  'CLEAR_AUTH',
  'START_SCAN',
  'CANCEL_JOB',
  'SET_SORT_DIRECTION',
  'APPLY_SELECTION_STRATEGY',
  'CLEAR_SELECTION',
  'SET_FILE_SELECTION',
  'LIST_GROUPS',
  'GET_DELETE_PREVIEW',
  'START_TRASH',
  'RETRY_FAILED_TRASH',
  'EXPORT_DIAGNOSTIC_LOGS',
]);
const SENSITIVE_KEY = /authorization|cookie|token|secret|device.?id|device.?sign|response|body/i;
const PUBLIC_SCAN_FIELDS = [
  'id',
  'status',
  'fileCount',
  'folderCount',
  'duplicateGroupCount',
  'duplicateFileCount',
  'duplicateBytes',
  'missingChecksumCount',
  'startedAt',
  'finishedAt',
  'cancelRequested',
  'selectionState',
];
const PUBLIC_JOB_FIELDS = [
  'id',
  'scanId',
  'type',
  'status',
  'createdAt',
  'completedAt',
  'processedCount',
  'failedCount',
  'skippedCount',
  'candidateCount',
  'attempt',
  'nextRetryAt',
  'watchdogAt',
  'lastError',
  'stage',
  'phase',
];

export function createMessageRouter({
  repo,
  runner,
  authStore,
  settings,
  startNewScan,
  createTrashJobFromSelection,
  diagnostics,
  openLogin,
  now = Date.now,
  createId = prefix => `${prefix}-${globalThis.crypto.randomUUID()}`,
}) {
  return { route };

  async function route(message, sender = {}) {
    const type = message?.type;
    if (!ALLOWED_MESSAGES.has(type)) return { ok: false, code: 'unknown-message' };
    if (TOKEN_MESSAGES.has(type) && !isAllowedTokenSender(sender?.url)) {
      return { ok: false, code: 'forbidden-sender' };
    }

    switch (type) {
      case 'GET_STATE':
        return getState(message);
      case 'OPEN_LOGIN':
        await openLogin();
        return { ok: true };
      case 'TOKEN_SYNC':
        {
          const snapshot = typeof authStore.prepare === 'function'
            ? await authStore.prepare(message.snapshot)
            : message.snapshot;
          const missingFields = getMissingAuthFields(snapshot);
          if (missingFields.length) {
            return {
              ok: false,
              code: 'incomplete-auth-context',
              diagnostics: { missingFields },
            };
          }
          await authStore.save(snapshot);
        }
        await runner.resumePausedAuth();
        return { ok: true };
      case 'TOKEN_SYNC_ISSUE':
        await authStore.saveIssue(message.issue);
        return { ok: true };
      case 'CLEAR_AUTH':
        await authStore.clear();
        return { ok: true };
      case 'START_SCAN':
        return startScan();
      case 'CANCEL_JOB':
        await runner.cancel(requiredString(message.jobId, 'jobId'));
        return { ok: true };
      case 'SET_SORT_DIRECTION':
        return setSortDirection(message.direction);
      case 'APPLY_SELECTION_STRATEGY':
        return applySelectionStrategy(message);
      case 'CLEAR_SELECTION':
        return clearSelection(message);
      case 'SET_FILE_SELECTION':
        return setFileSelection(message);
      case 'LIST_GROUPS':
        return listGroups(message);
      case 'GET_DELETE_PREVIEW':
        return getDeletePreview(message);
      case 'START_TRASH':
        return startTrash(message);
      case 'RETRY_FAILED_TRASH':
        return retryFailedTrash(message);
      case 'EXPORT_DIAGNOSTIC_LOGS':
        return exportDiagnosticLogs(message);
      default:
        return { ok: false, code: 'unknown-message' };
    }
  }

  async function getState(message) {
    await runner.recover();
    const state = await settings.get();
    const scanId = message.scanId || state.activeScanId;
    const jobId = message.jobId || state.activeJobId || scanId;
    const [auth, scan, job] = await Promise.all([
      authStore.get(),
      scanId ? repo.getScan(scanId) : null,
      jobId ? repo.getJob(jobId) : null,
    ]);
    const authMissingFields = getMissingAuthFields(auth);
    return {
      ok: true,
      authenticated: Boolean(auth) && authMissingFields.length === 0,
      authMissingFields,
      scan: projectPublicValue(scan, PUBLIC_SCAN_FIELDS),
      job: projectPublicValue(job, PUBLIC_JOB_FIELDS),
      sortDirection: state.sortDirection || 'asc',
      activeScanId: scanId || null,
      activeJobId: jobId || null,
    };
  }

  async function startScan() {
    for (const job of await repo.listResumableJobs()) {
      if (job.type === 'scan') await runner.cancel(job.id);
    }

    const scanId = createId('scan');
    const nowMs = Number(now());
    await startNewScan({ repo, scanId, nowMs });
    const job = await repo.createTrashJob({
      id: scanId,
      scanId,
      type: 'scan',
      status: 'pending',
      createdAt: new Date(nowMs).toISOString(),
    });
    if (job.type !== 'scan' || Number(job.candidateCount || 0) !== 0) {
      throw Object.assign(new Error('扫描协调任务创建失败'), { code: 'scan-job-invalid' });
    }
    await settings.set({ activeScanId: scanId, activeJobId: scanId });
    await runner.wake(scanId);
    return { ok: true, scanId, jobId: scanId };
  }

  async function setSortDirection(direction) {
    if (!['asc', 'desc'].includes(direction)) throw invalidArgument('direction');
    await settings.set({ sortDirection: direction });
    return { ok: true, direction };
  }

  async function applySelectionStrategy(message) {
    const state = await settings.get();
    const scanId = requiredString(message.scanId || state.activeScanId, 'scanId');
    const direction = message.direction || state.sortDirection || 'asc';
    const selection = await repo.replaceSelection(scanId, message.mode, direction);
    return { ok: true, selection };
  }

  async function clearSelection(message) {
    const state = await settings.get();
    const scanId = requiredString(message.scanId || state.activeScanId, 'scanId');
    const selection = await repo.clearSelection(scanId);
    return { ok: true, selection };
  }

  async function setFileSelection(message) {
    const state = await settings.get();
    const scanId = requiredString(message.scanId || state.activeScanId, 'scanId');
    await repo.setManualSelection(
      scanId,
      requiredString(message.fileId, 'fileId'),
      Boolean(message.selected),
    );
    return { ok: true };
  }

  async function listGroups(message) {
    const state = await settings.get();
    const scanId = requiredString(message.scanId || state.activeScanId, 'scanId');
    const page = await repo.listGroupsPage({
      scanId,
      afterDuplicateKey: message.afterDuplicateKey,
      limit: message.limit,
    });
    return { ok: true, ...page };
  }

  async function getDeletePreview(message) {
    const state = await settings.get();
    const scanId = requiredString(message.scanId || state.activeScanId, 'scanId');
    return { ok: true, ...await repo.getSelectionSummary(scanId) };
  }

  async function startTrash(message) {
    const state = await settings.get();
    const scanId = requiredString(message.scanId || state.activeScanId, 'scanId');
    const jobId = createId('trash');
    await createTrashJobFromSelection({ repo, scanId, jobId, nowMs: Number(now()) });
    await settings.set({ activeJobId: jobId });
    await runner.wake(jobId);
    return { ok: true, jobId };
  }

  async function retryFailedTrash(message) {
    if (typeof repo.requeueFailedTrash !== 'function') return { ok: false, code: 'unsupported' };
    const jobId = requiredString(message.jobId, 'jobId');
    await repo.requeueFailedTrash(jobId);
    await runner.wake(jobId);
    return { ok: true, jobId };
  }

  async function exportDiagnosticLogs(message) {
    const state = await settings.get();
    const jobId = message.jobId || state.activeJobId || state.activeScanId;
    const job = jobId ? await repo.getJob(jobId) : null;
    const taskType = job?.type || (jobId === state.activeScanId ? 'scan' : undefined);
    const result = await diagnostics.exportLogs({ jobId, taskType, automatic: false });
    return { ok: true, ...result };
  }
}

export function toPublicError(error) {
  return {
    ok: false,
    code: safeCode(error?.code || error?.reason || 'internal-error'),
    message: redactApiMessage(error?.message || '后台请求失败'),
    ...(error?.diagnostics ? { diagnostics: sanitizePublicValue(error.diagnostics) } : {}),
  };
}

function isAllowedTokenSender(url) {
  try {
    return new URL(url).origin === 'https://mypikpak.com';
  } catch {
    return false;
  }
}

function requiredString(value, field) {
  if (typeof value !== 'string' || !value) throw invalidArgument(field);
  return value;
}

function invalidArgument(field) {
  return Object.assign(new TypeError(`消息参数无效: ${field}`), {
    code: 'invalid-message',
    diagnostics: { field },
  });
}

function safeCode(value) {
  const code = String(value || 'internal-error').toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(code) ? code : 'internal-error';
}

function sanitizePublicValue(value, key = '') {
  if (SENSITIVE_KEY.test(key)) return undefined;
  if (typeof value === 'string') return redactApiMessage(value);
  if (Array.isArray(value)) return value.map(item => sanitizePublicValue(item)).filter(item => item !== undefined);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .map(([childKey, child]) => [childKey, sanitizePublicValue(child, childKey)])
    .filter(([, child]) => child !== undefined));
}

function projectPublicValue(value, fields) {
  if (!value || typeof value !== 'object') return value || null;
  return Object.fromEntries(fields
    .filter(field => Object.hasOwn(value, field))
    .map(field => [field, sanitizePublicValue(value[field], field)])
    .filter(([, fieldValue]) => fieldValue !== undefined));
}
