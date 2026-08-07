import { selectByStrategy } from '../core/selection-policy.js';
import { getDatabaseKeyRange } from './db.js';

const GROUP_PAGE_LIMIT = 100;
const SELECTION_WRITE_CHUNK = 500;

export function createDedupRepository(db) {
  const IDBKeyRange = getDatabaseKeyRange(db);

  return {
    resetForNewScan,
    commitScanPage,
    takeNextFolder,
    getFolder,
    countFiles,
    getScan,
    finalizeScan,
    replaceSelection,
    setManualSelection,
    getSelectionSummary,
    listGroupsPage,
    createTrashJob,
    takeTrashCandidates,
    recordTrashResults,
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
          duplicateFileCount: 0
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
        for (const entry of page.entries) {
          if (entry.kind === 'drive#folder') {
            await requestResult(folders.put({
              scanId: page.scanId,
              folderId: entry.id,
              fullPath: entry.fullPath,
              pageToken: null,
              state: 'pending'
            }));
            folderIncrement += 1;
            continue;
          }
          if (entry.kind !== 'drive#file') continue;

          await requestResult(files.put({ ...entry, scanId: page.scanId }));
          fileIncrement += 1;
          if (entry.duplicateKey) {
            const key = [page.scanId, entry.duplicateKey];
            const existing = await requestResult(groups.get(key));
            await requestResult(groups.put({
              scanId: page.scanId,
              duplicateKey: entry.duplicateKey,
              memberCount: (existing?.memberCount || 0) + 1,
              totalSizeBytes: (existing?.totalSizeBytes || 0) + safeSize(entry.sizeBytes)
            }));
          }
        }

        await requestResult(folders.put({
          ...folder,
          pageToken: page.nextPageToken ?? null,
          state: page.nextPageToken ? 'pending' : 'complete'
        }));
        const updatedScan = {
          ...scan,
          fileCount: (scan.fileCount || 0) + fileIncrement,
          folderCount: (scan.folderCount || 0) + folderIncrement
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
          resolve(null);
          return;
        }
        const updated = { ...cursor.value, state: 'processing' };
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
    await runTransaction(db, 'selection', 'readwrite', transaction => eachCursor(
      transaction.objectStore('selection').index('byScan').openCursor(IDBKeyRange.only(scanId)),
      cursor => cursor.delete()
    ));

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
            await writeSelectionChunk(pending);
            pending = [];
          }
        }
      }
      afterDuplicateKey = page.nextCursor || undefined;
    } while (afterDuplicateKey);

    if (pending.length) await writeSelectionChunk(pending);
    return getSelectionSummary(scanId);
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
      groups.push({ ...group, members: await readMembers(query.scanId, group.duplicateKey) });
    }
    return { groups, nextCursor: page.nextCursor };
  }

  async function createTrashJob(job) {
    if (!job?.id || !job.scanId) throw new TypeError('删除任务参数无效');
    const stored = { processedCount: 0, failedCount: 0, status: 'pending', ...job };
    await runTransaction(db, 'jobs', 'readwrite', transaction => (
      requestResult(transaction.objectStore('jobs').add(stored))
    ));
    return stored;
  }

  async function takeTrashCandidates(jobId, limit) {
    const job = await getJob(jobId);
    const normalizedLimit = Math.max(0, Number(limit) || 0);
    if (!job || ['cancelled', 'completed'].includes(job.status) || normalizedLimit === 0) return [];

    return runTransaction(
      db,
      ['selection', 'files', 'trashResults'],
      'readonly',
      transaction => new Promise((resolve, reject) => {
        const selections = transaction.objectStore('selection').index('byScanSelected');
        const files = transaction.objectStore('files');
        const results = transaction.objectStore('trashResults');
        const candidates = [];
        const request = selections.openCursor(IDBKeyRange.only([job.scanId, 1]));
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor || candidates.length >= normalizedLimit) {
            resolve(candidates);
            return;
          }
          const { fileId } = cursor.value;
          const resultRequest = results.get([jobId, fileId]);
          resultRequest.onerror = () => reject(resultRequest.error);
          resultRequest.onsuccess = () => {
            if (resultRequest.result) {
              cursor.continue();
              return;
            }
            const fileRequest = files.get([job.scanId, fileId]);
            fileRequest.onerror = () => reject(fileRequest.error);
            fileRequest.onsuccess = () => {
              if (fileRequest.result) candidates.push(fileRequest.result);
              if (candidates.length >= normalizedLimit) resolve(candidates);
              else cursor.continue();
            };
          };
        };
      })
    );
  }

  async function recordTrashResults(jobId, results) {
    return runTransaction(db, ['jobs', 'trashResults'], 'readwrite', async transaction => {
      const jobs = transaction.objectStore('jobs');
      const job = await requestResult(jobs.get(jobId));
      if (!job) throw new Error('删除任务不存在');
      let failedIncrement = 0;
      for (const result of results) {
        if (!result.fileId) throw new TypeError('删除结果缺少文件标识');
        if (result.status !== 'trashed') failedIncrement += 1;
        await requestResult(transaction.objectStore('trashResults').put({ ...result, jobId }));
      }
      const updated = {
        ...job,
        processedCount: (job.processedCount || 0) + results.length,
        failedCount: (job.failedCount || 0) + failedIncrement
      };
      await requestResult(jobs.put(updated));
      return updated;
    });
  }

  function getJob(jobId) {
    return readRequest(db, 'jobs', store => store.get(jobId));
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

  function writeSelectionChunk(records) {
    return runTransaction(db, 'selection', 'readwrite', async transaction => {
      const selection = transaction.objectStore('selection');
      for (const record of records) await requestResult(selection.put(record));
    });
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
