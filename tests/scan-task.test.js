import assert from 'node:assert/strict';
import test from 'node:test';

import { IDBObjectStore } from 'fake-indexeddb';

import { ApiRequestError } from '../api/errors.js';
import { processNextScanPage, startNewScan } from '../tasks/scan-task.js';
import {
  makeFile,
  makeScan,
  requestResult,
  transactionDone,
  useRepository
} from './helpers/repository-fixture.js';

function rawFile(id, overrides = {}) {
  return {
    id,
    kind: 'drive#file',
    name: `${id}.mkv`,
    parent_id: 'root',
    size: '10',
    hash: `hash-${id}`,
    md5_checksum: '',
    trashed: false,
    phase: 'PHASE_TYPE_COMPLETE',
    ...overrides
  };
}

function rawFolder(id, name, parentId = 'root') {
  return {
    id,
    kind: 'drive#folder',
    name,
    parent_id: parentId,
    size: '0',
    hash: '',
    md5_checksum: '',
    trashed: false,
    phase: 'PHASE_TYPE_COMPLETE'
  };
}

function withDownloadGetterTraps(entry) {
  for (const field of ['web_content_link', 'links', 'medias']) {
    Object.defineProperty(entry, field, {
      enumerable: true,
      get() {
        throw new Error(`禁止读取下载字段 ${field}`);
      }
    });
  }
  return entry;
}

function createRoutingClient(routes) {
  const calls = [];
  return {
    calls,
    async listFolderPage({ parentId, pageToken }) {
      calls.push({ parentId, pageToken });
      const key = `${parentId}|${pageToken || ''}`;
      const page = routes.get(key);
      if (!page) throw new Error(`缺少扫描页夹具 ${key}`);
      return page;
    }
  };
}

async function runToTerminal({ repo, client, scanId, limit = 20 }) {
  for (let step = 0; step < limit; step += 1) {
    const result = await processNextScanPage({ repo, client, scanId });
    if (result.state !== 'continue') return result;
  }
  throw new Error(`扫描在 ${limit} 步内没有结束`);
}

test('新扫描清空旧索引，从仓储 root sentinel 请求 PikPak 根目录并提交当前页游标', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan('old-scan'));
    await repository.commitScanPage({
      scanId: 'old-scan',
      folderId: 'root',
      entries: [makeFile('old-file')],
      nextPageToken: null,
      missingChecksumCount: 0
    });

    const files = Array.from({ length: 500 }, (_, index) => rawFile(`file-${index}`));
    const client = createRoutingClient(new Map([
      ['|', { files, nextPageToken: 'p2' }]
    ]));
    const committedPages = [];
    const repo = {
      ...repository,
      async commitScanPage(page) {
        committedPages.push(page);
        return repository.commitScanPage(page);
      }
    };

    await startNewScan({ repo, scanId: 'new-scan', nowMs: 200 });
    assert.deepEqual(
      await processNextScanPage({ repo, client, scanId: 'new-scan' }),
      { state: 'continue' }
    );

    assert.equal(await repository.getScan('old-scan'), undefined);
    assert.equal(await repository.countFiles('old-scan'), 0);
    assert.deepEqual(client.calls, [{ parentId: '', pageToken: null }]);
    assert.equal(committedPages.length, 1);
    assert.equal(committedPages[0].folderId, 'root');
    assert.equal(committedPages[0].nextPageToken, 'p2');
    assert.equal(committedPages[0].missingChecksumCount, 0);
    assert.equal(Object.hasOwn(committedPages[0], 'folder'), false);
    assert.deepEqual(await repository.getFolder('new-scan', 'root'), {
      scanId: 'new-scan',
      folderId: 'root',
      fullPath: '/',
      pageToken: 'p2',
      state: 'pending'
    });
    assert.equal(await repository.countFiles('new-scan'), 500);
    assert.equal((await repository.getScan('new-scan')).startedAt, new Date(200).toISOString());
  });
});

test('递归扫描多页、多层和空目录，缺校验值只计数不入组，完成后默认正序选中非首项', async () => {
  await useRepository(async ({ db, repository }) => {
    const duplicateFile10 = withDownloadGetterTraps(rawFile('file10', {
      name: 'file10.mkv',
      hash: 'same-gcid'
    }));
    const client = createRoutingClient(new Map([
      ['|', {
        files: [
          duplicateFile10,
          rawFile('missing', { hash: '', md5_checksum: '' }),
          rawFolder('z-videos', 'Videos'),
          rawFolder('zz-empty', 'Empty')
        ],
        nextPageToken: 'root-p2'
      }],
      ['|root-p2', {
        files: [
          rawFile('file2', { name: 'file2.mkv', hash: 'same-gcid' }),
          rawFile('unique')
        ],
        nextPageToken: ''
      }],
      ['z-videos|', {
        files: [
          rawFile('video-only', { parent_id: 'z-videos' }),
          rawFolder('zz-deep', 'Deep', 'z-videos')
        ],
        nextPageToken: ''
      }],
      ['zz-empty|', { files: [], nextPageToken: '' }],
      ['zz-deep|', {
        files: [rawFile('deep-only', { parent_id: 'zz-deep' })],
        nextPageToken: ''
      }]
    ]));

    await startNewScan({ repo: repository, scanId: 'scan-all', nowMs: 1_000 });
    assert.deepEqual(
      await runToTerminal({ repo: repository, client, scanId: 'scan-all' }),
      { state: 'complete' }
    );

    assert.deepEqual(
      new Set(client.calls.map(({ parentId, pageToken }) => `${parentId}|${pageToken || ''}`)),
      new Set(['|', '|root-p2', 'z-videos|', 'zz-empty|', 'zz-deep|'])
    );
    assert.equal(client.calls.length, 5);
    assert.equal(await repository.countFiles('scan-all'), 6);
    const scan = await repository.getScan('scan-all');
    assert.equal(scan.status, 'ready');
    assert.equal(scan.folderCount, 4);
    assert.equal(scan.missingChecksumCount, 1);
    assert.equal(scan.duplicateGroupCount, 1);
    assert.equal(scan.duplicateFileCount, 2);

    const groups = await repository.listGroupsPage({ scanId: 'scan-all', limit: 100 });
    assert.equal(groups.groups.length, 1);
    assert.deepEqual(
      new Set(groups.groups[0].members.map(({ id }) => id)),
      new Set(['file2', 'file10'])
    );
    assert.equal(groups.groups[0].members.some(({ id }) => id === 'missing'), false);

    assert.deepEqual(await repository.getFolder('scan-all', 'z-videos'), {
      scanId: 'scan-all', folderId: 'z-videos', fullPath: '/Videos', pageToken: '', state: 'complete'
    });
    assert.deepEqual(await repository.getFolder('scan-all', 'zz-empty'), {
      scanId: 'scan-all', folderId: 'zz-empty', fullPath: '/Empty', pageToken: '', state: 'complete'
    });
    assert.deepEqual(await repository.getFolder('scan-all', 'zz-deep'), {
      scanId: 'scan-all', folderId: 'zz-deep', fullPath: '/Videos/Deep', pageToken: '', state: 'complete'
    });

    assert.deepEqual(await repository.getSelectionSummary('scan-all'), {
      selectedCount: 1,
      selectedBytes: 10
    });
    const selectionTransaction = db.transaction('selection');
    assert.deepEqual(
      await requestResult(selectionTransaction.objectStore('selection').get(['scan-all', 'file10'])),
      { scanId: 'scan-all', fileId: 'file10', selected: 1 }
    );
    assert.equal(
      await requestResult(selectionTransaction.objectStore('selection').get(['scan-all', 'file2'])),
      undefined
    );
    await transactionDone(selectionTransaction);
  });
});

test('默认选择失败时不发布 ready，重试成功后才完成并保留正确选择', async () => {
  await useRepository(async ({ repository }) => {
    const client = createRoutingClient(new Map([
      ['|', {
        files: [
          rawFile('file10', { name: 'file10.mkv', hash: 'same-gcid' }),
          rawFile('file2', { name: 'file2.mkv', hash: 'same-gcid' })
        ],
        nextPageToken: ''
      }]
    ]));
    let rejectSelection = true;
    let finalizeCalls = 0;
    const repo = {
      ...repository,
      async replaceSelection(...args) {
        if (rejectSelection) {
          rejectSelection = false;
          throw new Error('注入默认选择失败');
        }
        return repository.replaceSelection(...args);
      },
      async finalizeScan(...args) {
        finalizeCalls += 1;
        return repository.finalizeScan(...args);
      }
    };

    await startNewScan({ repo, scanId: 'selection-retry', nowMs: 1_500 });
    assert.deepEqual(
      await processNextScanPage({ repo, client, scanId: 'selection-retry' }),
      { state: 'continue' }
    );
    await assert.rejects(
      processNextScanPage({ repo, client, scanId: 'selection-retry' }),
      /注入默认选择失败/
    );

    assert.equal(finalizeCalls, 0);
    assert.equal((await repository.getScan('selection-retry')).status, 'scanning');
    assert.deepEqual(await repository.getSelectionSummary('selection-retry'), {
      selectedCount: 0,
      selectedBytes: 0
    });

    assert.deepEqual(
      await processNextScanPage({ repo, client, scanId: 'selection-retry' }),
      { state: 'complete' }
    );
    assert.equal(finalizeCalls, 1);
    assert.equal((await repository.getScan('selection-retry')).status, 'ready');
    assert.deepEqual(await repository.getSelectionSummary('selection-retry'), {
      selectedCount: 1,
      selectedBytes: 10
    });
  });
});

test('cancelRequested 在领取目录和发出请求前结束本次处理', async () => {
  await useRepository(async ({ db, repository }) => {
    await startNewScan({ repo: repository, scanId: 'cancelled-scan', nowMs: 2_000 });
    const scan = await repository.getScan('cancelled-scan');
    const transaction = db.transaction('scanRuns', 'readwrite');
    await requestResult(transaction.objectStore('scanRuns').put({ ...scan, cancelRequested: true }));
    await transactionDone(transaction);
    const client = {
      async listFolderPage() {
        throw new Error('取消后不得发出列表请求');
      }
    };

    assert.deepEqual(
      await processNextScanPage({ repo: repository, client, scanId: 'cancelled-scan' }),
      { state: 'cancelled' }
    );
    assert.equal((await repository.getFolder('cancelled-scan', 'root')).state, 'pending');
  });
});

test('扫描页事务失败后更换等价 repo facade 仍用同一目录和分页令牌重试', async () => {
  await useRepository(async ({ repository }) => {
    const client = createRoutingClient(new Map([
      ['|', {
        files: [rawFile('retry-file', { hash: '', md5_checksum: '' })],
        nextPageToken: ''
      }]
    ]));
    const firstFacade = { ...repository };
    const rebuiltFacade = { ...repository };
    await startNewScan({ repo: firstFacade, scanId: 'retry-scan', nowMs: 3_000 });

    const originalPut = IDBObjectStore.prototype.put;
    let injected = false;
    IDBObjectStore.prototype.put = function (...args) {
      const [value] = args;
      if (this.name === 'scanRuns' && value?.id === 'retry-scan' && value.fileCount === 1 && !injected) {
        injected = true;
        throw new DOMException('注入扫描页事务失败', 'AbortError');
      }
      return originalPut.apply(this, args);
    };
    try {
      await assert.rejects(
        processNextScanPage({ repo: firstFacade, client, scanId: 'retry-scan' }),
        /注入扫描页事务失败/
      );
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }

    assert.equal(await repository.countFiles('retry-scan'), 0);
    assert.equal((await repository.getScan('retry-scan')).missingChecksumCount, 0);
    assert.equal((await repository.getFolder('retry-scan', 'root')).state, 'processing');
    assert.deepEqual(
      await processNextScanPage({ repo: rebuiltFacade, client, scanId: 'retry-scan' }),
      { state: 'continue' }
    );
    assert.deepEqual(client.calls, [
      { parentId: '', pageToken: null },
      { parentId: '', pageToken: null }
    ]);
    assert.equal(await repository.countFiles('retry-scan'), 1);
    assert.equal((await repository.getScan('retry-scan')).missingChecksumCount, 1);
    assert.equal((await repository.getFolder('retry-scan', 'root')).state, 'complete');
    assert.deepEqual(
      await processNextScanPage({ repo: rebuiltFacade, client, scanId: 'retry-scan' }),
      { state: 'complete' }
    );
  });
});

test('claim 按 scanId 隔离，并在开始新扫描或取消时清理', async () => {
  const scans = new Map([
    ['claim-a', { id: 'claim-a', rootFolderId: 'root', cancelRequested: false }],
    ['claim-b', { id: 'claim-b', rootFolderId: 'root', cancelRequested: false }]
  ]);
  const nextFolders = new Map([
    ['claim-a', { folderId: 'old-a', fullPath: '/OldA', pageToken: 'a-page' }],
    ['claim-b', { folderId: 'old-b', fullPath: '/OldB', pageToken: 'b-page' }]
  ]);
  const repo = {
    async getScan(scanId) {
      return scans.get(scanId);
    },
    async takeNextFolder(scanId) {
      const folder = nextFolders.get(scanId) || null;
      nextFolders.delete(scanId);
      return folder;
    },
    async resetForNewScan(scan) {
      scans.set(scan.id, scan);
      nextFolders.set(scan.id, {
        folderId: scan.rootFolderId,
        fullPath: scan.rootPath,
        pageToken: null
      });
      return scan;
    }
  };
  const requestedParents = [];
  const failingClient = {
    async listFolderPage({ parentId }) {
      requestedParents.push(parentId);
      throw new Error('保留 claim');
    }
  };

  await assert.rejects(
    processNextScanPage({ repo, client: failingClient, scanId: 'claim-a' }),
    /保留 claim/
  );
  await assert.rejects(
    processNextScanPage({ repo, client: failingClient, scanId: 'claim-b' }),
    /保留 claim/
  );
  assert.deepEqual(requestedParents, ['old-a', 'old-b']);

  await startNewScan({ repo, scanId: 'claim-a', nowMs: 4_000 });
  await assert.rejects(
    processNextScanPage({ repo, client: failingClient, scanId: 'claim-a' }),
    /保留 claim/
  );
  assert.equal(requestedParents.at(-1), '');

  scans.get('claim-b').cancelRequested = true;
  assert.deepEqual(
    await processNextScanPage({ repo, client: failingClient, scanId: 'claim-b' }),
    { state: 'cancelled' }
  );
  scans.get('claim-b').cancelRequested = false;
  nextFolders.set('claim-b', { folderId: 'new-b', fullPath: '/NewB', pageToken: null });
  await assert.rejects(
    processNextScanPage({ repo, client: failingClient, scanId: 'claim-b' }),
    /保留 claim/
  );
  assert.equal(requestedParents.at(-1), 'new-b');

  scans.get('claim-a').cancelRequested = true;
  scans.get('claim-b').cancelRequested = true;
  await processNextScanPage({ repo, client: failingClient, scanId: 'claim-a' });
  await processNextScanPage({ repo, client: failingClient, scanId: 'claim-b' });
});

test('扫描 API 失败附加当前目录上下文但不保存页令牌值', async () => {
  const failure = new ApiRequestError('denied', {
    status: 403,
    reason: 'permission_denied'
  });
  const repo = {
    async getScan() {
      return { rootFolderId: 'root' };
    },
    async takeNextFolder() {
      return {
        folderId: 'folder-1',
        fullPath: '/Shared',
        pageToken: 'page-secret'
      };
    }
  };
  const client = {
    async listFolderPage() {
      throw failure;
    }
  };

  await assert.rejects(processNextScanPage({ repo, client, scanId: 'scan-context' }), (error) => {
    assert.deepEqual(error.diagnosticContext, {
      scanId: 'scan-context',
      folderId: 'folder-1',
      folderPath: '/Shared',
      hasPageToken: true
    });
    return true;
  });
});
