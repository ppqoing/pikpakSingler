import assert from 'node:assert/strict';
import test from 'node:test';

import { indexedDB, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';

import { openDedupDatabase } from '../storage/db.js';
import { createDedupRepository } from '../storage/dedup-repository.js';
import {
  makeFile,
  makeFolder,
  makeScan,
  requestResult,
  transactionDone,
  useRepository
} from './helpers/repository-fixture.js';

test('数据库创建全部仓库和关键索引', async () => {
  await useRepository(async ({ db }) => {
    assert.deepEqual([...db.objectStoreNames].sort(), [
      'duplicateGroups', 'files', 'folderQueue', 'jobs',
      'scanRuns', 'selection', 'trashResults'
    ]);

    const tx = db.transaction(['files', 'selection']);
    assert.equal(tx.objectStore('files').indexNames.contains('byScanDuplicate'), true);
    assert.equal(tx.objectStore('selection').indexNames.contains('byScanSelected'), true);
    await transactionDone(tx);
  });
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
      entries: [makeFile('must-rollback', { duplicateKey: 'g-a' }), invalidFile],
      nextPageToken: 'must-rollback-cursor'
    }));

    assert.equal(await repository.countFiles('scan-1'), 1);
    assert.equal((await repository.getScan('scan-1')).fileCount, 1);
    assert.equal((await repository.getFolder('scan-1', 'root')).pageToken, 'baseline-cursor');

    const tx = db.transaction('duplicateGroups');
    const group = await requestResult(tx.objectStore('duplicateGroups').get(['scan-1', 'g-a']));
    assert.equal(group.memberCount, 1);
    await transactionDone(tx);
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
      (await repository.takeTrashCandidates('stable-job', 10)).map(file => file.id),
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
    assert.deepEqual((await repository.takeTrashCandidates('job-1', 1)).map(file => file.id), ['a1']);

    await repository.recordTrashResults('job-1', [
      { fileId: 'a1', status: 'trashed', completedAt: '2026-08-07T01:01:00.000Z' }
    ]);
    assert.deepEqual((await repository.takeTrashCandidates('job-1', 10)).map(file => file.id), ['a2']);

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
    assert.equal(candidates[0].id, 'frozen');
    assert.equal(candidates[0].fullPath, '/old/frozen.mkv');
    assert.equal(candidates[0].sizeBytes, 99);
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
