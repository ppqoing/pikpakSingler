import assert from 'node:assert/strict';
import test from 'node:test';

import { indexedDB, IDBCursor, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';

import { openDedupDatabase } from '../storage/db.js';
import { createDedupRepository } from '../storage/dedup-repository.js';
import {
  makeFile,
  makeFolder,
  makeScan,
  deleteRepositoryDatabase,
  requestResult,
  transactionDone,
  useRepository
} from './helpers/repository-fixture.js';

test('数据库创建全部仓库和关键索引', async () => {
  await useRepository(async ({ db }) => {
    assert.deepEqual([...db.objectStoreNames].sort(), [
      'diagnosticLogs', 'duplicateGroups', 'files', 'folderQueue', 'jobs',
      'scanRuns', 'selection', 'trashResults'
    ]);

    const tx = db.transaction(['files', 'selection', 'trashResults']);
    assert.equal(tx.objectStore('files').indexNames.contains('byScanDuplicate'), true);
    assert.equal(tx.objectStore('selection').indexNames.contains('byScanSelected'), true);
    assert.equal(tx.objectStore('trashResults').indexNames.contains('byJobStatus'), true);
    await transactionDone(tx);
  });
});

test('版本 2 数据库升级到版本 3 时保留任务快照并添加诊断日志仓库', async () => {
  await deleteRepositoryDatabase();
  const legacyRequest = indexedDB.open('pikpak-deduplicator', 2);
  legacyRequest.onupgradeneeded = () => {
    const db = legacyRequest.result;
    db.createObjectStore('scanRuns', { keyPath: 'id' });
    db.createObjectStore('files', { keyPath: ['scanId', 'id'] });
    db.createObjectStore('folderQueue', { keyPath: ['scanId', 'folderId'] });
    db.createObjectStore('duplicateGroups', { keyPath: ['scanId', 'duplicateKey'] });
    db.createObjectStore('selection', { keyPath: ['scanId', 'fileId'] });
    db.createObjectStore('jobs', { keyPath: 'id' });
    const trashResults = db.createObjectStore('trashResults', { keyPath: ['jobId', 'fileId'] });
    trashResults.createIndex('byJob', 'jobId');
    trashResults.createIndex('byJobStatus', ['jobId', 'status']);
  };
  const legacyDb = await requestResult(legacyRequest);
  const legacyTx = legacyDb.transaction(['jobs', 'trashResults'], 'readwrite');
  legacyTx.objectStore('jobs').put({
    id: 'legacy-job', scanId: 'legacy-scan', status: 'pending'
  });
  legacyTx.objectStore('trashResults').put({
    jobId: 'legacy-job', fileId: 'legacy-file', status: 'pending',
    candidate: {
      id: 'legacy-file', kind: 'drive#file', name: 'legacy', parentId: 'root',
      fullPath: '/legacy', checksum: { type: 'md5', value: 'LEGACY' },
      duplicateKey: 'md5:LEGACY:1', sizeBytes: 1, scanId: 'legacy-scan',
      phase: 'PHASE_TYPE_COMPLETE', trashed: false
    }
  });
  await transactionDone(legacyTx);
  legacyDb.close();

  const upgraded = await openDedupDatabase({ indexedDB, IDBKeyRange });
  try {
    assert.equal(upgraded.version, 3);
    assert.equal(upgraded.objectStoreNames.contains('diagnosticLogs'), true);
    const logStore = upgraded.transaction('diagnosticLogs').objectStore('diagnosticLogs');
    assert.equal(logStore.indexNames.contains('byTimestamp'), true);
    assert.equal(logStore.indexNames.contains('byJob'), true);
    const tx = upgraded.transaction('trashResults');
    const store = tx.objectStore('trashResults');
    assert.equal(store.indexNames.contains('byJobStatus'), true);
    assert.equal(
      (await requestResult(store.get(['legacy-job', 'legacy-file']))).candidate.fullPath,
      '/legacy'
    );
    await transactionDone(tx);
    assert.deepEqual(
      await createDedupRepository(upgraded).takeTrashCandidates('legacy-job', 50),
      [{
        fileId: 'legacy-file', fullPath: '/legacy', checksumType: 'md5',
        checksumValue: 'LEGACY', sizeBytes: 1
      }]
    );
  } finally {
    upgraded.close();
    await deleteRepositoryDatabase();
  }
});

test('缺少 IndexedDB 能力时拒绝建库', async () => {
  await assert.rejects(
    openDedupDatabase({ indexedDB: null, IDBKeyRange }),
    /IndexedDB 不可用/
  );
  await assert.rejects(
    openDedupDatabase({ indexedDB, IDBKeyRange: null }),
    /IndexedDB 不可用/
  );
});

test('重扫原子删除旧扫描数据并只留下新扫描根目录', async () => {
  await useRepository(async ({ db, repository }) => {
    await repository.resetForNewScan(makeScan('old-scan'));
    await repository.commitScanPage({
      scanId: 'old-scan',
      folderId: 'root',
      entries: [makeFile('old-file')],
      nextPageToken: null
    });

    await repository.resetForNewScan(makeScan('new-scan'));

    assert.equal(await repository.getScan('old-scan'), undefined);
    assert.equal(await repository.countFiles('old-scan'), 0);
    assert.deepEqual(await repository.getFolder('new-scan', 'root'), {
      scanId: 'new-scan',
      folderId: 'root',
      fullPath: '/',
      pageToken: null,
      state: 'pending'
    });

    const tx = db.transaction('folderQueue');
    assert.equal(await requestResult(tx.objectStore('folderQueue').count()), 1);
    await transactionDone(tx);
  });
});

test('分页提交在同一事务写文件、子目录、游标和计数', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    const taken = await repository.takeNextFolder('scan-1');
    assert.equal(taken.folderId, 'root');
    assert.equal(taken.state, 'processing');

    await repository.commitScanPage({
      scanId: 'scan-1',
      folderId: 'root',
      entries: [
        makeFile('file-a', { duplicateKey: 'g-a' }),
        makeFile('file-b', { duplicateKey: 'g-a' }),
        makeFolder('child')
      ],
      nextPageToken: 'cursor-2'
    });

    assert.equal(await repository.countFiles('scan-1'), 2);
    assert.deepEqual(await repository.getFolder('scan-1', 'root'), {
      scanId: 'scan-1', folderId: 'root', fullPath: '/',
      pageToken: 'cursor-2', state: 'pending'
    });
    assert.deepEqual(await repository.getFolder('scan-1', 'child'), {
      scanId: 'scan-1', folderId: 'child', fullPath: '/child',
      pageToken: null, state: 'pending'
    });
    assert.equal((await repository.getScan('scan-1')).fileCount, 2);
  });
});

test('数据库重开后重新领取上一实例遗留的 processing 目录', async () => {
  await useRepository(async ({ db, repository }) => {
    await repository.resetForNewScan(makeScan());
    assert.equal((await repository.takeNextFolder('scan-1')).folderId, 'root');
    assert.equal(await repository.takeNextFolder('scan-1'), null);

    db.close();
    const reopened = await openDedupDatabase({ indexedDB, IDBKeyRange });
    try {
      const recovered = await createDedupRepository(reopened).takeNextFolder('scan-1');
      assert.equal(recovered.folderId, 'root');
      assert.equal(recovered.state, 'processing');
    } finally {
      reopened.close();
    }
  });
});

test('分页提交任一写入失败时回滚文件、分组、计数和游标', async () => {
  await useRepository(async ({ db, repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1',
      folderId: 'root',
      entries: [makeFile('baseline', { duplicateKey: 'g-a' })],
      nextPageToken: 'baseline-cursor'
    });

    const invalidFile = makeFile('invalid', { duplicateKey: 'g-a' });
    delete invalidFile.id;
    await assert.rejects(repository.commitScanPage({
      scanId: 'scan-1',
      folderId: 'root',
      entries: [
        makeFile('must-rollback', { duplicateKey: 'g-a' }),
        makeFile('missing-must-rollback', { checksum: null, duplicateKey: null }),
        invalidFile
      ],
      missingChecksumCount: 1,
      nextPageToken: 'must-rollback-cursor'
    }));

    assert.equal(await repository.countFiles('scan-1'), 1);
    assert.equal((await repository.getScan('scan-1')).fileCount, 1);
    assert.equal((await repository.getScan('scan-1')).missingChecksumCount, 0);
    assert.equal((await repository.getFolder('scan-1', 'root')).pageToken, 'baseline-cursor');

    const tx = db.transaction('duplicateGroups');
    const group = await requestResult(tx.objectStore('duplicateGroups').get(['scan-1', 'g-a']));
    assert.equal(group.memberCount, 1);
    await transactionDone(tx);
  });
});

test('缺失校验计数按文件 previous/current 差量更新且页面重放幂等', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    assert.equal((await repository.getScan('scan-1')).missingChecksumCount, 0);
    const missingPage = {
      scanId: 'scan-1', folderId: 'root', nextPageToken: 'cursor-1',
      missingChecksumCount: 1,
      entries: [makeFile('changing-checksum', { checksum: null, duplicateKey: null })]
    };

    await repository.commitScanPage(missingPage);
    await repository.commitScanPage(missingPage);
    assert.equal((await repository.getScan('scan-1')).missingChecksumCount, 1);

    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: 'cursor-2',
      missingChecksumCount: 0,
      entries: [makeFile('changing-checksum', {
        checksum: { type: 'md5', value: 'FOUND' },
        duplicateKey: 'md5:FOUND:10'
      })]
    });
    assert.equal((await repository.getScan('scan-1')).missingChecksumCount, 0);

    await repository.commitScanPage({
      ...missingPage,
      nextPageToken: null
    });
    assert.equal((await repository.getScan('scan-1')).missingChecksumCount, 1);
  });
});

test('有 checksum 但大小无效不算缺失且元数据往返重放保持幂等', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    const checksumWithoutSize = {
      scanId: 'scan-1', folderId: 'root', nextPageToken: 'cursor-1',
      missingChecksumCount: 0,
      entries: [makeFile('checksum-without-size', {
        checksum: { type: 'md5', value: 'HAS-CHECKSUM' },
        sizeBytes: null,
        duplicateKey: null
      })]
    };

    await repository.commitScanPage(checksumWithoutSize);
    await repository.commitScanPage(checksumWithoutSize);
    assert.equal((await repository.getScan('scan-1')).missingChecksumCount, 0);

    const missingChecksum = {
      ...checksumWithoutSize,
      nextPageToken: 'cursor-2',
      missingChecksumCount: 1,
      entries: [makeFile('checksum-without-size', {
        checksum: null,
        sizeBytes: null,
        duplicateKey: null
      })]
    };
    await repository.commitScanPage(missingChecksum);
    await repository.commitScanPage(missingChecksum);
    assert.equal((await repository.getScan('scan-1')).missingChecksumCount, 1);

    await repository.commitScanPage({ ...checksumWithoutSize, nextPageToken: null });
    await repository.commitScanPage({ ...checksumWithoutSize, nextPageToken: null });
    assert.equal((await repository.getScan('scan-1')).missingChecksumCount, 0);
  });
});

test('相同扫描页重复提交不重复累计文件、目录和分组', async () => {
  await useRepository(async ({ db, repository }) => {
    await repository.resetForNewScan(makeScan());
    const page = {
      scanId: 'scan-1',
      folderId: 'root',
      entries: [
        makeFile('same-file', { duplicateKey: 'g-same', sizeBytes: 17 }),
        makeFolder('same-folder')
      ],
      nextPageToken: 'same-cursor'
    };

    await repository.commitScanPage(page);
    await repository.commitScanPage(page);

    assert.equal(await repository.countFiles('scan-1'), 1);
    const scan = await repository.getScan('scan-1');
    assert.equal(scan.fileCount, 1);
    assert.equal(scan.folderCount, 2);
    const tx = db.transaction('duplicateGroups');
    assert.deepEqual(
      await requestResult(tx.objectStore('duplicateGroups').get(['scan-1', 'g-same'])),
      { scanId: 'scan-1', duplicateKey: 'g-same', memberCount: 1, totalSizeBytes: 17 }
    );
    await transactionDone(tx);
  });
});

test('同文件 ID 元数据变化时从旧分组扣除并加入新分组', async () => {
  await useRepository(async ({ db, repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: 'cursor-1',
      entries: [makeFile('moving-file', { duplicateKey: 'g-old', sizeBytes: 11 })]
    });
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: 'cursor-2',
      entries: [makeFile('moving-file', { duplicateKey: 'g-new', sizeBytes: 25 })]
    });

    assert.equal((await repository.getScan('scan-1')).fileCount, 1);
    const tx = db.transaction(['files', 'duplicateGroups']);
    assert.equal(
      await requestResult(tx.objectStore('duplicateGroups').get(['scan-1', 'g-old'])),
      undefined
    );
    assert.deepEqual(
      await requestResult(tx.objectStore('duplicateGroups').get(['scan-1', 'g-new'])),
      { scanId: 'scan-1', duplicateKey: 'g-new', memberCount: 1, totalSizeBytes: 25 }
    );
    assert.equal(
      (await requestResult(tx.objectStore('files').get(['scan-1', 'moving-file']))).sizeBytes,
      25
    );
    await transactionDone(tx);
  });
});

test('100001 条文件通过索引计数且不读取全库', { timeout: 120_000 }, async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan('large-scan'));
    const total = 100_001;
    const pageSize = 1_000;
    for (let offset = 0; offset < total; offset += pageSize) {
      const entries = [];
      for (let index = offset; index < Math.min(offset + pageSize, total); index += 1) {
        entries.push(makeFile(`large-${index}`));
      }
      await repository.commitScanPage({
        scanId: 'large-scan',
        folderId: 'root',
        entries,
        nextPageToken: offset + pageSize < total ? `page-${offset + pageSize}` : null
      });
    }

    assert.equal(await repository.countFiles('large-scan'), 100_001);
    assert.equal((await repository.getScan('large-scan')).fileCount, 100_001);
  });
});

test('完成扫描清理单成员分组并以游标分页返回组和成员', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: null,
      entries: [
        makeFile('a1', { duplicateKey: 'g-a', fullPath: '/a/1' }),
        makeFile('a2', { duplicateKey: 'g-a', fullPath: '/a/2' }),
        makeFile('a3', { duplicateKey: 'g-a', fullPath: '/a/3' }),
        makeFile('b1', { duplicateKey: 'g-b', fullPath: '/b/1' }),
        makeFile('b2', { duplicateKey: 'g-b', fullPath: '/b/2' }),
        makeFile('single', { duplicateKey: 'g-single' })
      ]
    });

    const scan = await repository.finalizeScan('scan-1');
    assert.equal(scan.status, 'ready');
    assert.equal(scan.duplicateGroupCount, 2);
    assert.equal(scan.duplicateFileCount, 5);

    const first = await repository.listGroupsPage({ scanId: 'scan-1', limit: 1 });
    assert.equal(first.groups.length, 1);
    assert.equal(first.groups[0].duplicateKey, 'g-a');
    assert.deepEqual(first.groups[0].members.map(member => member.id), ['a1', 'a2', 'a3']);
    assert.equal(first.nextCursor, 'g-a');

    const second = await repository.listGroupsPage({
      scanId: 'scan-1', limit: 100, afterDuplicateKey: first.nextCursor
    });
    assert.deepEqual(second.groups.map(group => group.duplicateKey), ['g-b']);
    assert.equal(second.nextCursor, null);
  });
});

test('批量选择替换旧选择且手工选择更新汇总', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: null,
      entries: [
        makeFile('a1', { duplicateKey: 'g-a', fullPath: '/a/1', sizeBytes: 11 }),
        makeFile('a2', { duplicateKey: 'g-a', fullPath: '/a/2', sizeBytes: 12 }),
        makeFile('a3', { duplicateKey: 'g-a', fullPath: '/a/3', sizeBytes: 13 }),
        makeFile('b1', { duplicateKey: 'g-b', fullPath: '/b/1', sizeBytes: 21 }),
        makeFile('b2', { duplicateKey: 'g-b', fullPath: '/b/2', sizeBytes: 22 })
      ]
    });
    await repository.finalizeScan('scan-1');

    await repository.replaceSelection('scan-1', 'first', 'asc');
    assert.deepEqual(await repository.getSelectionSummary('scan-1'), {
      selectedCount: 2, selectedBytes: 32
    });

    await repository.setManualSelection('scan-1', 'a2', true);
    await repository.setManualSelection('scan-1', 'b1', false);
    assert.deepEqual(await repository.getSelectionSummary('scan-1'), {
      selectedCount: 2, selectedBytes: 23
    });

    await repository.replaceSelection('scan-1', 'non-first', 'desc');
    assert.deepEqual(await repository.getSelectionSummary('scan-1'), {
      selectedCount: 3, selectedBytes: 44
    });
  });
});

test('取消全部选择原子清空汇总并保持 ready', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: null,
      entries: [
        makeFile('a1', { duplicateKey: 'g-a', fullPath: '/a/1', sizeBytes: 10 }),
        makeFile('a2', { duplicateKey: 'g-a', fullPath: '/a/2', sizeBytes: 20 }),
        makeFile('b1', { duplicateKey: 'g-b', fullPath: '/b/1', sizeBytes: 30 }),
        makeFile('b2', { duplicateKey: 'g-b', fullPath: '/b/2', sizeBytes: 40 })
      ]
    });
    await repository.finalizeScan('scan-1');
    await repository.replaceSelection('scan-1', 'non-first', 'asc');
    const before = await repository.getScan('scan-1');
    const selectedPage = await repository.listGroupsPage({ scanId: 'scan-1', limit: 100 });
    assert.deepEqual(
      selectedPage.groups.flatMap(group => group.members.map(member => [member.id, member.selected])),
      [['a1', false], ['a2', true], ['b1', false], ['b2', true]]
    );

    assert.deepEqual(await repository.clearSelection('scan-1'), {
      selectedCount: 0,
      selectedBytes: 0
    });
    assert.deepEqual(await repository.getSelectionSummary('scan-1'), {
      selectedCount: 0,
      selectedBytes: 0
    });
    const after = await repository.getScan('scan-1');
    assert.equal(after.selectionState, 'ready');
    assert.equal(after.selectionGeneration, before.selectionGeneration + 1);
    const clearedPage = await repository.listGroupsPage({ scanId: 'scan-1', limit: 100 });
    assert.ok(clearedPage.groups.every(group => group.members.every(member => !member.selected)));
  });
});

test('批量选择构建期间拒绝创建任务并在 ready 后冻结完整选择', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: null,
      entries: [
        makeFile('a1', { duplicateKey: 'g-a', fullPath: '/a/1' }),
        makeFile('a2', { duplicateKey: 'g-a', fullPath: '/a/2' }),
        makeFile('a3', { duplicateKey: 'g-a', fullPath: '/a/3' })
      ]
    });
    await repository.finalizeScan('scan-1');
    await repository.setManualSelection('scan-1', 'a1', true);

    const replacing = repository.replaceSelection('scan-1', 'non-first', 'asc');
    try {
      await assert.rejects(
        repository.createTrashJob({ id: 'unstable-job', scanId: 'scan-1' }),
        /选择.*构建/
      );
    } finally {
      await replacing;
    }

    assert.equal((await repository.getScan('scan-1')).selectionState, 'ready');
    const job = await repository.createTrashJob({ id: 'stable-job', scanId: 'scan-1' });
    assert.equal(job.candidateCount, 2);
    assert.deepEqual(
      (await repository.takeTrashCandidates('stable-job', 10)).map(target => target.fileId),
      ['a2', 'a3']
    );
  });
});

test('批量选择中途失败后保持 building 并拒绝创建任务直到重建成功', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: null,
      entries: [
        makeFile('a1', { duplicateKey: 'g-a', fullPath: '/a/1' }),
        makeFile('a2', { duplicateKey: 'g-a', fullPath: '/a/2' }),
        makeFile('a3', { duplicateKey: 'g-a', fullPath: '/a/3' })
      ]
    });
    await repository.finalizeScan('scan-1');

    const originalPut = IDBObjectStore.prototype.put;
    let injected = false;
    IDBObjectStore.prototype.put = function (...args) {
      const [value] = args;
      if (this.name === 'selection' && value?.fileId === 'a3' && !injected) {
        injected = true;
        throw new DOMException('注入选择写入失败', 'AbortError');
      }
      return originalPut.apply(this, args);
    };
    try {
      await assert.rejects(
        repository.replaceSelection('scan-1', 'non-first', 'asc'),
        /注入选择写入失败/
      );
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }

    assert.equal((await repository.getScan('scan-1')).selectionState, 'building');
    await assert.rejects(
      repository.createTrashJob({ id: 'failed-build-job', scanId: 'scan-1' }),
      /选择.*构建/
    );

    await repository.replaceSelection('scan-1', 'non-first', 'asc');
    assert.equal((await repository.getScan('scan-1')).selectionState, 'ready');
    const job = await repository.createTrashJob({ id: 'rebuilt-job', scanId: 'scan-1' });
    assert.equal(job.candidateCount, 2);
  });
});

test('旧 generation 的后续批次不能在新 generation ready 后污染选择', { timeout: 30_000 }, async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    const entries = [];
    for (let index = 0; index < 1_002; index += 1) {
      const id = `f${String(index).padStart(4, '0')}`;
      entries.push(makeFile(id, { duplicateKey: 'large-group', fullPath: `/${id}` }));
    }
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: null, entries
    });
    await repository.finalizeScan('scan-1');

    const originalPut = IDBObjectStore.prototype.put;
    let releaseOldBatch;
    const oldBatchGate = new Promise(resolve => { releaseOldBatch = resolve; });
    let reportPaused;
    const oldBatchPaused = new Promise(resolve => { reportPaused = resolve; });
    let intercepted = false;
    IDBObjectStore.prototype.put = function (...args) {
      const request = originalPut.apply(this, args);
      const [value] = args;
      if (this.name !== 'selection' || value?.fileId !== 'f0500' || intercepted) {
        return request;
      }
      intercepted = true;
      return new Proxy(request, {
        get(target, property) {
          return Reflect.get(target, property, target);
        },
        set(target, property, handler) {
          if (property === 'onsuccess') {
            target.onsuccess = event => {
              reportPaused();
              oldBatchGate.then(() => handler.call(target, event));
            };
          } else {
            Reflect.set(target, property, handler, target);
          }
          return true;
        }
      });
    };

    let oldResult;
    try {
      const oldReplacement = repository.replaceSelection('scan-1', 'non-first', 'asc');
      await oldBatchPaused;
      await repository.replaceSelection('scan-1', 'first', 'asc');
      releaseOldBatch();
      oldResult = await oldReplacement.then(
        () => ({ status: 'fulfilled' }),
        error => ({ status: 'rejected', error })
      );
    } finally {
      releaseOldBatch?.();
      IDBObjectStore.prototype.put = originalPut;
    }

    assert.equal(oldResult.status, 'rejected');
    assert.match(oldResult.error.message, /选择构建版本已过期/);
    assert.deepEqual(await repository.getSelectionSummary('scan-1'), {
      selectedCount: 1,
      selectedBytes: 10
    });
  });
});

test('删除任务跳过已有结果并可恢复、重试、更新和取消', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: null,
      entries: [makeFile('a1'), makeFile('a2')]
    });
    await repository.setManualSelection('scan-1', 'a1', true);
    await repository.setManualSelection('scan-1', 'a2', true);

    await repository.createTrashJob({
      id: 'job-1', scanId: 'scan-1', status: 'pending', createdAt: '2026-08-07T01:00:00.000Z'
    });
    assert.deepEqual((await repository.takeTrashCandidates('job-1', 1)).map(target => target.fileId), ['a1']);

    await repository.recordTrashResults('job-1', [
      { fileId: 'a1', status: 'trashed', completedAt: '2026-08-07T01:01:00.000Z' }
    ]);
    assert.deepEqual((await repository.takeTrashCandidates('job-1', 10)).map(target => target.fileId), ['a2']);

    await repository.saveJobRetry('job-1', { fileId: 'a2', attempts: 1, nextAt: 'later' });
    assert.equal((await repository.getJob('job-1')).retry.fileId, 'a2');
    assert.deepEqual((await repository.listResumableJobs()).map(job => job.id), ['job-1']);

    await repository.clearJobRetry('job-1');
    await repository.updateJob('job-1', { status: 'running', processedCount: 1 });
    assert.equal((await repository.getJob('job-1')).retry, undefined);
    assert.equal((await repository.getJob('job-1')).processedCount, 1);

    await repository.cancelJob('job-1');
    assert.equal((await repository.getJob('job-1')).status, 'cancelled');
    assert.deepEqual(await repository.takeTrashCandidates('job-1', 10), []);
    assert.deepEqual(await repository.listResumableJobs(), []);
  });
});

test('cancelled 是终态且迟到的完成更新不能覆盖取消状态', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.createTrashJob({ id: 'cancel-race-job', scanId: 'scan-1' });
    await repository.updateJob('cancel-race-job', { status: 'running' });
    await repository.cancelJob('cancel-race-job');

    const lateCompletion = await repository.updateJob('cancel-race-job', {
      status: 'completed',
      completedAt: '2026-08-08T00:00:00.000Z'
    });

    assert.equal(lateCompletion.status, 'cancelled');
    assert.equal((await repository.getJob('cancel-race-job')).status, 'cancelled');
  });
});

test('删除任务冻结候选快照且新扫描清空选择后仍可恢复', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan('old-scan'));
    await repository.commitScanPage({
      scanId: 'old-scan', folderId: 'root', nextPageToken: null,
      entries: [makeFile('frozen', { fullPath: '/old/frozen.mkv', sizeBytes: 99 })]
    });
    await repository.setManualSelection('old-scan', 'frozen', true);
    await repository.createTrashJob({
      id: 'frozen-job', scanId: 'old-scan', status: 'pending'
    });

    await repository.resetForNewScan(makeScan('new-scan'));

    const candidates = await repository.takeTrashCandidates('frozen-job', 10);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].fileId, 'frozen');
    assert.equal(candidates[0].fullPath, '/old/frozen.mkv');
    assert.equal(candidates[0].sizeBytes, 99);
  });
});

test('删除候选只返回冻结复核所需的五个稳定字段', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: null,
      entries: [makeFile('target', {
        fullPath: '/folder/target.mkv',
        checksum: { type: 'md5', value: 'ABC123' },
        duplicateKey: 'md5:ABC123:77',
        sizeBytes: 77
      })]
    });
    await repository.setManualSelection('scan-1', 'target', true);
    await repository.createTrashJob({ id: 'target-job', scanId: 'scan-1' });

    assert.deepEqual(await repository.takeTrashCandidates('target-job', 50), [{
      fileId: 'target',
      fullPath: '/folder/target.mkv',
      checksumType: 'md5',
      checksumValue: 'ABC123',
      sizeBytes: 77
    }]);
  });
});

test('100001 条任务快照只通过状态索引访问最后 50 个 pending 候选', { timeout: 120_000 }, async () => {
  await useRepository(async ({ db, repository }) => {
    const total = 100_001;
    const pendingStart = total - 50;
    const tx = db.transaction(['jobs', 'trashResults'], 'readwrite');
    tx.objectStore('jobs').put({ id: 'large-job', scanId: 'large-scan', status: 'pending' });
    const results = tx.objectStore('trashResults');
    for (let index = 0; index < total; index += 1) {
      const fileId = `file-${String(index).padStart(6, '0')}`;
      results.put({
        jobId: 'large-job',
        fileId,
        status: index < pendingStart ? 'trashed' : 'pending',
        candidate: {
          fileId,
          fullPath: `/${fileId}`,
          checksumType: 'md5',
          checksumValue: fileId,
          sizeBytes: index
        }
      });
    }
    await transactionDone(tx);

    const originalContinue = IDBCursor.prototype.continue;
    let continueCount = 0;
    IDBCursor.prototype.continue = function (...args) {
      continueCount += 1;
      return originalContinue.apply(this, args);
    };
    let candidates;
    try {
      candidates = await repository.takeTrashCandidates('large-job', 50);
    } finally {
      IDBCursor.prototype.continue = originalContinue;
    }

    assert.equal(candidates.length, 50);
    assert.equal(candidates[0].fileId, 'file-099951');
    assert.equal(candidates.at(-1).fileId, 'file-100000');
    assert.equal(continueCount <= 50, true, `游标推进 ${continueCount} 次`);
  });
});

test('删除结果按状态差量计数且重复提交和失败重试幂等', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: null,
      entries: [makeFile('retry-file'), makeFile('success-file')]
    });
    await repository.setManualSelection('scan-1', 'retry-file', true);
    await repository.setManualSelection('scan-1', 'success-file', true);
    await repository.createTrashJob({ id: 'delta-job', scanId: 'scan-1' });

    await repository.recordTrashResults('delta-job', [
      { fileId: 'retry-file', status: 'failed', error: 'temporary' }
    ]);
    assert.equal((await repository.getJob('delta-job')).processedCount, 1);
    assert.equal((await repository.getJob('delta-job')).failedCount, 1);

    await repository.recordTrashResults('delta-job', [
      { fileId: 'retry-file', status: 'failed', error: 'temporary' }
    ]);
    assert.equal((await repository.getJob('delta-job')).processedCount, 1);
    assert.equal((await repository.getJob('delta-job')).failedCount, 1);

    await repository.recordTrashResults('delta-job', [
      { fileId: 'retry-file', status: 'trashed' },
      { fileId: 'success-file', status: 'trashed' }
    ]);
    assert.equal((await repository.getJob('delta-job')).processedCount, 2);
    assert.equal((await repository.getJob('delta-job')).failedCount, 0);

    await repository.recordTrashResults('delta-job', [
      { fileId: 'retry-file', status: 'trashed' }
    ]);
    assert.equal((await repository.getJob('delta-job')).processedCount, 2);
    assert.equal((await repository.getJob('delta-job')).failedCount, 0);
  });
});

test('安全跳过与真实失败分别计数且状态变化保持差量幂等', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: null,
      entries: [
        makeFile('trashed-file'),
        makeFile('missing-file'),
        makeFile('changed-file'),
        makeFile('failed-file')
      ]
    });
    for (const fileId of ['trashed-file', 'missing-file', 'changed-file', 'failed-file']) {
      await repository.setManualSelection('scan-1', fileId, true);
    }
    await repository.createTrashJob({ id: 'classified-job', scanId: 'scan-1' });

    await repository.recordTrashResults('classified-job', [
      { fileId: 'trashed-file', status: 'trashed' },
      { fileId: 'missing-file', status: 'missing' },
      { fileId: 'changed-file', status: 'checksum-changed' },
      { fileId: 'failed-file', status: 'failed', reason: 'permission-denied' }
    ]);

    let job = await repository.getJob('classified-job');
    assert.equal(job.processedCount, 4);
    assert.equal(job.skippedCount, 2);
    assert.equal(job.failedCount, 1);

    await repository.recordTrashResults('classified-job', [
      { fileId: 'missing-file', status: 'trashed' },
      { fileId: 'failed-file', status: 'failed', reason: 'permission-denied' }
    ]);

    job = await repository.getJob('classified-job');
    assert.equal(job.processedCount, 4);
    assert.equal(job.skippedCount, 1);
    assert.equal(job.failedCount, 1);
  });
});

test('首次读取旧删除任务会按持久化结果修正历史错误计数', async () => {
  await useRepository(async ({ db, repository }) => {
    const transaction = db.transaction(['jobs', 'trashResults'], 'readwrite');
    transaction.objectStore('jobs').put({
      id: 'legacy-count-job',
      scanId: 'legacy-scan',
      type: 'trash',
      status: 'running',
      candidateCount: 4,
      processedCount: 3,
      failedCount: 3
    });
    for (const result of [
      { fileId: 'already', status: 'already-trashed' },
      { fileId: 'missing', status: 'missing' },
      { fileId: 'failed', status: 'failed', reason: 'permission-denied' },
      { fileId: 'pending', status: 'pending' }
    ]) {
      transaction.objectStore('trashResults').put({
        jobId: 'legacy-count-job',
        ...result
      });
    }
    await transactionDone(transaction);

    const repaired = await repository.getJob('legacy-count-job');
    assert.equal(repaired.processedCount, 3);
    assert.equal(repaired.skippedCount, 2);
    assert.equal(repaired.failedCount, 1);

    const reopened = await repository.getJob('legacy-count-job');
    assert.equal(reopened.processedCount, 3);
    assert.equal(reopened.skippedCount, 2);
    assert.equal(reopened.failedCount, 1);
  });
});

test('删除计数兼容读取绝不改写扫描协调任务', async () => {
  await useRepository(async ({ db, repository }) => {
    const scanJob = {
      id: 'legacy-scan-job',
      scanId: 'legacy-scan-job',
      type: 'scan',
      status: 'failed',
      processedCount: 17,
      failedCount: 3,
      lastError: 'permission_denied'
    };
    const transaction = db.transaction('jobs', 'readwrite');
    transaction.objectStore('jobs').put(scanJob);
    await transactionDone(transaction);

    assert.deepEqual(await repository.getJob('legacy-scan-job'), scanJob);

    const stored = await requestResult(
      db.transaction('jobs', 'readonly').objectStore('jobs').get('legacy-scan-job')
    );
    assert.deepEqual(stored, scanJob);
  });
});

test('retry-wait 只作为任务状态且单项候选保持 pending 可再次领取', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: null,
      entries: [makeFile('retry-later')]
    });
    await repository.setManualSelection('scan-1', 'retry-later', true);
    await repository.createTrashJob({ id: 'retry-job', scanId: 'scan-1' });
    await repository.updateJob('retry-job', { status: 'retry-wait' });

    await repository.recordTrashResults('retry-job', [
      { fileId: 'retry-later', status: 'retry-wait', retryAt: 123 }
    ]);

    const job = await repository.getJob('retry-job');
    assert.equal(job.status, 'retry-wait');
    assert.equal(job.processedCount, 0);
    assert.equal(job.failedCount, 0);
    assert.deepEqual(
      (await repository.takeTrashCandidates('retry-job', 50)).map(target => target.fileId),
      ['retry-later']
    );
  });
});

test('失败候选原子重排队且不改变 trashed 和原 pending 候选', async () => {
  await useRepository(async ({ db, repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: null,
      entries: [makeFile('failed-file'), makeFile('pending-file'), makeFile('trashed-file')]
    });
    for (const fileId of ['failed-file', 'pending-file', 'trashed-file']) {
      await repository.setManualSelection('scan-1', fileId, true);
    }
    await repository.createTrashJob({
      id: 'requeue-job',
      scanId: 'scan-1',
      status: 'running',
      marker: 'preserved'
    });
    await repository.recordTrashResults('requeue-job', [
      { fileId: 'failed-file', status: 'failed', error: 'temporary' },
      { fileId: 'trashed-file', status: 'trashed' }
    ]);
    await repository.updateJob('requeue-job', {
      status: 'retry-wait',
      retry: { attempts: 2 },
      nextRetryAt: 12345
    });

    const updated = await repository.requeueFailedTrash('requeue-job');
    assert.equal(updated.status, 'pending');
    assert.equal(updated.processedCount, 1);
    assert.equal(updated.failedCount, 0);
    assert.equal(updated.retry, undefined);
    assert.equal(updated.nextRetryAt, undefined);
    assert.equal(updated.marker, 'preserved');

    const tx = db.transaction('trashResults');
    const results = tx.objectStore('trashResults');
    assert.equal((await requestResult(results.get(['requeue-job', 'failed-file']))).status, 'pending');
    assert.equal((await requestResult(results.get(['requeue-job', 'pending-file']))).status, 'pending');
    assert.equal((await requestResult(results.get(['requeue-job', 'trashed-file']))).status, 'trashed');
    await transactionDone(tx);

    assert.deepEqual(
      (await repository.takeTrashCandidates('requeue-job', 50))
        .map(target => target.fileId)
        .sort(),
      ['failed-file', 'pending-file']
    );

    const repeated = await repository.requeueFailedTrash('requeue-job');
    assert.deepEqual(repeated, updated);
  });
});

test('cancelled 任务调用失败重排队仍保持任务和结果不变', async () => {
  await useRepository(async ({ db, repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: null,
      entries: [makeFile('cancelled-failed')]
    });
    await repository.setManualSelection('scan-1', 'cancelled-failed', true);
    await repository.createTrashJob({
      id: 'cancelled-requeue-job',
      scanId: 'scan-1',
      status: 'running'
    });
    await repository.recordTrashResults('cancelled-requeue-job', [
      { fileId: 'cancelled-failed', status: 'failed', error: 'temporary' }
    ]);
    await repository.cancelJob('cancelled-requeue-job');

    const before = await repository.getJob('cancelled-requeue-job');
    const returned = await repository.requeueFailedTrash('cancelled-requeue-job');

    assert.deepEqual(returned, before);
    assert.deepEqual(await repository.getJob('cancelled-requeue-job'), before);
    const transaction = db.transaction('trashResults');
    assert.equal(
      (await requestResult(
        transaction.objectStore('trashResults').get(['cancelled-requeue-job', 'cancelled-failed'])
      )).status,
      'failed'
    );
    await transactionDone(transaction);
  });
});
