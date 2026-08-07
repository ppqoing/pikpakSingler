import test from 'node:test';
import assert from 'node:assert/strict';
import '../auth/session-core.js';
import { createAuthStore } from '../auth/auth-store.js';
import { createChromeMock } from './helpers/chrome-mock.js';

const { PikPakAuthSession } = globalThis;
const { mergeSnapshot } = PikPakAuthSession;

const NOW = 1_700_000_000_000;
const DEVICE = '0123456789abcdef0123456789abcdef';

function makeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.signature`;
}

test('拒绝并列的不同 localStorage 登录快照，避免拼接 token', () => {
  const result = PikPakAuthSession.selectSnapshot([
    ['sdk-a', JSON.stringify({ access_token: makeJwt({ sub: 'u1', client_id: 'web', exp: NOW / 1000 + 600 }), refresh_token: 'r1', device_id: DEVICE })],
    ['sdk-b', JSON.stringify({ access_token: makeJwt({ sub: 'u2', client_id: 'web', exp: NOW / 1000 + 600 }), refresh_token: 'r2', device_id: DEVICE })],
  ], { now: NOW });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ambiguous_snapshot');
});

test('同 token 但来源身份不同的并列候选仍拒绝猜测', () => {
  const accessToken = makeJwt({ sub: 'u1', client_id: 'web', iat: NOW / 1000, exp: NOW / 1000 + 600 });
  const result = PikPakAuthSession.selectSnapshot([
    ['sdk-a', JSON.stringify({ access_token: accessToken, refresh_token: 'r1', device_id: DEVICE })],
    ['sdk-b', JSON.stringify({ access_token: accessToken, refresh_token: 'r1', device_id: DEVICE })],
  ], { now: NOW });

  assert.deepEqual(result, { ok: false, reason: 'ambiguous_snapshot' });
});

test('同一 localStorage 项递归提取并选择未过期 PikPak 快照', () => {
  const accessToken = makeJwt({ sub: 'u1', client_id: 'web', iat: NOW / 1000, exp: NOW / 1000 + 600 });
  const result = PikPakAuthSession.selectSnapshot([
    ['pikpak-sdk', JSON.stringify({ state: { tokens: { access_token: accessToken, refresh_token: 'r1' } }, device_id: DEVICE })],
  ], { now: NOW });

  assert.deepEqual(result, {
    ok: true,
    snapshot: {
      schemaVersion: 2,
      platform: 'pikpak',
      accessToken,
      refreshToken: 'r1',
      userId: 'u1',
      clientId: 'web',
      deviceId: DEVICE,
      deviceSign: '',
      clientVersion: '',
      captchaToken: '',
      accessExpiresAt: NOW + 600_000,
      accessIssuedAt: NOW,
      sourceKey: 'pikpak-sdk',
      capturedAt: NOW,
      sessionId: `pikpak:u1:web:${DEVICE}:pikpak-sdk`,
    },
  });
});

test('按网页直接键补全 PikPak 设备、版本和匹配 captcha', () => {
  const clientId = 'YUMx5nI8ZU8Ap8pm';
  const deviceId = 'fedcba9876543210fedcba9876543210';
  const accessToken = makeJwt({ sub: 'u1', client_id: clientId, exp: NOW / 1000 + 600 });
  const result = PikPakAuthSession.selectSnapshot([
    ['credentials_web', JSON.stringify({ access_token: accessToken, refresh_token: 'r1' })],
    ['deviceid', `web-prefix.${deviceId}ignored-suffix`],
    ['device_sign', `div101.${deviceId}signature`],
    ['client_version', '1.92.68'],
    [`captcha_${clientId}`, JSON.stringify({ token: 'ck0.web', expires_at: new Date(NOW + 300_000).toString() })]
  ], { platform: 'pikpak', now: NOW });

  assert.equal(result.ok, true);
  assert.equal(result.snapshot.deviceId, deviceId);
  assert.equal(result.snapshot.clientVersion, '1.92.68');
  assert.equal(result.snapshot.captchaToken, 'ck0.web');
});

test('有效 access token 没有 refresh token 时仍形成快照', () => {
  const accessToken = makeJwt({ sub: 'u1', exp: NOW / 1000 + 600 });
  const result = PikPakAuthSession.selectSnapshot([
    ['credentials_web', JSON.stringify({ access_token: accessToken })],
    ['_deviceid', 'direct-device']
  ], { platform: 'pikpak', now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.refreshToken, '');
});

test('网页直接 token 键组成同一个 direct 登录候选', () => {
  const accessToken = makeJwt({ sub: 'u1', client_id: 'web', exp: NOW / 1000 + 600 });
  const result = PikPakAuthSession.selectSnapshot([
    ['access_token', accessToken],
    ['refresh_token', 'direct-refresh'],
    ['device_id', DEVICE],
  ], { platform: 'pikpak', now: NOW });

  assert.equal(result.ok, true);
  assert.equal(result.snapshot.accessToken, accessToken);
  assert.equal(result.snapshot.refreshToken, 'direct-refresh');
  assert.equal(result.snapshot.deviceId, DEVICE);
  assert.equal(result.snapshot.sourceKey, 'direct');
});

test('缺少同项 refresh token 时不从其他项补配', () => {
  const accessToken = makeJwt({ sub: 'u1', client_id: 'web', exp: NOW / 1000 + 600 });
  const result = PikPakAuthSession.selectSnapshot([
    ['access-only', JSON.stringify({ access_token: accessToken, device_id: DEVICE })],
    ['refresh-only', JSON.stringify({ refresh_token: 'r1' })],
  ], { now: NOW });

  assert.equal(result.ok, true);
  assert.equal(result.snapshot.refreshToken, '');
});

test('只在唯一网页设备上下文时补全同项 PikPak 快照', () => {
  const accessToken = makeJwt({ sub: 'u1', client_id: 'web', exp: NOW / 1000 + 600 });
  const result = PikPakAuthSession.selectSnapshot([
    ['credentials', JSON.stringify({ access_token: accessToken, refresh_token: 'r1' })],
    ['device_id', DEVICE],
  ], { now: NOW });

  assert.equal(result.ok, true);
  assert.equal(result.snapshot.deviceId, DEVICE);
});

test('PikPak 网页 deviceid 只同步点号后 32 位设备标识', () => {
  const accessToken = makeJwt({ sub: 'u1', client_id: 'web', exp: NOW / 1000 + 600 });
  const result = PikPakAuthSession.selectSnapshot([
    ['credentials', JSON.stringify({ access_token: accessToken, refresh_token: 'r1' })],
    ['deviceid', `web-prefix.${DEVICE}ignored-suffix`],
  ], { now: NOW });

  assert.equal(result.ok, true);
  assert.equal(result.snapshot.deviceId, DEVICE);
});

test('网页未提供设备标识时保留同项凭证且设备字段为空', () => {
  const accessToken = makeJwt({ sub: 'u1', client_id: 'web', exp: NOW / 1000 + 600 });
  const result = PikPakAuthSession.selectSnapshot([
    ['credentials', JSON.stringify({ access_token: accessToken, refresh_token: 'r1' })],
  ], { now: NOW });

  assert.equal(result.ok, true);
  assert.equal(result.snapshot.accessToken, accessToken);
  assert.equal(result.snapshot.refreshToken, 'r1');
  assert.equal(result.snapshot.userId, 'u1');
  assert.equal(result.snapshot.clientId, 'web');
  assert.equal(result.snapshot.deviceId, '');
});

test('多个网页设备上下文时拒绝猜测 PikPak 快照', () => {
  const accessToken = makeJwt({ sub: 'u1', exp: NOW / 1000 + 600 });
  const result = PikPakAuthSession.selectSnapshot([
    ['credentials', JSON.stringify({ access_token: accessToken, refresh_token: 'r1' })],
    ['device_id', DEVICE],
    ['_deviceid', 'fedcba9876543210fedcba9876543210'],
  ], { now: NOW });

  assert.deepEqual(result, { ok: false, reason: 'ambiguous_device_context' });
});

test('凭证组设备与顶层网页设备冲突时拒绝猜测', () => {
  const accessToken = makeJwt({ sub: 'u1', exp: NOW / 1000 + 600 });
  const result = PikPakAuthSession.selectSnapshot([
    ['credentials', JSON.stringify({
      access_token: accessToken,
      refresh_token: 'r1',
      device_id: DEVICE,
    })],
    ['device_id', 'fedcba9876543210fedcba9876543210'],
  ], { platform: 'pikpak', now: NOW });

  assert.deepEqual(result, { ok: false, reason: 'ambiguous_device_context' });
});

test('不同 JSON 项中的设备上下文冲突时拒绝快照', () => {
  const accessToken = makeJwt({ sub: 'u1', exp: NOW / 1000 + 600 });
  const result = PikPakAuthSession.selectSnapshot([
    ['credentials', JSON.stringify({ access_token: accessToken, refresh_token: 'r1' })],
    ['context-a', JSON.stringify({ device_id: DEVICE })],
    ['context-b', JSON.stringify({ device_id: 'fedcba9876543210fedcba9876543210' })],
  ], { now: NOW });

  assert.deepEqual(result, { ok: false, reason: 'ambiguous_device_context' });
});

test('同一 JSON 项递归收集到多个设备时拒绝快照', () => {
  const accessToken = makeJwt({ sub: 'u1', exp: NOW / 1000 + 600 });
  const result = PikPakAuthSession.selectSnapshot([
    ['credentials', JSON.stringify({
      access_token: accessToken,
      refresh_token: 'r1',
      devices: [{ device_id: DEVICE }, { device_id: 'fedcba9876543210fedcba9876543210' }],
    })],
  ], { now: NOW });

  assert.deepEqual(result, { ok: false, reason: 'ambiguous_device_context' });
});

test('只接受 mypikpak.com 来源并对 secret 脱敏', () => {
  assert.equal(PikPakAuthSession.isAllowedSyncSender('https://mypikpak.com/drive'), true);
  assert.equal(PikPakAuthSession.isAllowedSyncSender('https://evil.example/'), false);
  assert.equal(PikPakAuthSession.isAllowedSyncSender('https://sub.mypikpak.com/drive'), false);
  assert.doesNotMatch(PikPakAuthSession.redactSecrets('refresh_token=r-secret access_token=top-secret'), /r-secret|top-secret/);
});

test('合并同一 session 的轮换 token，并在 access 变化时清除缺失 captcha', () => {
  const current = { sessionId: 'pikpak:u:web:d:key', accessToken: 'old', refreshToken: 'old-r', captchaToken: 'captcha' };
  const merged = mergeSnapshot(current, { sessionId: current.sessionId, accessToken: 'new', refreshToken: 'new-r', captchaToken: '' });

  assert.deepEqual(merged, { ...current, accessToken: 'new', refreshToken: 'new-r', captchaToken: '' });
});

test('登录态存储原子保存快照和清除旧问题，并且 issue 不保留 token', async () => {
  const chrome = createChromeMock({ pikpakAuthIssue: { message: 'old issue' } });
  const store = createAuthStore(chrome);
  const session = { sessionId: 'pikpak:u:web:d:key', accessToken: 'access', refreshToken: 'refresh' };

  await store.save(session);
  assert.deepEqual(chrome.snapshot(), { pikpakAuth: session, pikpakAuthIssue: null });
  assert.deepEqual(await store.get(), session);

  await store.saveIssue({ message: 'refresh_token=r-secret', diagnostics: { detail: 'access_token=top-secret' } });
  assert.doesNotMatch(chrome.snapshot().pikpakAuthIssue.message, /r-secret/);
  assert.doesNotMatch(chrome.snapshot().pikpakAuthIssue.diagnostics.detail, /top-secret/);

  await store.clear();
  assert.deepEqual(chrome.snapshot(), {});
});

test('网页登录态缺少 deviceId 时后台不生成替代设备标识', async () => {
  const chrome = createChromeMock();
  const store = createAuthStore(chrome, {
    createDeviceId() {
      throw new Error('不得生成替代设备标识');
    },
  });
  const snapshot = {
    platform: 'pikpak',
    accessToken: 'access',
    refreshToken: 'refresh',
    userId: 'user',
    clientId: 'client',
    deviceId: '',
    sourceKey: 'credentials',
    sessionId: 'pikpak:user:client::credentials',
    accessExpiresAt: NOW + 600_000,
  };

  const prepared = await store.prepare(snapshot);

  assert.deepEqual(prepared, snapshot);
  assert.equal(chrome.snapshot().pikpakDeviceId, undefined);
});

test('后台保存同一 session 的轮换 token 并保留空缺 refresh', async () => {
  const current = {
    sessionId: 'pikpak:user:client:device:credentials',
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
    captchaToken: 'ck0.old',
    deviceId: DEVICE,
  };
  const chrome = createChromeMock({
    pikpakAuth: current,
    pikpakAuthIssue: { reason: 'old-issue' },
  });
  const store = createAuthStore(chrome);

  await store.save({
    ...current,
    accessToken: 'new-access',
    refreshToken: '',
    captchaToken: '',
    capturedAt: NOW,
  });

  assert.deepEqual(chrome.snapshot(), {
    pikpakAuth: {
      ...current,
      accessToken: 'new-access',
      refreshToken: 'old-refresh',
      captchaToken: '',
      capturedAt: NOW,
    },
    pikpakAuthIssue: null,
  });
});

test('登录态问题按敏感 key 隐藏裸值并保留普通诊断字段', async () => {
  const chrome = createChromeMock();
  const store = createAuthStore(chrome);

  await store.saveIssue({
    diagnostics: {
      refreshToken: 'r-secret',
      deviceId: DEVICE,
      nested: { authorization: 'Bearer secret', detail: 'ordinary detail' },
    },
  });

  assert.deepEqual(chrome.snapshot().pikpakAuthIssue, {
    diagnostics: {
      refreshToken: '[凭证已隐藏]',
      deviceId: '[凭证已隐藏]',
      nested: { authorization: '[凭证已隐藏]', detail: 'ordinary detail' },
    },
  });
});

test('登录态问题保留顶层普通数组且不会把数组 index 当作 key', async () => {
  const chrome = createChromeMock();
  const store = createAuthStore(chrome);

  await store.saveIssue(['ordinary detail', { code: 'retry_later' }]);

  assert.deepEqual(chrome.snapshot().pikpakAuthIssue, ['ordinary detail', { code: 'retry_later' }]);
});

test('登录态问题在数组对象内仍按敏感 key 隐藏裸 token', async () => {
  const chrome = createChromeMock();
  const store = createAuthStore(chrome);

  await store.saveIssue({ diagnostics: [{ refreshToken: 'r-secret', detail: 'ordinary detail' }] });

  assert.deepEqual(chrome.snapshot().pikpakAuthIssue, {
    diagnostics: [{ refreshToken: '[凭证已隐藏]', detail: 'ordinary detail' }],
  });
});
