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
      captchaToken: '',
      accessExpiresAt: NOW + 600_000,
      accessIssuedAt: NOW,
      sourceKey: 'pikpak-sdk',
      capturedAt: NOW,
      sessionId: `pikpak:u1:web:${DEVICE}:pikpak-sdk`,
    },
  });
});

test('缺少同项 refresh token 时拒绝快照，不从其他项补配', () => {
  const accessToken = makeJwt({ sub: 'u1', client_id: 'web', exp: NOW / 1000 + 600 });
  const result = PikPakAuthSession.selectSnapshot([
    ['access-only', JSON.stringify({ access_token: accessToken, device_id: DEVICE })],
    ['refresh-only', JSON.stringify({ refresh_token: 'r1' })],
  ], { now: NOW });

  assert.deepEqual(result, { ok: false, reason: 'missing_snapshot' });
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

test('网页未提供设备标识时保留完整凭证供后台补入稳定设备标识', () => {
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

test('网页登录态缺少 deviceId 时生成并复用扩展本地稳定设备标识', async () => {
  const chrome = createChromeMock();
  let generated = 0;
  const store = createAuthStore(chrome, {
    createDeviceId() {
      generated += 1;
      return DEVICE;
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

  const first = await store.prepare(snapshot);
  const second = await store.prepare(snapshot);

  assert.equal(first.deviceId, DEVICE);
  assert.equal(first.sessionId, `pikpak:user:client:${DEVICE}:credentials`);
  assert.equal(second.deviceId, DEVICE);
  assert.equal(generated, 1);
  assert.equal(chrome.snapshot().pikpakDeviceId, DEVICE);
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
