import { selectByStrategy } from '../core/selection-policy.js';
import { getDatabaseKeyRange } from './db.js';

const GROUP_PAGE_LIMIT = 100;
const SELECTION_WRITE_CHUNK = 500;
const RESULT_COUNT_VERSION = 2;
const SKIPPED_TRASH_STATUSES = new Set([
  'missing',
  'already-trashed',
  'kind-changed',
  'size-changed',
  'checksum-changed'
]);

export function createDedupRepository(db) {
  const IDBKeyRange = getDatabaseKeyRange(db);
  const leaseId = createLeaseId();

  return {
    resetForNewScan,
    commitScanPage,
    takeNextFolder,
    getFolder,
    countFiles,
    getScan,
    finalizeScan,
    replaceSelection,
    clearSelection,
    setManualSelection,
    getSelectionSummary,
    listGroupsPage,
    createTrashJob,
    takeTrashCandidates,
    recordTrashResults,
    requeueFailedTrash,
    getJob,
    listResumableJobs,
    updateJob,
    cancelJob,
    saveJobRetry,
    clearJobRetry
  };

  async function resetForNewScan(scan) {
    if (!scan?.id || !scan.rootFolderId) throw new TypeError('扫描标识和根目录不能为空');

    return runTransaction(
      db,
      ['scanRuns', 'files', 'folderQueue', 'duplicateGroups', 'selection'],
      'readwrite',
      async transaction => {
        for (const storeName of ['scanRuns', 'files', 'folderQueue', 'duplicateGroups', 'selection']) {
          await requestResult(transaction.objectStore(storeName).clear());
        }
        const storedScan = {
          ...scan,
          status: 'scanning',
          fileCount: 0,
          folderCount: 1,
          duplicateGroupCount: 0,
          duplicateFileCount: 0,
          selectionState: 'ready',
          selectionGeneration: 0,
          missingChecksumCount: 0
        };
        await requestResult(transaction.objectStore('scanRuns').put(storedScan));
        await requestResult(transaction.objectStore('folderQueue').put({
          scanId: scan.id,
          folderId: scan.rootFolderId,
          fullPath: scan.rootPath || '/',
          pageToken: null,
          state: 'pending'
        }));
        return storedScan;
      }
    );
  }

  async function commitScanPage(page) {
    if (!page?.scanId || !page.folderId || !Array.isArray(page.entries)) {
      throw new TypeError('扫描页参数无效');
    }
    if (page.missingChecksumCount !== undefined
      && (!Number.isSafeInteger(page.missingChecksumCount) || page.missingChecksumCount < 0)) {
      throw new TypeError('缺失校验值计数无效');
    }

    return runTransaction(
      db,
      ['scanRuns', 'files', 'folderQueue', 'duplicateGroups'],
      'readwrite',
      async transaction => {
        const scans = transaction.objectStore('scanRuns');
        const files = transaction.objectStore('files');
        const folders = transaction.objectStore('folderQueue');
        const groups = transaction.objectStore('duplicateGroups');
        const scan = await requestResult(scans.get(page.scanId));
        const folder = await requestResult(folders.get([page.scanId, page.folderId]));
        if (!scan || !folder) throw new Error('扫描或目录不存在');

        let fileIncrement = 0;
        let folderIncrement = 0;
        let missingChecksumDelta = 0;
        for (const entry of page.entries) {
          if (entry.kind === 'drive#folder') {
            const key = [page.scanId, entry.id];
            const existing = await requestResult(folders.get(key));
            if (existing) {
              await requestResult(folders.put({ ...existing, fullPath: entry.fullPath }));
            } else {
              await requestResult(folders.put({
                scanId: page.scanId,
                folderId: entry.id,
                fullPath: entry.fullPath,
                pageToken: null,
                state: 'pending'
              }));
              folderIncrement += 1;
            }
            continue;
          }
          if (entry.kind !== 'drive#file') continue;

          const existing = await requestResult(files.get([page.scanId, entry.id]));
          await requestResult(files.put({ ...entry, scanId: page.scanId }));
          if (!existing) fileIncrement += 1;
          missingChecksumDelta += Number(!entry.checksum)
            - Number(Boolean(existing) && !existing.checksum);
          await replaceDuplicateMembership(groups, page.scanId, existing, entry);
        }

        const updatedFolder = {
          ...folder,
          pageToken: page.nextPageToken ?? null,
          state: page.nextPageToken ? 'pending' : 'complete'
        };
        delete updatedFolder.leaseId;
        await requestResult(folders.put(updatedFolder));
        const updatedScan = {
          ...scan,
          fileCount: (scan.fileCount || 0) + fileIncrement,
          folderCount: (scan.folderCount || 0) + folderIncrement,
          missingChecksumCount: Math.max(
            0,
            (scan.missingChecksumCount || 0) + missingChecksumDelta
          )
        };
        await requestResult(scans.put(updatedScan));
        return updatedScan;
      }
    );
  }

  async function takeNextFolder(scanId) {
    return runTransaction(db, 'folderQueue', 'readwrite', transaction => new Promise((resolve, reject) => {
      const index = transaction.objectStore('folderQueue').index('byScanState');
      const request = index.openCursor(IDBKeyRange.only([scanId, 'pending']));
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          recoverAbandonedFolder(index, IDBKeyRange, scanId, leaseId, resolve, reject);
          return;
        }
        const updated = { ...cursor.value, state: 'processing', leaseId };
        const update = cursor.update(updated);
        update.onerror = () => reject(update.error);
        update.onsuccess = () => resolve(updated);
      };
    }));
  }

  function getFolder(scanId, folderId) {
    return readRequest(db, 'folderQueue', store => store.get([scanId, folderId]));
  }

  function countFiles(scanId) {
    return readRequest(db, 'files', store => store.index('byScan').count(IDBKeyRange.only(scanId)));
  }

  function getScan(scanId) {
    return readRequest(db, 'scanRuns', store => store.get(scanId));
  }

  async function finalizeScan(scanId) {
    return runTransaction(db, ['scanRuns', 'duplicateGroups'], 'readwrite', async transaction => {
      const scans = transaction.objectStore('scanRuns');
      const scan = await requestResult(scans.get(scanId));
      if (!scan) throw new Error('扫描不存在');

      let duplicateGroupCount = 0;
      let duplicateFileCount = 0;
      let duplicateBytes = 0;
      await eachCursor(
        transaction.objectStore('duplicateGroups').index('byScan').openCursor(IDBKeyRange.only(scanId)),
        cursor => {
          const group = cursor.value;
          if (group.memberCount < 2) {
            cursor.delete();
          } else {
            duplicateGroupCount += 1;
            duplicateFileCount += group.memberCount;
            duplicateBytes += group.totalSizeBytes || 0;
          }
        }
      );

      const updated = {
        ...scan,
        status: 'ready',
        duplicateGroupCount,
        duplicateFileCount,
        duplicateBytes
      };
      await requestResult(scans.put(updated));
      return updated;
    });
  }

  async function replaceSelection(scanId, mode, direction) {
    selectByStrategy([], { mode, direction });
    const generation = await beginSelectionBuild(scanId);
    await clearSelectionForGeneration(scanId, generation);

    let afterDuplicateKey;
    let pending = [];
    do {
      const page = await readGroups(scanId, afterDuplicateKey, GROUP_PAGE_LIMIT);
      for (const group of page.groups) {
        const members = await readMembers(scanId, group.duplicateKey);
        const selectedIds = selectByStrategy(
          [{ duplicateKey: group.duplicateKey, members }],
          { mode, direction }
        );
        for (const fileId of selectedIds) {
          pending.push({ scanId, fileId, selected: 1 });
          if (pending.length === SELECTION_WRITE_CHUNK) {
            await writeSelectionChunk(scanId, generation, pending);
            pending = [];
          }
        }
      }
      afterDuplicateKey = page.nextCursor || undefined;
    } while (afterDuplicateKey);

    if (pending.length) await writeSelectionChunk(scanId, generation, pending);
    await finishSelectionBuild(scanId, generation);
    return getSelectionSummary(scanId);
  }

  async function clearSelection(scanId) {
    return runTransaction(db, ['scanRuns', 'selection'], 'readwrite', async transaction => {
      const scans = transaction.objectStore('scanRuns');
      const scan = await requestResult(scans.get(scanId));
      if (!scan) throw new Error('扫描不存在');
      const selectionGeneration = (scan.selectionGeneration || 0) + 1;
      await eachCursor(
        transaction.objectStore('selection').index('byScan').openCursor(IDBKeyRange.only(scanId)),
        cursor => cursor.delete()
      );
      await requestResult(scans.put({
        ...scan,
        selectionState: 'ready',
        selectionGeneration
      }));
      return { selectedCount: 0, selectedBytes: 0 };
    });
  }

  async function setManualSelection(scanId, fileId, selected) {
    return runTransaction(db, ['files', 'selection'], 'readwrite', async transaction => {
      const file = await requestResult(transaction.objectStore('files').get([scanId, fileId]));
      if (!file) throw new Error('文件不存在');
      const store = transaction.objectStore('selection');
      if (selected) {
        await requestResult(store.put({ scanId, fileId, selected: 1 }));
      } else {
        await requestResult(store.delete([scanId, fileId]));
      }
    });
  }

  async function getSelectionSummary(scanId) {
    return runTransaction(db, ['selection', 'files'], 'readonly', transaction => new Promise((resolve, reject) => {
      const selections = transaction.objectStore('selection').index('byScanSelected');
      const files = transaction.objectStore('files');
      const request = selections.openCursor(IDBKeyRange.only([scanId, 1]));
      let selectedCount = 0;
      let selectedBytes = 0;
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve({ selectedCount, selectedBytes });
          return;
        }
        const fileRequest = files.get([scanId, cursor.value.fileId]);
        fileRequest.onerror = () => reject(fileRequest.error);
        fileRequest.onsuccess = () => {
          if (fileRequest.result) {
            selectedCount += 1;
            selectedBytes += safeSize(fileRequest.result.sizeBytes);
          }
          cursor.continue();
        };
      };
    }));
  }

  async function listGroupsPage(query) {
    const limit = Math.min(GROUP_PAGE_LIMIT, Math.max(1, Number(query?.limit) || GROUP_PAGE_LIMIT));
    const page = await readGroups(query.scanId, query.afterDuplicateKey, limit);
    const groups = [];
    for (const group of page.groups) {
      groups.push({ ...group, members: await readMembersWithSelection(query.scanId, group.duplicateKey) });
    }
    return { groups, nextCursor: page.nextCursor };
  }

  async function createTrashJob(job) {
    if (!job?.id || !job.scanId) throw new TypeError('删除任务参数无效');
    const stored = {
      processedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      status: 'pending',
      ...job,
      resultCountVersion: RESULT_COUNT_VERSION
    };
    return runTransaction(
      db,
      ['scanRuns', 'jobs', 'selection', 'files', 'trashResults'],
      'readwrite',
      async transaction => {
        const scan = await requestResult(transaction.objectStore('scanRuns').get(job.scanId));
        if (!scan || scan.selectionState !== 'ready') {
          throw new Error('选择仍在构建，暂不能创建删除任务');
        }
        const jobs = transaction.objectStore('jobs');
        await requestResult(jobs.add(stored));
        const candidateCount = await snapshotSelectedFiles(transaction, IDBKeyRange, stored);
        const updated = { ...stored, candidateCount };
        await requestResult(jobs.put(updated));
        return updated;
      }
    );
  }

  async function takeTrashCandidates(jobId, limit) {
    const job = await getJob(jobId);
    const normalizedLimit = Math.max(0, Number(limit) || 0);
    if (!job || ['cancelled', 'completed'].includes(job.status) || normalizedLimit === 0) return [];

    return runTransaction(db, 'trashResults', 'readonly', transaction => new Promise((resolve, reject) => {
      const candidates = [];
      const request = transaction.objectStore('trashResults').index('byJobStatus')
        .openCursor(IDBKeyRange.only([jobId, 'pending']));
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor || candidates.length >= normalizedLimit) {
          resolve(candidates);
          return;
        }
        if (cursor.value.candidate) {
          candidates.push(toTrashTarget(cursor.value.candidate));
        }
        if (candidates.length >= normalizedLimit) resolve(candidates);
        else cursor.continue();
      };
    }));
  }

  async function recordTrashResults(jobId, results) {
    return runTransaction(db, ['jobs', 'trashResults'], 'readwrite', async transaction => {
      const jobs = transaction.objectStore('jobs');
      const job = await requestResult(jobs.get(jobId));
      if (!job) throw new Error('删除任务不存在');
      const trashResults = transaction.objectStore('trashResults');
      let processedDelta = 0;
      let failedDelta = 0;
      let skippedDelta = 0;
      for (const result of results) {
        if (!result.fileId) throw new TypeError('删除结果缺少文件标识');
        const key = [jobId, result.fileId];
        const previous = await requestResult(trashResults.get(key));
        const storedResult = result.status === 'retry-wait'
          ? { ...result, status: 'pending' }
          : result;
        processedDelta += Number(isProcessedResult(storedResult.status))
          - Number(isProcessedResult(previous?.status));
        failedDelta += Number(isFailedResult(storedResult.status))
          - Number(isFailedResult(previous?.status));
        skippedDelta += Number(isSkippedResult(storedResult.status))
          - Number(isSkippedResult(previous?.status));
        await requestResult(trashResults.put({ ...previous, ...storedResult, jobId }));
      }
      const updated = {
        ...job,
        processedCount: Math.max(0, (job.processedCount || 0) + processedDelta),
        failedCount: Math.max(0, (job.failedCount || 0) + failedDelta),
        skippedCount: Math.max(0, (job.skippedCount || 0) + skippedDelta),
        resultCountVersion: RESULT_COUNT_VERSION
      };
      await requestResult(jobs.put(updated));
      return updated;
    });
  }

  async function requeueFailedTrash(jobId) {
    return runTransaction(db, ['jobs', 'trashResults'], 'readwrite', async transaction => {
      const jobs = transaction.objectStore('jobs');
      const job = await requestResult(jobs.get(jobId));
      if (!job) throw new Error('删除任务不存在');
      if (job.status === 'cancelled') return job;

      let requeuedCount = 0;
      const failed = transaction.objectStore('trashResults').index('byJobStatus');
      await eachCursor(failed.openCursor(IDBKeyRange.only([jobId, 'failed'])), cursor => {
        cursor.update({ ...cursor.value, status: 'pending' });
        requeuedCount += 1;
      });

      const updated = {
        ...job,
        status: 'pending',
        processedCount: Math.max(0, (job.processedCount || 0) - requeuedCount),
        failedCount: Math.max(0, (job.failedCount || 0) - requeuedCount)
      };
      delete updated.retry;
      delete updated.nextRetryAt;
      await requestResult(jobs.put(updated));
      return updated;
    });
  }

  async function getJob(jobId) {
    const job = await readRequest(db, 'jobs', store => store.get(jobId));
    if (!job || job.type === 'scan' || job.resultCountVersion === RESULT_COUNT_VERSION) return job;
    return repairTrashResultCounts(jobId);
  }

  async function repairTrashResultCounts(jobId) {
    return runTransaction(db, ['jobs', 'trashResults'], 'readwrite', async transaction => {
      const jobs = transaction.objectStore('jobs');
      const job = await requestResult(jobs.get(jobId));
      if (!job || job.resultCountVersion === RESULT_COUNT_VERSION) return job;

      const resultIndex = transaction.objectStore('trashResults').index('byJobStatus');
      const countedStatuses = ['trashed', 'failed', ...SKIPPED_TRASH_STATUSES];
      const counts = await Promise.all(countedStatuses.map(status => requestResult(
        resultIndex.count(IDBKeyRange.only([jobId, status]))
      )));
      const [trashedCount, failedCount, ...skippedCounts] = counts;
      const skippedCount = skippedCounts.reduce((sum, count) => sum + count, 0);
      const processedCount = trashedCount + failedCount + skippedCount;

      const updated = {
        ...job,
        processedCount,
        failedCount,
        skippedCount,
        resultCountVersion: RESULT_COUNT_VERSION
      };
      await requestResult(jobs.put(updated));
      return updated;
    });
  }

  async function listResumableJobs() {
    const jobs = [];
    await runTransaction(db, 'jobs', 'readonly', transaction => eachCursor(
      transaction.objectStore('jobs').openCursor(),
      cursor => {
        if (!['completed', 'cancelled'].includes(cursor.value.status)) jobs.push(cursor.value);
      }
    ));
    return jobs;
  }

  async function updateJob(jobId, patch) {
    return runTransaction(db, 'jobs', 'readwrite', async transaction => {
      const jobs = transaction.objectStore('jobs');
      const job = await requestResult(jobs.get(jobId));
      if (!job) throw new Error('删除任务不存在');
      const updated = { ...job, ...patch, id: job.id };
      if (job.status === 'cancelled') updated.status = 'cancelled';
      await requestResult(jobs.put(updated));
      return updated;
    });
  }

  function cancelJob(jobId) {
    return updateJob(jobId, { status: 'cancelled' });
  }

  function saveJobRetry(jobId, retry) {
    return updateJob(jobId, { retry });
  }

  async function clearJobRetry(jobId) {
    const job = await getJob(jobId);
    if (!job) throw new Error('删除任务不存在');
    const updated = { ...job };
    delete updated.retry;
    return runTransaction(db, 'jobs', 'readwrite', transaction => (
      requestResult(transaction.objectStore('jobs').put(updated)).then(() => updated)
    ));
  }

  async function readGroups(scanId, afterDuplicateKey, limit) {
    const lower = afterDuplicateKey ? [scanId, afterDuplicateKey] : [scanId];
    const range = IDBKeyRange.bound(lower, [scanId, []], Boolean(afterDuplicateKey), false);
    const records = await readCursorPage(db, 'duplicateGroups', range, limit + 1);
    const hasMore = records.length > limit;
    const groups = records.slice(0, limit);
    return {
      groups,
      nextCursor: hasMore ? groups.at(-1).duplicateKey : null
    };
  }

  function readMembers(scanId, duplicateKey) {
    return runTransaction(db, 'files', 'readonly', transaction => collectCursor(
      transaction.objectStore('files').index('byScanDuplicate').openCursor(
        IDBKeyRange.only([scanId, duplicateKey])
      ),
      cursor => cursor.value
    ));
  }

  function readMembersWithSelection(scanId, duplicateKey) {
    return runTransaction(db, ['files', 'selection'], 'readonly', transaction => new Promise((resolve, reject) => {
      const files = transaction.objectStore('files');
      const selections = transaction.objectStore('selection');
      const request = files.index('byScanDuplicate').openCursor(IDBKeyRange.only([scanId, duplicateKey]));
      const members = [];
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve(members);
          return;
        }
        const selectionRequest = selections.get([scanId, cursor.value.id]);
        selectionRequest.onerror = () => reject(selectionRequest.error);
        selectionRequest.onsuccess = () => {
          members.push({
            ...cursor.value,
            selected: Boolean(selectionRequest.result?.selected)
          });
          cursor.continue();
        };
      };
    }));
  }

  function clearSelectionForGeneration(scanId, generation) {
    return runTransaction(db, ['scanRuns', 'selection'], 'readwrite', async transaction => {
      await assertSelectionBuild(transaction, scanId, generation);
      await eachCursor(
        transaction.objectStore('selection').index('byScan').openCursor(IDBKeyRange.only(scanId)),
        cursor => cursor.delete()
      );
    });
  }

  function writeSelectionChunk(scanId, generation, records) {
    return runTransaction(db, ['scanRuns', 'selection'], 'readwrite', async transaction => {
      await assertSelectionBuild(transaction, scanId, generation);
      const selection = transaction.objectStore('selection');
      for (const record of records) await requestResult(selection.put(record));
    });
  }

  function beginSelectionBuild(scanId) {
    return runTransaction(db, 'scanRuns', 'readwrite', async transaction => {
      const scans = transaction.objectStore('scanRuns');
      const scan = await requestResult(scans.get(scanId));
      if (!scan) throw new Error('扫描不存在');
      const selectionGeneration = (scan.selectionGeneration || 0) + 1;
      await requestResult(scans.put({
        ...scan,
        selectionState: 'building',
        selectionGeneration
      }));
      return selectionGeneration;
    });
  }

  function finishSelectionBuild(scanId, generation) {
    return runTransaction(db, 'scanRuns', 'readwrite', async transaction => {
      const scans = transaction.objectStore('scanRuns');
      const scan = await requestResult(scans.get(scanId));
      if (!scan || scan.selectionGeneration !== generation) {
        throw new Error('选择构建版本已过期');
      }
      await requestResult(scans.put({ ...scan, selectionState: 'ready' }));
    });
  }

  async function assertSelectionBuild(transaction, scanId, generation) {
    const scan = await requestResult(transaction.objectStore('scanRuns').get(scanId));
    if (!scan
      || scan.selectionState !== 'building'
      || scan.selectionGeneration !== generation) {
      throw new Error('选择构建版本已过期');
    }
  }
}

function readRequest(db, storeName, makeRequest) {
  return runTransaction(db, storeName, 'readonly', transaction => (
    requestResult(makeRequest(transaction.objectStore(storeName)))
  ));
}

function readCursorPage(db, storeName, range, limit) {
  return runTransaction(db, storeName, 'readonly', transaction => collectCursor(
    transaction.objectStore(storeName).openCursor(range),
    cursor => cursor.value,
    limit
  ));
}

function collectCursor(request, project, limit = Infinity) {
  return new Promise((resolve, reject) => {
    const records = [];
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor || records.length >= limit) {
        resolve(records);
        return;
      }
      records.push(project(cursor));
      if (records.length >= limit) resolve(records);
      else cursor.continue();
    };
  });
}

function eachCursor(request, visit) {
  return new Promise((resolve, reject) => {
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }
      visit(cursor);
      cursor.continue();
    };
  });
}

async function runTransaction(db, storeNames, mode, operation) {
  const transaction = db.transaction(storeNames, mode);
  const completion = transactionDone(transaction);
  try {
    const result = await operation(transaction);
    await completion;
    return result;
  } catch (error) {
    try {
      transaction.abort();
    } catch {
      // The failing request may already have aborted the transaction.
    }
    await completion.catch(() => {});
    throw error;
  }
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('IndexedDB 事务已回滚'));
  });
}

function safeSize(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function recoverAbandonedFolder(index, IDBKeyRange, scanId, leaseId, resolve, reject) {
  const request = index.openCursor(IDBKeyRange.only([scanId, 'processing']));
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) {
      resolve(null);
      return;
    }
    if (cursor.value.leaseId === leaseId) {
      cursor.continue();
      return;
    }
    const updated = { ...cursor.value, leaseId };
    const update = cursor.update(updated);
    update.onerror = () => reject(update.error);
    update.onsuccess = () => resolve(updated);
  };
}

function createLeaseId() {
  return globalThis.crypto?.randomUUID?.()
    || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function replaceDuplicateMembership(groups, scanId, previous, current) {
  const previousKey = previous?.duplicateKey || null;
  const currentKey = current.duplicateKey || null;
  const previousSize = safeSize(previous?.sizeBytes);
  const currentSize = safeSize(current.sizeBytes);

  if (previousKey === currentKey) {
    if (currentKey && previousSize !== currentSize) {
      await changeDuplicateGroup(groups, scanId, currentKey, 0, currentSize - previousSize);
    }
    return;
  }
  if (previousKey) {
    await changeDuplicateGroup(groups, scanId, previousKey, -1, -previousSize);
  }
  if (currentKey) {
    await changeDuplicateGroup(groups, scanId, currentKey, 1, currentSize);
  }
}

async function changeDuplicateGroup(groups, scanId, duplicateKey, memberDelta, sizeDelta) {
  const key = [scanId, duplicateKey];
  const existing = await requestResult(groups.get(key));
  const memberCount = (existing?.memberCount || 0) + memberDelta;
  if (memberCount <= 0) {
    if (existing) await requestResult(groups.delete(key));
    return;
  }
  await requestResult(groups.put({
    scanId,
    duplicateKey,
    memberCount,
    totalSizeBytes: Math.max(0, (existing?.totalSizeBytes || 0) + sizeDelta)
  }));
}

function snapshotSelectedFiles(transaction, IDBKeyRange, job) {
  return new Promise((resolve, reject) => {
    const selections = transaction.objectStore('selection').index('byScanSelected');
    const files = transaction.objectStore('files');
    const snapshots = transaction.objectStore('trashResults');
    const request = selections.openCursor(IDBKeyRange.only([job.scanId, 1]));
    let candidateCount = 0;
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve(candidateCount);
        return;
      }
      const { fileId } = cursor.value;
      const fileRequest = files.get([job.scanId, fileId]);
      fileRequest.onerror = () => reject(fileRequest.error);
      fileRequest.onsuccess = () => {
        if (!fileRequest.result) {
          cursor.continue();
          return;
        }
        const snapshotRequest = snapshots.put({
          jobId: job.id,
          fileId,
          status: 'pending',
          candidate: toTrashTarget(fileRequest.result)
        });
        snapshotRequest.onerror = () => reject(snapshotRequest.error);
        snapshotRequest.onsuccess = () => {
          candidateCount += 1;
          cursor.continue();
        };
      };
    };
  });
}

function isProcessedResult(status) {
  return Boolean(status) && !['pending', 'retry-wait'].includes(status);
}

function toTrashTarget(file) {
  return {
    fileId: file.fileId ?? file.id,
    fullPath: file.fullPath,
    checksumType: file.checksumType ?? file.checksum?.type ?? null,
    checksumValue: file.checksumValue ?? file.checksum?.value ?? null,
    sizeBytes: file.sizeBytes
  };
}

function isFailedResult(status) {
  return isProcessedResult(status) && status !== 'trashed' && !isSkippedResult(status);
}

function isSkippedResult(status) {
  return SKIPPED_TRASH_STATUSES.has(status);
}
