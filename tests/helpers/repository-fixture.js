import { indexedDB, IDBKeyRange } from 'fake-indexeddb';

import { openDedupDatabase } from '../../storage/db.js';
import { createDedupRepository } from '../../storage/dedup-repository.js';

const DATABASE_NAME = 'pikpak-deduplicator';

export async function useRepository(run) {
  await deleteRepositoryDatabase();
  const db = await openDedupDatabase({ indexedDB, IDBKeyRange });
  try {
    return await run({ db, repository: createDedupRepository(db), indexedDB, IDBKeyRange });
  } finally {
    db.close();
    await deleteRepositoryDatabase();
  }
}

export function makeScan(id = 'scan-1') {
  return { id, rootFolderId: 'root', rootPath: '/', startedAt: '2026-08-07T00:00:00.000Z' };
}

export function makeFile(id, overrides = {}) {
  return {
    id,
    kind: 'drive#file',
    name: `${id}.mkv`,
    parentId: 'root',
    sizeBytes: 10,
    checksum: { type: 'pikpak-gcid', value: `hash-${id}` },
    duplicateKey: null,
    trashed: false,
    phase: 'PHASE_TYPE_COMPLETE',
    fullPath: `/${id}.mkv`,
    ...overrides
  };
}

export function makeFolder(id, overrides = {}) {
  return {
    id,
    kind: 'drive#folder',
    name: id,
    parentId: 'root',
    sizeBytes: null,
    checksum: null,
    duplicateKey: null,
    trashed: false,
    phase: 'PHASE_TYPE_COMPLETE',
    fullPath: `/${id}`,
    ...overrides
  };
}

export function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function deleteRepositoryDatabase() {
  await requestResult(indexedDB.deleteDatabase(DATABASE_NAME));
}
