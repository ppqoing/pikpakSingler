const DATABASE_NAME = 'pikpak-deduplicator';
const DATABASE_VERSION = 3;
const keyRanges = new WeakMap();

export async function openDedupDatabase({
  indexedDB = globalThis.indexedDB,
  IDBKeyRange = globalThis.IDBKeyRange
} = {}) {
  if (!indexedDB || !IDBKeyRange) throw new Error('IndexedDB 不可用');

  const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
  request.onupgradeneeded = event => upgradeSchema(
    request.result,
    request.transaction,
    event.oldVersion
  );
  const db = await requestResult(request);
  keyRanges.set(db, IDBKeyRange);
  return db;
}

export function getDatabaseKeyRange(db) {
  const IDBKeyRange = keyRanges.get(db) || globalThis.IDBKeyRange;
  if (!IDBKeyRange) throw new Error('IndexedDB 不可用');
  return IDBKeyRange;
}

function upgradeSchema(db, transaction, oldVersion) {
  if (oldVersion < 1) createVersionOneSchema(db);
  if (oldVersion < 2) {
    const trashResults = transaction.objectStore('trashResults');
    trashResults.createIndex('byJobStatus', ['jobId', 'status']);
  }
  if (oldVersion < 3) {
    const logs = db.createObjectStore('diagnosticLogs', { keyPath: 'id', autoIncrement: true });
    logs.createIndex('byTimestamp', 'timestamp');
    logs.createIndex('byJob', 'jobId');
  }
  transaction.onabort = () => db.close();
}

function createVersionOneSchema(db) {
  const scanRuns = db.createObjectStore('scanRuns', { keyPath: 'id' });
  scanRuns.createIndex('byStatus', 'status');

  const files = db.createObjectStore('files', { keyPath: ['scanId', 'id'] });
  files.createIndex('byScan', 'scanId');
  files.createIndex('byScanDuplicate', ['scanId', 'duplicateKey']);

  const folderQueue = db.createObjectStore('folderQueue', { keyPath: ['scanId', 'folderId'] });
  folderQueue.createIndex('byScan', 'scanId');
  folderQueue.createIndex('byScanState', ['scanId', 'state']);

  const duplicateGroups = db.createObjectStore('duplicateGroups', {
    keyPath: ['scanId', 'duplicateKey']
  });
  duplicateGroups.createIndex('byScan', 'scanId');

  const selection = db.createObjectStore('selection', { keyPath: ['scanId', 'fileId'] });
  selection.createIndex('byScan', 'scanId');
  selection.createIndex('byScanSelected', ['scanId', 'selected']);

  const jobs = db.createObjectStore('jobs', { keyPath: 'id' });
  jobs.createIndex('byStatus', 'status');

  const trashResults = db.createObjectStore('trashResults', { keyPath: ['jobId', 'fileId'] });
  trashResults.createIndex('byJob', 'jobId');

}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
