import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiRequestError } from '../api/errors.js';
import { createPikPakClient } from '../api/pikpak-client.js';
import { classifyRetry } from '../core/retry-policy.js';
import {
  FIXED_NOW,
  createAuthStore,
  createFetchHarness,
  jsonResponse,
  makeAuthSnapshot,
  textResponse
} from './helpers/pikpak-fixtures.js';

function makeClient(steps, snapshot = makeAuthSnapshot()) {
  const authStore = createAuthStore(snapshot);
  const harness = createFetchHarness(steps);
  const client = createPikPakClient({
    fetchImpl: harness.fetchImpl,
    authStore,
    now: () => FIXED_NOW
  });
  return { client, authStore, ...harness };
}

test('登录检查只调用 about 并携带同步的网页身份', async () => {
  const { client, requests } = makeClient([jsonResponse({ quota: { usage: '0' } })]);

  const result = await client.checkLogin();

  assert.deepEqual(result, { ok: true, about: { quota: { usage: '0' } } });
  assert.equal(requests[0].url, 'https://api-drive.mypikpak.com/drive/v1/about');
  assert.deepEqual(requests[0].headers, {
    authorization: 'Bearer access-secret',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/117.0.0.0 Safari/537.36',
    'x-captcha-token': 'captcha-secret',
    'x-client-id': 'web-client',
    'x-device-id': 'device-secret'
  });
});

test('缺少可选网页字段时用固定客户端访问 about', async () => {
  const snapshot = makeAuthSnapshot({ refreshToken: '', userId: '', clientId: '' });
  const { client, requests } = makeClient([jsonResponse({ quota: {} })], snapshot);

  await client.checkLogin();

  assert.equal(requests[0].headers['x-client-id'], 'YUMx5nI8ZU8Ap8pm');
});

test('缺少 API 必需登录字段时不发送请求', async () => {
  const incompleteSnapshots = [
    makeAuthSnapshot({ accessToken: '' }),
    makeAuthSnapshot({ deviceId: '' }),
    makeAuthSnapshot({ accessExpiresAt: Number.NaN })
  ];

  for (const snapshot of incompleteSnapshots) {
    const { client, requests } = makeClient([], snapshot);
    await assert.rejects(client.checkLogin(), (error) => {
      assert.ok(error instanceof ApiRequestError);
      assert.equal(error.kind, 'auth');
      assert.equal(error.reason, 'missing-auth-context');
      return true;
    });
    assert.equal(requests.length, 0);
  }
});

test('列表请求只读取非回收站完整条目并保持分页令牌', async () => {
  const { client, requests } = makeClient([
    jsonResponse({
      files: [{
        id: 'f1',
        kind: 'drive#file',
        name: 'movie.mkv',
        parent_id: 'folder-1',
        size: '12',
        hash: 'GCID',
        md5_checksum: 'MD5',
        trashed: false,
        phase: 'PHASE_TYPE_COMPLETE',
        web_content_link: 'https://example.invalid/download',
        medias: [{ link: { url: 'https://example.invalid/media' } }]
      }],
      next_page_token: 'next-2'
    })
  ]);

  const page = await client.listFolderPage({ parentId: 'folder-1', pageToken: 'next-1' });

  assert.equal(page.nextPageToken, 'next-2');
  assert.deepEqual(page.files, [{
    id: 'f1',
    kind: 'drive#file',
    name: 'movie.mkv',
    parent_id: 'folder-1',
    size: '12',
    hash: 'GCID',
    md5_checksum: 'MD5',
    trashed: false,
    phase: 'PHASE_TYPE_COMPLETE'
  }]);
  const url = new URL(requests[0].url);
  assert.equal(url.pathname, '/drive/v1/files');
  assert.equal(url.searchParams.get('parent_id'), 'folder-1');
  assert.equal(url.searchParams.get('page_token'), 'next-1');
  assert.equal(url.searchParams.get('limit'), '500');
  assert.equal(url.searchParams.get('with_audit'), 'true');
  assert.deepEqual(JSON.parse(url.searchParams.get('filters')), {
    phase: { eq: 'PHASE_TYPE_COMPLETE' },
    trashed: { eq: false }
  });
  assert.equal(url.searchParams.has('phase'), false);
  assert.equal(url.searchParams.has('trashed'), false);
  assert.doesNotMatch(requests[0].url, /download|content_link|media/);
});

test('单文件复核只返回删除决策所需元数据', async () => {
  const { client, requests } = makeClient([
    jsonResponse({
      id: 'f/1',
      kind: 'drive#file',
      name: 'movie.mkv',
      parent_id: 'folder-1',
      size: '12',
      hash: 'GCID',
      md5_checksum: 'MD5',
      trashed: false,
      phase: 'PHASE_TYPE_COMPLETE',
      links: { application_octet_stream: { url: 'https://example.invalid/download' } }
    })
  ]);

  const file = await client.getFile('f/1');

  assert.deepEqual(file, {
    id: 'f/1',
    kind: 'drive#file',
    name: 'movie.mkv',
    parent_id: 'folder-1',
    size: '12',
    hash: 'GCID',
    md5_checksum: 'MD5',
    trashed: false,
    phase: 'PHASE_TYPE_COMPLETE'
  });
  assert.equal(requests[0].url, 'https://api-drive.mypikpak.com/drive/v1/files/f%2F1');
});

test('批量移入回收站使用 POST 调用 batchTrash', async () => {
  const { client, requests } = makeClient([jsonResponse({})]);

  await client.trashFiles(['f1', 'f2']);

  assert.equal(requests[0].method, 'POST');
  assert.match(requests[0].url, /\/drive\/v1\/files:batchTrash$/);
  assert.deepEqual(JSON.parse(requests[0].body), { ids: ['f1', 'f2'] });
  assert.doesNotMatch(requests[0].url, /batchDelete|empty|purge/i);
});

test('只有 batchTrash 接受 2xx 空正文', async () => {
  const { client } = makeClient([textResponse('', { status: 204 })]);

  assert.deepEqual(await client.trashFiles(['f1']), {});
});

test('接近过期时只刷新一次并保存轮换后的 refresh token', async () => {
  const expiring = makeAuthSnapshot({ clientId: '', accessExpiresAt: FIXED_NOW + 30_000 });
  const { client, requests, authStore } = makeClient([
    jsonResponse({
      access_token: 'rotated-access',
      refresh_token: 'rotated-refresh',
      expires_in: 3600
    }),
    jsonResponse({ quota: { usage: '0' } })
  ], expiring);

  await client.checkLogin();

  assert.equal(requests.filter(({ url }) => url.includes('/v1/auth/token')).length, 1);
  assert.equal(requests[0].url, 'https://user.mypikpak.com/v1/auth/token?client_id=YUMx5nI8ZU8Ap8pm');
  assert.deepEqual(JSON.parse(requests[0].body), {
    client_id: 'YUMx5nI8ZU8Ap8pm',
    client_secret: 'dbw2OtmVEeuUvIptb1Coyg',
    grant_type: 'refresh_token',
    refresh_token: 'refresh-secret'
  });
  assert.equal(requests[1].headers.authorization, 'Bearer rotated-access');
  assert.deepEqual(authStore.saved[0], {
    ...expiring,
    accessToken: 'rotated-access',
    refreshToken: 'rotated-refresh',
    accessIssuedAt: FIXED_NOW,
    accessExpiresAt: FIXED_NOW + 3_600_000,
    capturedAt: FIXED_NOW,
    captchaToken: ''
  });
});

test('浏览器环境没有 Buffer 时仍从刷新后的 JWT 读取有效期', async () => {
  const issuedAtSeconds = Math.floor(FIXED_NOW / 1_000);
  const expiresAtSeconds = issuedAtSeconds + 7_200;
  const jwtPayload = Buffer.from(JSON.stringify({
    iat: issuedAtSeconds,
    exp: expiresAtSeconds
  })).toString('base64url');
  const accessToken = `header.${jwtPayload}.signature`;
  const plainJsonResponse = (body) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    async text() {
      return JSON.stringify(body);
    }
  });
  const expiring = makeAuthSnapshot({ clientId: '', accessExpiresAt: FIXED_NOW });
  const { client, authStore } = makeClient([
    plainJsonResponse({ access_token: accessToken }),
    plainJsonResponse({ quota: { usage: '0' } })
  ], expiring);
  const originalBuffer = globalThis.Buffer;

  try {
    globalThis.Buffer = undefined;
    await client.checkLogin();
  } finally {
    globalThis.Buffer = originalBuffer;
  }

  assert.equal(authStore.snapshot.accessIssuedAt, issuedAtSeconds * 1_000);
  assert.equal(authStore.snapshot.accessExpiresAt, expiresAtSeconds * 1_000);
});

test('刷新 invalid_grant 清除登录态并暂停认证', async () => {
  const expiring = makeAuthSnapshot({ clientId: '', accessExpiresAt: FIXED_NOW });
  const { client, authStore } = makeClient([
    jsonResponse({ error: 'invalid_grant', error_description: 'refresh rejected' }, { status: 400 })
  ], expiring);

  await assert.rejects(client.checkLogin(), (error) => {
    assert.ok(error instanceof ApiRequestError);
    assert.equal(error.kind, 'auth');
    assert.equal(classifyRetry(error, { attempt: 0, nowMs: FIXED_NOW }).kind, 'pause-auth');
    return true;
  });
  assert.equal(authStore.clearCount, 1);
  assert.equal(authStore.snapshot, null);
});

test('刷新接口 403 code 7 清除陈旧登录态并暂停认证', async () => {
  const expiring = makeAuthSnapshot({ clientId: '', accessExpiresAt: FIXED_NOW });
  const { client, authStore } = makeClient([
    jsonResponse({ error: 'permission_denied', error_code: 7 }, { status: 403 })
  ], expiring);

  await assert.rejects(client.checkLogin(), (error) => {
    assert.ok(error instanceof ApiRequestError);
    assert.equal(error.kind, 'auth');
    assert.equal(error.reason, 'refresh-rejected');
    assert.equal(error.status, 403);
    assert.equal(error.apiCode, 7);
    assert.equal(error.operation, 'POST /v1/auth/token');
    assert.deepEqual(classifyRetry(error, { attempt: 0, nowMs: FIXED_NOW }), {
      kind: 'pause-auth',
      reason: 'auth'
    });
    assert.doesNotMatch(error.message, /access-secret|refresh-secret|captcha-secret|device-secret/);
    return true;
  });
  assert.equal(authStore.clearCount, 1);
  assert.equal(authStore.snapshot, null);
});

test('刷新请求携带网页版 client_secret', async () => {
  const snapshot = makeAuthSnapshot({ clientId: '', accessExpiresAt: FIXED_NOW });
  const { client, requests } = makeClient([
    jsonResponse({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }),
    jsonResponse({ quota: {} })
  ], snapshot);

  await client.checkLogin();

  assert.deepEqual(JSON.parse(requests[0].body), {
    client_id: 'YUMx5nI8ZU8Ap8pm',
    client_secret: 'dbw2OtmVEeuUvIptb1Coyg',
    grant_type: 'refresh_token',
    refresh_token: 'refresh-secret'
  });
});

test('error_code 9 初始化 captcha 一次后重试原请求', async () => {
  const { client, requests, authStore } = makeClient([
    jsonResponse({ error_code: 9 }),
    jsonResponse({ captcha_token: 'ck0.new', expires_in: 300 }),
    jsonResponse({ quota: {} })
  ], makeAuthSnapshot({ clientId: '' }));

  await client.checkLogin();

  const init = requests.find(({ url }) => url.includes('/v1/shield/captcha/init'));
  const captchaBody = JSON.parse(init.body);
  assert.equal(captchaBody.captcha_token, '');
  assert.equal(captchaBody.meta.timestamp, String(FIXED_NOW));
  assert.equal(authStore.snapshot.captchaToken, 'ck0.new');
  assert.equal(requests.filter(({ url }) => url.endsWith('/drive/v1/about')).length, 2);
});

for (const errorCode of [4122, 4121, 16]) {
  test(`error_code ${errorCode} 只刷新一次后重试`, async () => {
    const { client, requests } = makeClient([
      jsonResponse({ error_code: errorCode }),
      jsonResponse({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }),
      jsonResponse({ quota: {} })
    ], makeAuthSnapshot({ clientId: '' }));

    await client.checkLogin();

    assert.equal(requests.filter(({ url }) => url.includes('/v1/auth/token')).length, 1);
    assert.equal(requests.filter(({ url }) => url.endsWith('/drive/v1/about')).length, 2);
  });
}

test('临近过期预刷新后遇到 access 错误码不会二次刷新', async () => {
  const { client, requests } = makeClient([
    jsonResponse({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }),
    jsonResponse({ error_code: 4122 })
  ], makeAuthSnapshot({ clientId: '', accessExpiresAt: FIXED_NOW }));

  await assert.rejects(client.checkLogin(), (error) => error.apiCode === 4122);
  assert.equal(requests.filter(({ url }) => url.includes('/v1/auth/token')).length, 1);
  assert.equal(requests.filter(({ url }) => url.endsWith('/drive/v1/about')).length, 1);
});

test('captcha 重试后再次 code 9 直接失败', async () => {
  const { client, requests } = makeClient([
    jsonResponse({ error_code: 9 }),
    jsonResponse({ captcha_token: 'ck0.new' }),
    jsonResponse({ error_code: 9 })
  ], makeAuthSnapshot({ clientId: '' }));

  await assert.rejects(client.checkLogin(), (error) => error.apiCode === 9);
  assert.equal(requests.filter(({ url }) => url.includes('/shield/captcha/init')).length, 1);
});

test('API 错误在构造异常前移除所有同步凭证', async () => {
  const snapshot = makeAuthSnapshot();
  const { client } = makeClient([
    jsonResponse({
      error: 'server_error',
      error_description: `access-secret refresh-secret captcha-secret device-secret`
    }, { status: 500, headers: { 'Retry-After': '120' } })
  ], snapshot);

  await assert.rejects(client.checkLogin(), (error) => {
    assert.ok(error instanceof ApiRequestError);
    assert.equal(error.status, 500);
    assert.equal(error.retryAfterMs, 120_000);
    for (const secret of [snapshot.accessToken, snapshot.refreshToken, snapshot.captchaToken, snapshot.deviceId]) {
      assert.doesNotMatch(error.message, new RegExp(secret));
    }
    return true;
  });
});

test('响应正文读取失败转换为可无限重试的 network 错误', async () => {
  const { client } = makeClient([
    textResponse(new Error('stream failed with access-secret'))
  ]);

  await assert.rejects(client.checkLogin(), (error) => {
    assert.ok(error instanceof ApiRequestError);
    assert.equal(error.kind, 'network');
    assert.equal(error.reason, 'response-read-error');
    assert.equal(classifyRetry(error, { attempt: 20, nowMs: FIXED_NOW }).kind, 'retry');
    assert.doesNotMatch(error.message, /access-secret|stream failed/);
    return true;
  });
});

test('401 响应正文读取失败仍按认证错误暂停', async () => {
  const { client } = makeClient([
    textResponse(new Error('stream failed with access-secret'), { status: 401 })
  ]);

  await assert.rejects(client.checkLogin(), (error) => {
    assert.ok(error instanceof ApiRequestError);
    assert.equal(error.status, 401);
    assert.equal(error.kind, 'auth');
    assert.equal(error.reason, 'http-401');
    assert.deepEqual(classifyRetry(error, { attempt: 0, nowMs: FIXED_NOW }), {
      kind: 'pause-auth',
      reason: 'auth'
    });
    assert.doesNotMatch(error.message, /access-secret|stream failed/);
    return true;
  });
});

test('403 响应正文读取失败仍按权限错误终止', async () => {
  const { client } = makeClient([
    textResponse(new Error('stream failed with access-secret'), { status: 403 })
  ]);

  await assert.rejects(client.checkLogin(), (error) => {
    assert.ok(error instanceof ApiRequestError);
    assert.equal(error.status, 403);
    assert.equal(error.kind, 'api');
    assert.equal(error.reason, 'http-403');
    assert.deepEqual(classifyRetry(error, { attempt: 0, nowMs: FIXED_NOW }), {
      kind: 'terminal',
      reason: 'http-403'
    });
    assert.doesNotMatch(error.message, /access-secret|stream failed/);
    return true;
  });
});

test('429 响应正文读取失败仍保留 Retry-After', async () => {
  const { client } = makeClient([
    textResponse(new Error('stream failed with access-secret'), {
      status: 429,
      headers: { 'Retry-After': '120' }
    })
  ]);

  await assert.rejects(client.checkLogin(), (error) => {
    assert.ok(error instanceof ApiRequestError);
    assert.equal(error.status, 429);
    assert.equal(error.kind, 'api');
    assert.equal(error.reason, 'http-429');
    assert.equal(error.retryAfterMs, 120_000);
    assert.deepEqual(classifyRetry(error, { attempt: 0, nowMs: FIXED_NOW }), {
      kind: 'retry',
      delayMs: 120_000,
      nextRetryAt: FIXED_NOW + 120_000,
      reason: 'http-429'
    });
    assert.doesNotMatch(error.message, /access-secret|stream failed/);
    return true;
  });
});

test('about、list 和 get 的 2xx 空正文不会静默成功', async () => {
  const operations = [
    (client) => client.checkLogin(),
    (client) => client.listFolderPage({ parentId: 'root' }),
    (client) => client.getFile('f1')
  ];

  for (const invoke of operations) {
    const { client } = makeClient([textResponse('')]);
    await assert.rejects(invoke(client), (error) => {
      assert.ok(error instanceof ApiRequestError);
      assert.equal(error.kind, 'network');
      assert.equal(error.reason, 'empty-response');
      assert.equal(classifyRetry(error, { attempt: 0, nowMs: FIXED_NOW }).kind, 'retry');
      return true;
    });
  }
});

test('about、list 和 get 的 2xx 非法 JSON 不会静默成功', async () => {
  const operations = [
    (client) => client.checkLogin(),
    (client) => client.listFolderPage({ parentId: 'root' }),
    (client) => client.getFile('f1')
  ];

  for (const invoke of operations) {
    const { client } = makeClient([textResponse('{not-json')]);
    await assert.rejects(invoke(client), (error) => {
      assert.ok(error instanceof ApiRequestError);
      assert.equal(error.kind, 'network');
      assert.equal(error.reason, 'invalid-json-response');
      assert.equal(classifyRetry(error, { attempt: 0, nowMs: FIXED_NOW }).kind, 'retry');
      assert.doesNotMatch(error.message, /not-json/);
      return true;
    });
  }
});

test('Retry-After HTTP-date 支持未来、过期并忽略非法值', async () => {
  const cases = [
    {
      value: new Date(FIXED_NOW + 120_000).toUTCString(),
      expectedRetryAfterMs: 120_000,
      expectedDelayMs: 120_000
    },
    {
      value: new Date(FIXED_NOW - 120_000).toUTCString(),
      expectedRetryAfterMs: 0,
      expectedDelayMs: 0
    },
    {
      value: 'not-a-date',
      expectedRetryAfterMs: undefined,
      expectedDelayMs: 5_000
    }
  ];

  for (const testCase of cases) {
    const { client } = makeClient([
      jsonResponse({ error: 'rate_limited' }, {
        status: 429,
        headers: { 'Retry-After': testCase.value }
      })
    ]);

    await assert.rejects(client.checkLogin(), (error) => {
      assert.ok(error instanceof ApiRequestError);
      assert.equal(error.retryAfterMs, testCase.expectedRetryAfterMs);
      assert.equal(
        classifyRetry(error, { attempt: 0, nowMs: FIXED_NOW }).delayMs,
        testCase.expectedDelayMs
      );
      return true;
    });
  }
});

test('fetch 网络失败转换为可分类的 network 错误且不泄露原异常', async () => {
  const { client } = makeClient([new Error('socket failed with access-secret')]);

  await assert.rejects(client.checkLogin(), (error) => {
    assert.ok(error instanceof ApiRequestError);
    assert.equal(error.kind, 'network');
    assert.equal(error.reason, 'network-error');
    assert.doesNotMatch(error.message, /access-secret/);
    return true;
  });
});

test('目录列表 API 错误保留方法和 pathname 但不保留查询参数', async () => {
  const { client } = makeClient([
    jsonResponse({ error: 'permission_denied' }, { status: 403 })
  ]);

  await assert.rejects(client.listFolderPage({
    parentId: 'folder-secret',
    pageToken: 'page-secret'
  }), (error) => {
    assert.equal(error.operation, 'GET /drive/v1/files');
    assert.equal(error.status, 403);
    assert.equal(error.reason, 'permission_denied');
    assert.doesNotMatch(error.operation, /folder-secret|page-secret|\?/);
    return true;
  });
});
