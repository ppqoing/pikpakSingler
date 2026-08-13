import assert from 'node:assert/strict';
import test from 'node:test';

import { indexedDB, IDBKeyRange } from 'fake-indexeddb';

import { createDiagnosticLogger } from '../diagnostics/diagnostic-logger.js';
import { openDedupDatabase } from '../storage/db.js';
import { createDiagnosticLogRepository } from '../storage/diagnostic-log-repository.js';
import { deleteRepositoryDatabase } from './helpers/repository-fixture.js';

async function useDiagnosticRepository(run) {
  await deleteRepositoryDatabase();
  const db = await openDedupDatabase({ indexedDB, IDBKeyRange });
  try {
    return await run(createDiagnosticLogRepository(db));
  } finally {
    db.close();
    await deleteRepositoryDatabase();
  }
}

test('日志仓库只保留最新 2000 条并可按任务读取', async () => {
  await useDiagnosticRepository(async repository => {
    for (let sequence = 1; sequence <= 2_005; sequence += 1) {
      await repository.append({
        timestamp: sequence,
        jobId: sequence % 2 ? 'job-a' : 'job-b',
        sequence
      });
    }

    const all = await repository.list({ limit: 2_100 });
    assert.equal(all.length, 2_000);
    assert.equal(all[0].sequence, 6);
    assert.equal(all.at(-1).sequence, 2_005);
    assert.ok((await repository.list({ jobId: 'job-a' })).every(item => item.jobId === 'job-a'));
  });
});

test('日志仓库的零和负数 limit 均返回空列表', async () => {
  await useDiagnosticRepository(async repository => {
    await repository.append({ timestamp: 1, jobId: 'job-a', event: 'started' });

    assert.deepEqual(await repository.list({ limit: 0 }), []);
    assert.deepEqual(await repository.list({ limit: -1 }), []);
    assert.deepEqual(await repository.list({ jobId: 'job-a', limit: 0 }), []);
  });
});

test('日志仓库拒绝缺失或非法时间戳且容量始终不超过 2000 条', async () => {
  await useDiagnosticRepository(async repository => {
    for (let sequence = 1; sequence <= 2_000; sequence += 1) {
      await repository.append({ timestamp: sequence, sequence });
    }

    await assert.rejects(repository.append({ sequence: 2_001 }), /timestamp/i);
    await assert.rejects(repository.append({ timestamp: Number.NaN, sequence: 2_002 }), /timestamp/i);
    assert.equal((await repository.list({ limit: 2_100 })).length, 2_000);
  });
});

test('日志只保存白名单字段且导出内容不泄露凭证与响应正文', async () => {
  await useDiagnosticRepository(async repository => {
    const downloads = {
      calls: [],
      async download(options) {
        this.calls.push(options);
        return 17;
      }
    };
    const logger = createDiagnosticLogger({
      repository,
      downloads,
      getVersion: () => '1.2.3',
      now: () => Date.parse('2026-08-13T01:02:03.000Z')
    });

    const stored = await logger.record({
      event: 'task-failed', level: 'error', jobId: 'job-1',
      operation: 'GET /drive/v1/files?token=secret', reason: 'permission_denied',
      message: 'Authorization: Bearer access-secret',
      accessToken: 'access-secret', responseBody: 'private-body'
    });
    const result = await logger.exportLogs({ jobId: 'job-1', taskType: 'scan' });
    const text = decodeURIComponent(downloads.calls[0].url.split(',')[1]);

    assert.deepEqual(stored, {
      timestamp: Date.parse('2026-08-13T01:02:03.000Z'),
      event: 'task-failed',
      level: 'error',
      jobId: 'job-1',
      operation: 'GET /drive/v1/files',
      reason: 'permission_denied',
      message: 'Authorization: Bearer [redacted]'
    });
    assert.match(text, /GET \/drive\/v1\/files/);
    assert.match(text, /permission_denied/);
    assert.doesNotMatch(text, /access-secret|private-body|responseBody|accessToken|\?token=/i);
    assert.match(result.filename, /^PikPak-Deduplicator\/logs\/pikpak-scan-job-1-/);
    assert.deepEqual(result, {
      downloadId: 17,
      filename: result.filename,
      count: 1
    });
    assert.equal(downloads.calls[0].saveAs, false);
    assert.equal(downloads.calls[0].conflictAction, 'uniquify');
  });
});

test('白名单字段收到对象或数组时直接丢弃且不持久化嵌套秘密', async () => {
  await useDiagnosticRepository(async repository => {
    const downloads = {
      calls: [],
      async download(options) {
        this.calls.push(options);
        return 18;
      }
    };
    const logger = createDiagnosticLogger({
      repository,
      downloads,
      getVersion: () => '1.2.3',
      now: () => Date.parse('2026-08-13T02:00:00.000Z')
    });

    const stored = await logger.record({
      event: 'task-failed',
      jobId: 'job-nested',
      message: { headers: { Cookie: 'nested-cookie', Authorization: 'Basic nested-auth' } },
      reason: ['refreshToken=nested-refresh'],
      folderPath: { password: 'nested-password' },
      decision: [{ deviceSignature: 'nested-signature' }],
      status: { requestHeaders: 'nested-request-headers' },
      kind: { responseBody: 'nested-response-body' },
      hasPageToken: { value: true },
      fileCount: [42]
    });
    await logger.exportLogs({ jobId: 'job-nested', taskType: 'scan' });
    const text = decodeURIComponent(downloads.calls[0].url.split(',')[1]);

    assert.deepEqual(stored, {
      timestamp: Date.parse('2026-08-13T02:00:00.000Z'),
      event: 'task-failed',
      jobId: 'job-nested'
    });
    assert.doesNotMatch(text, /nested-cookie|nested-auth|nested-refresh|nested-password/i);
    assert.doesNotMatch(text, /nested-signature|nested-request-headers|nested-response-body/i);
  });
});

test('所有字符串白名单字段屏蔽敏感键值和任意 Authorization 内容', async () => {
  await useDiagnosticRepository(async repository => {
    const downloads = {
      calls: [],
      async download(options) {
        this.calls.push(options);
        return 19;
      }
    };
    const logger = createDiagnosticLogger({
      repository,
      downloads,
      getVersion: () => '1.2.3',
      now: () => Date.parse('2026-08-13T03:00:00.000Z')
    });

    await logger.record({
      event: 'responseBody=response-secret',
      jobId: 'job-sensitive',
      stage: 'Cookie: cookie-secret',
      status: 'Authorization: Basic auth-secret',
      kind: 'password=password-secret',
      reason: 'refreshToken=refresh-secret',
      folderId: 'captcha_token=captcha-secret',
      folderPath: 'deviceSignature=signature-secret',
      decision: 'requestHeaders=headers-secret',
      message: 'access_token=access-secret'
    });
    await logger.exportLogs({ jobId: 'job-sensitive', taskType: 'scan' });
    const text = decodeURIComponent(downloads.calls[0].url.split(',')[1]);

    assert.doesNotMatch(
      text,
      /response-secret|cookie-secret|auth-secret|password-secret|refresh-secret|captcha-secret|signature-secret|headers-secret|access-secret/i
    );
    assert.match(text, /\[redacted\]/);
  });
});

test('空白分隔的敏感标签遮蔽后续值且普通 operation 路径保持可诊断', async () => {
  await useDiagnosticRepository(async repository => {
    const downloads = {
      calls: [],
      async download(options) {
        this.calls.push(options);
        return 20;
      }
    };
    const logger = createDiagnosticLogger({
      repository,
      downloads,
      getVersion: () => '1.2.3',
      now: () => Date.parse('2026-08-13T04:00:00.000Z')
    });

    const stored = await logger.record({
      jobId: 'job-whitespace',
      operation: 'GET /drive/v1/request/headers/response/body?cursor=query-secret',
      event: 'Authorization Basic basic-secret',
      level: 'Cookie cookie-secret',
      taskType: 'access token token-secret',
      stage: 'refresh token refresh-secret',
      status: 'captcha token captcha-secret',
      kind: 'password password-secret',
      reason: 'device signature signature-secret',
      folderId: 'request headers headers-secret',
      folderPath: 'response body body-secret'
    });
    await logger.exportLogs({ jobId: 'job-whitespace', taskType: 'scan' });
    const persistedText = JSON.stringify(stored);
    const exportedText = decodeURIComponent(downloads.calls[0].url.split(',')[1]);
    const secrets = /basic-secret|cookie-secret|token-secret|refresh-secret|captcha-secret|password-secret|signature-secret|headers-secret|body-secret|query-secret/i;

    assert.equal(stored.operation, 'GET /drive/v1/request/headers/response/body');
    assert.doesNotMatch(persistedText, secrets);
    assert.doesNotMatch(exportedText, secrets);
    assert.match(persistedText, /Authorization \[redacted\]/);
    assert.match(persistedText, /Cookie \[redacted\]/);
    assert.match(persistedText, /access token \[redacted\]/);
    assert.match(persistedText, /response body \[redacted\]/);
    assert.match(exportedText, /GET \/drive\/v1\/request\/headers\/response\/body/);
  });
});
