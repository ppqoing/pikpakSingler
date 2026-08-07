import test from 'node:test';
import assert from 'node:assert/strict';

import { ApiRequestError } from '../api/errors.js';
import {
  createTrashJobFromSelection,
  processNextTrashBatch
} from '../tasks/trash-task.js';
import {
  makeFile,
  makeScan,
  requestResult,
  transactionDone,
  useRepository
} from './helpers/repository-fixture.js';

test('手动选中的整组全部进入删除任务冻结快照', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan('scan-all'));
    const duplicate = {
      checksum: { type: 'pikpak-gcid', value: 'same-gcid' },
      duplicateKey: 'pikpak-gcid:same-gcid:10'
    };
    await repository.commitScanPage({
      scanId: 'scan-all',
      folderId: 'root',
      nextPageToken: null,
      entries: [makeFile('f1', duplicate), makeFile('f2', duplicate)]
    });
    await repository.setManualSelection('scan-all', 'f1', true);
    await repository.setManualSelection('scan-all', 'f2', true);

    await createTrashJobFromSelection({
      repo: repository,
      scanId: 'scan-all',
      jobId: 'trash-all',
      nowMs: 1
    });

    assert.deepEqual(
      (await repository.takeTrashCandidates('trash-all', 50)).map(item => item.fileId).sort(),
      ['f1', 'f2']
    );
  });
});

test('逐项复核记录精确跳过状态且只把通过项送入唯一 trashFiles', async () => {
  await useRepository(async ({ db, repository }) => {
    const files = [
      makeFile('missing'),
      makeFile('already'),
      makeFile('kind'),
      makeFile('size'),
      makeFile('checksum'),
      makeFile('good')
    ];
    await seedSelectedJob(repository, files, 'trash-review');
    const trashCalls = [];
    const client = {
      async getFile(fileId) {
        if (fileId === 'missing') {
          throw new ApiRequestError('not found', { status: 404, reason: 'http-404' });
        }
        const current = toCurrent(files.find(file => file.id === fileId));
        if (fileId === 'already') current.trashed = true;
        if (fileId === 'kind') current.kind = 'drive#folder';
        if (fileId === 'size') current.size = '11';
        if (fileId === 'checksum') current.hash = 'changed-gcid';
        return current;
      },
      async trashFiles(fileIds) {
        trashCalls.push([...fileIds]);
      }
    };

    assert.deepEqual(
      await processNextTrashBatch({ repo: repository, client, jobId: 'trash-review' }),
      { state: 'complete' }
    );
    assert.deepEqual(trashCalls, [['good']]);
    assert.deepEqual(await resultStatuses(db, 'trash-review', files.map(file => file.id)), {
      missing: 'missing',
      already: 'already-trashed',
      kind: 'kind-changed',
      size: 'size-changed',
      checksum: 'checksum-changed',
      good: 'trashed'
    });
  });
});

test('终止性逐项错误记录 failed 且不阻止其他通过项进入回收站', async () => {
  await useRepository(async ({ db, repository }) => {
    const failed = makeFile('failed');
    const good = makeFile('good');
    await seedSelectedJob(repository, [failed, good], 'trash-terminal');
    const trashCalls = [];
    const client = {
      async getFile(fileId) {
        if (fileId === 'failed') {
          throw new ApiRequestError('forbidden', { status: 403, reason: 'http-403' });
        }
        return toCurrent(good);
      },
      async trashFiles(fileIds) {
        trashCalls.push([...fileIds]);
      }
    };

    assert.deepEqual(
      await processNextTrashBatch({ repo: repository, client, jobId: 'trash-terminal' }),
      { state: 'complete' }
    );
    assert.deepEqual(trashCalls, [['good']]);
    assert.equal((await readTrashResult(db, 'trash-terminal', 'failed')).status, 'failed');
  });
});

test('默认每批 50 项且成功项重复运行不会再次提交', async () => {
  await useRepository(async ({ repository }) => {
    const files = Array.from({ length: 51 }, (_, index) => makeFile(`f${String(index).padStart(2, '0')}`));
    await seedSelectedJob(repository, files, 'trash-batches');
    const byId = new Map(files.map(file => [file.id, file]));
    const trashCalls = [];
    const client = {
      async getFile(fileId) {
        return toCurrent(byId.get(fileId));
      },
      async trashFiles(fileIds) {
        trashCalls.push([...fileIds]);
      }
    };

    assert.deepEqual(
      await processNextTrashBatch({ repo: repository, client, jobId: 'trash-batches' }),
      { state: 'continue' }
    );
    assert.equal(trashCalls.length, 1);
    assert.equal(trashCalls[0].length, 50);

    assert.deepEqual(
      await processNextTrashBatch({ repo: repository, client, jobId: 'trash-batches' }),
      { state: 'complete' }
    );
    assert.equal(trashCalls.length, 2);
    assert.deepEqual(trashCalls[1], ['f50']);

    assert.deepEqual(
      await processNextTrashBatch({ repo: repository, client, jobId: 'trash-batches' }),
      { state: 'complete' }
    );
    assert.equal(trashCalls.length, 2);
  });
});

test('可重试 getFile 异常原样抛出并保持候选 pending 供 retry-wait 作业恢复', async () => {
  await useRepository(async ({ db, repository }) => {
    const file = makeFile('retry-review');
    await seedSelectedJob(repository, [file], 'trash-retry-review');
    const retryable = new ApiRequestError('temporarily unavailable', {
      status: 503,
      reason: 'http-503'
    });
    let attempts = 0;
    const trashCalls = [];
    const client = {
      async getFile() {
        attempts += 1;
        if (attempts === 1) throw retryable;
        return toCurrent(file);
      },
      async trashFiles(fileIds) {
        trashCalls.push([...fileIds]);
      }
    };

    await assert.rejects(
      processNextTrashBatch({ repo: repository, client, jobId: 'trash-retry-review' }),
      error => error === retryable
    );
    assert.equal((await readTrashResult(db, 'trash-retry-review', file.id)).status, 'pending');
    assert.notEqual((await repository.getJob('trash-retry-review')).status, 'completed');
    assert.deepEqual(trashCalls, []);

    await repository.updateJob('trash-retry-review', { status: 'retry-wait' });
    assert.equal((await repository.getJob('trash-retry-review')).status, 'retry-wait');
    await repository.updateJob('trash-retry-review', { status: 'running' });
    assert.deepEqual(
      await processNextTrashBatch({ repo: repository, client, jobId: 'trash-retry-review' }),
      { state: 'complete' }
    );
    assert.deepEqual(trashCalls, [[file.id]]);
  });
});

test('可重试 trashFiles 异常不把已复核候选错误完成并可安全重试', async () => {
  await useRepository(async ({ db, repository }) => {
    const file = makeFile('retry-trash');
    await seedSelectedJob(repository, [file], 'trash-retry-batch');
    const retryable = new ApiRequestError('network unavailable', {
      kind: 'network',
      reason: 'network-error'
    });
    let trashAttempts = 0;
    const client = {
      async getFile() {
        return toCurrent(file);
      },
      async trashFiles() {
        trashAttempts += 1;
        if (trashAttempts === 1) throw retryable;
      }
    };

    await assert.rejects(
      processNextTrashBatch({ repo: repository, client, jobId: 'trash-retry-batch' }),
      error => error === retryable
    );
    assert.equal((await readTrashResult(db, 'trash-retry-batch', file.id)).status, 'pending');
    assert.notEqual((await repository.getJob('trash-retry-batch')).status, 'completed');

    assert.deepEqual(
      await processNextTrashBatch({ repo: repository, client, jobId: 'trash-retry-batch' }),
      { state: 'complete' }
    );
    assert.equal(trashAttempts, 2);
  });
});

test('getFile 等待期间取消后不再复核下一项且已通过项保持 pending', async () => {
  await useRepository(async ({ db, repository }) => {
    const first = makeFile('cancel-first');
    const second = makeFile('cancel-second');
    await seedSelectedJob(repository, [first, second], 'trash-cancel-review');
    const getFileGate = deferred();
    const firstRequestStarted = deferred();
    const getFileCalls = [];
    const trashCalls = [];
    const client = {
      async getFile(fileId) {
        getFileCalls.push(fileId);
        if (fileId === first.id) {
          firstRequestStarted.resolve();
          await getFileGate.promise;
        }
        return toCurrent(fileId === first.id ? first : second);
      },
      async trashFiles(fileIds) {
        trashCalls.push([...fileIds]);
      }
    };

    const processing = processNextTrashBatch({
      repo: repository,
      client,
      jobId: 'trash-cancel-review'
    });
    await firstRequestStarted.promise;
    await repository.cancelJob('trash-cancel-review');
    getFileGate.resolve();

    assert.deepEqual(await processing, { state: 'cancelled' });
    assert.deepEqual(getFileCalls, [first.id]);
    assert.deepEqual(trashCalls, []);
    assert.equal((await readTrashResult(db, 'trash-cancel-review', first.id)).status, 'pending');
    assert.equal((await readTrashResult(db, 'trash-cancel-review', second.id)).status, 'pending');
    assert.equal((await repository.getJob('trash-cancel-review')).status, 'cancelled');
  });
});

test('最后一个 getFile 等待期间取消后不调用 trashFiles 且不覆盖 cancelled', async () => {
  await useRepository(async ({ db, repository }) => {
    const file = makeFile('cancel-before-trash');
    await seedSelectedJob(repository, [file], 'trash-cancel-batch');
    const getFileGate = deferred();
    const requestStarted = deferred();
    const trashCalls = [];
    const client = {
      async getFile() {
        requestStarted.resolve();
        await getFileGate.promise;
        return toCurrent(file);
      },
      async trashFiles(fileIds) {
        trashCalls.push([...fileIds]);
      }
    };

    const processing = processNextTrashBatch({
      repo: repository,
      client,
      jobId: 'trash-cancel-batch'
    });
    await requestStarted.promise;
    await repository.cancelJob('trash-cancel-batch');
    getFileGate.resolve();

    assert.deepEqual(await processing, { state: 'cancelled' });
    assert.deepEqual(trashCalls, []);
    assert.equal((await readTrashResult(db, 'trash-cancel-batch', file.id)).status, 'pending');
    assert.equal((await repository.getJob('trash-cancel-batch')).status, 'cancelled');
  });
});

async function seedSelectedJob(repository, files, jobId) {
  const scanId = `scan-${jobId}`;
  await repository.resetForNewScan(makeScan(scanId));
  await repository.commitScanPage({
    scanId,
    folderId: 'root',
    nextPageToken: null,
    entries: files
  });
  for (const file of files) await repository.setManualSelection(scanId, file.id, true);
  await createTrashJobFromSelection({ repo: repository, scanId, jobId, nowMs: 1 });
}

function toCurrent(file) {
  return {
    id: file.id,
    kind: file.kind,
    name: file.name,
    parent_id: file.parentId,
    size: String(file.sizeBytes),
    hash: file.checksum?.type === 'pikpak-gcid' ? file.checksum.value : '',
    md5_checksum: file.checksum?.type === 'md5' ? file.checksum.value : '',
    trashed: file.trashed,
    phase: file.phase
  };
}

async function resultStatuses(db, jobId, fileIds) {
  const entries = await Promise.all(fileIds.map(async fileId => [
    fileId,
    (await readTrashResult(db, jobId, fileId)).status
  ]));
  return Object.fromEntries(entries);
}

async function readTrashResult(db, jobId, fileId) {
  const transaction = db.transaction('trashResults', 'readonly');
  const result = await requestResult(transaction.objectStore('trashResults').get([jobId, fileId]));
  await transactionDone(transaction);
  return result;
}

function deferred() {
  let resolve;
  const promise = new Promise(done => {
    resolve = done;
  });
  return { promise, resolve };
}
