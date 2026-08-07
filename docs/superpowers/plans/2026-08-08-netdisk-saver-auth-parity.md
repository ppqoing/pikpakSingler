# PikPak 网页登录态兼容 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让独立 Edge 去重扩展按 `D:\code\netdisk-saver` 的现有方式提取、保存和刷新 PikPak 网页登录态，并能在真实网页已登录时开始云端扫描。

**Architecture:** 内容脚本继续只读取 `mypikpak.com` 的 localStorage，但会采用父项目完整的候选分组、设备上下文、captcha 和评分规则。后台保存同会话轮换凭证，API 客户端使用与网页版一致的固定客户端参数，并仅在服务端明确要求时执行一次 token 刷新或 captcha 初始化；扫描、去重、选择和移入回收站链路保持不变。

**Tech Stack:** Edge Manifest V3、原生 JavaScript ES modules、Chrome Extension APIs、Node.js `node:test`、PowerShell 打包脚本。

## Global Constraints

- 运行时不得依赖 `D:\code\netdisk-saver`；需要的逻辑和 MIT 许可 MD5 实现必须随独立扩展打包。
- 只访问 `mypikpak.com`、`api-drive.mypikpak.com` 和 `user.mypikpak.com`。
- 不下载文件、不永久删除、不新增分享保存、建目录、遥测或第三方网络请求。
- 保留 `TOKEN_SYNC`、`TOKEN_SYNC_ISSUE` 和 `PikPakAuthSession` 现有接口名称。
- 保留当前 API 限流、`Retry-After` 定时重试、持久任务恢复、脱敏和 `batchTrash` 回收站语义。
- 真实 Edge 验收只在用户重新加载扩展并刷新 `mypikpak.com` 后记录结果；自动化测试不能替代真实账号结果。

## 文件结构

- `auth/session-core.js`：从网页 localStorage 选择单一 PikPak 登录快照。
- `content/pikpak-session-sync.js`：每 5 秒读取网页状态并发送变更后的快照或脱敏问题。
- `auth/auth-store.js`：后台校验、合并并持久化同会话凭证。
- `api/pikpak-client.js`：PikPak drive 请求、token 刷新、captcha 初始化和一次性重试。
- `api/errors.js`：保留可分类且不含秘密的 API 错误上下文。
- `lib/md5.js`：随扩展分发的 MD5 实现，仅用于网页版 captcha 签名。
- `tests/auth-session.test.js`、`tests/content-session-sync.test.js`、`tests/message-router.test.js`、`tests/pikpak-client.test.js`：回归与契约测试。

---

### Task 1: 对齐网页登录态选择与内容脚本同步

**Files:**
- Modify: `auth/session-core.js`
- Modify: `content/pikpak-session-sync.js`
- Modify: `tests/auth-session.test.js`
- Modify: `tests/content-session-sync.test.js`

**Interfaces:**
- Consumes: `Array<[string, string]>` 形式的 localStorage 条目。
- Produces: `PikPakAuthSession.selectSnapshot(entries, { platform: 'pikpak', now }) -> { ok, snapshot? , reason? }`；成功快照包含 `deviceSign`、`clientVersion` 和稳定 `sessionId`。

- [ ] **Step 1: 添加父项目缺失行为的失败测试**

在 `tests/auth-session.test.js` 增加直接键、设备签名、客户端版本、匹配 captcha 和无 refresh token 的有效 access token 用例：

```js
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
```

在 `tests/content-session-sync.test.js` 的 VM stub 捕获选择参数，并继续验证 5 秒轮询和内容变化才重发：

```js
let selectOptions;
context.PikPakAuthSession.selectSnapshot = (_entries, options) => {
  selectOptions = options;
  return { ok: true, snapshot: { ...base, deviceId } };
};
vm.runInContext(source, context);
await new Promise((resolve) => setImmediate(resolve));
assert.equal(selectOptions.platform, 'pikpak');
```

- [ ] **Step 2: 运行定向测试确认 RED**

Run: `node --test tests/auth-session.test.js tests/content-session-sync.test.js`

Expected: 新增用例因当前实现忽略直接 token/context、强制 refresh token 或未传 platform 而失败；原有用例继续执行。

- [ ] **Step 3: 迁移完整登录态选择规则**

以 `D:\code\netdisk-saver\lib\auth-session.js` 为基准改写 `auth/session-core.js`，保留全局名 `PikPakAuthSession`。关键行为必须完整包含：

```js
const FIELD_MAP = Object.freeze({
  access_token: 'accessToken', accesstoken: 'accessToken',
  refresh_token: 'refreshToken', refreshtoken: 'refreshToken',
  sub: 'userId', user_id: 'userId', userid: 'userId',
  client_id: 'clientId', clientid: 'clientId',
  device_id: 'deviceId', deviceid: 'deviceId', _deviceid: 'deviceId',
  device_sign: 'deviceSign', devicesign: 'deviceSign',
  client_version: 'clientVersion', clientversion: 'clientVersion',
  captcha_token: 'captchaToken', captchatoken: 'captchaToken',
  'x-captcha-token': 'captchaToken'
});

function derivePikPakDeviceId(value) {
  const tail = String(value || '').split('.').pop() || '';
  return tail.substring(0, 32);
}

function makeCandidates(group, platform, now) {
  const validAccessTokens = group.accessToken
    .map((token) => ({ token, claims: decodeJwt(token) }))
    .filter((item) => item.claims && Number(item.claims.exp || 0) * 1000 > now - 60_000);
  const refreshTokens = group.refreshToken.length ? group.refreshToken : [''];
  const candidates = [];
  for (const item of validAccessTokens) {
    for (const refreshToken of refreshTokens) {
      const userId = String(item.claims.sub || group.userId[0] || '');
      const clientId = String(item.claims.client_id || item.claims.azp || group.clientId[0] || '');
      const snapshot = {
        schemaVersion: 2, platform, accessToken: item.token, refreshToken,
        userId, clientId, deviceId: group.deviceId[0] || '',
        deviceSign: group.deviceSign[0] || '', clientVersion: group.clientVersion[0] || '',
        captchaToken: group.captchaToken[0] || '',
        accessIssuedAt: Number(item.claims.iat || 0) * 1000,
        accessExpiresAt: Number(item.claims.exp || 0) * 1000,
        sourceKey: group.sourceKey, capturedAt: now,
        sessionId: [platform, userId, clientId, group.deviceId[0] || '', group.sourceKey].join(':')
      };
      const score = 100 + (refreshToken ? 30 : 0) + (userId ? 10 : 0)
        + (clientId ? 8 : 0) + (snapshot.deviceId ? 4 : 0) + (snapshot.captchaToken ? 2 : 0);
      candidates.push({ snapshot, score });
    }
  }
  return candidates;
}
```

直接键只能作为 `direct` 组或唯一设备上下文补充；`captcha_<clientId>` 只补给同一 clientId；同分同时间的不同 token 对返回 `ambiguous_snapshot`。`redactSecrets` 同时屏蔽 JWT、`ck0.` token 和命名 token 字段。

在 `content/pikpak-session-sync.js` 使用：

```js
const selected = PikPakAuthSession.selectSnapshot(readEntries(), { platform: 'pikpak' });
```

- [ ] **Step 4: 运行 Task 1 测试确认 GREEN**

Run: `node --test tests/auth-session.test.js tests/content-session-sync.test.js`

Expected: 全部 PASS，且冲突设备/冲突会话继续被拒绝。

- [ ] **Step 5: 提交登录态选择改动**

```powershell
git add -- auth/session-core.js content/pikpak-session-sync.js tests/auth-session.test.js tests/content-session-sync.test.js
git -c user.name=Codex -c user.email=codex@local commit -m "fix: match netdisk-saver auth selection"
```

### Task 2: 对齐后台快照保存与认证恢复门槛

**Files:**
- Modify: `auth/auth-store.js`
- Modify: `tests/auth-session.test.js`
- Modify: `tests/message-router.test.js`

**Interfaces:**
- Consumes: `authStore.prepare(snapshot)`、`authStore.save(snapshot)` 和 `getMissingAuthFields(auth)`。
- Produces: 不制造设备 ID 的原样准备、同 `sessionId` 合并保存，以及仅要求当前请求实际需要的 `accessToken`、`deviceId`、`accessExpiresAt`。

- [ ] **Step 1: 添加后台认证契约的失败测试**

```js
test('后台不生成网页设备 ID，并保留同会话 refresh token', async () => {
  const chrome = createChromeMock({
    pikpakAuth: { sessionId: 's1', accessToken: 'a1', refreshToken: 'r1', deviceId: 'd1' }
  });
  const store = createAuthStore(chrome);
  const incoming = { sessionId: 's1', accessToken: 'a2', refreshToken: '', deviceId: 'd1' };
  assert.deepEqual(await store.prepare(incoming), incoming);
  await store.save(incoming);
  assert.equal(chrome.snapshot().pikpakAuth.refreshToken, 'r1');
});

test('有效 access 与网页设备上下文不因缺少可选字段被拒绝', () => {
  assert.deepEqual(getMissingAuthFields({
    accessToken: 'access', deviceId: 'device', accessExpiresAt: Date.now() + 60_000
  }), []);
});
```

在 `tests/message-router.test.js` 增加 `TOKEN_SYNC` 使用上述最小有效快照后先保存、再调用 `runner.resumePausedAuth()` 的断言：

```js
test('可选字段缺失的有效网页快照保存后恢复任务', async () => {
  const { router, calls } = createHarness();
  const snapshot = {
    sessionId: 'pikpak:u::device:credentials_web',
    accessToken: 'access', refreshToken: '', userId: '', clientId: '',
    deviceId: 'device', accessExpiresAt: 1_800_000_000_000
  };
  assert.deepEqual(await router.route(
    { type: 'TOKEN_SYNC', snapshot },
    { url: 'https://mypikpak.com/drive' }
  ), { ok: true });
  assert.deepEqual(calls.slice(-2), [['save-auth', snapshot], ['resume-paused-auth']]);
});
```

- [ ] **Step 2: 运行定向测试确认 RED**

Run: `node --test tests/auth-session.test.js tests/message-router.test.js`

Expected: 当前随机生成设备 ID、严格要求 refresh/user/client 或覆盖同会话 refresh 的断言失败。

- [ ] **Step 3: 实现最小后台合并与门槛**

将必需字段收窄并删除随机设备生成：

```js
const REQUIRED_AUTH_FIELDS = Object.freeze(['accessToken', 'deviceId']);

export function getMissingAuthFields(auth) {
  const missing = REQUIRED_AUTH_FIELDS.filter((field) => !auth?.[field]);
  if (!Number.isFinite(Number(auth?.accessExpiresAt))) missing.push('accessExpiresAt');
  return missing;
}

function mergeSnapshot(current, incoming) {
  if (!current || current.sessionId !== incoming.sessionId) return { ...incoming };
  const accessChanged = Boolean(incoming.accessToken && incoming.accessToken !== current.accessToken);
  const merged = { ...current };
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== '' && value !== undefined && value !== null) merged[key] = value;
  }
  if (accessChanged && !incoming.captchaToken) merged.captchaToken = '';
  return merged;
}
```

`prepare(snapshot)` 直接返回浅拷贝；`save(snapshot)` 先读取现有 `pikpakAuth`，合并后一次 `chrome.storage.local.set` 写入 `{ pikpakAuth, pikpakAuthIssue: null }`。保留现有问题对象递归脱敏。

- [ ] **Step 4: 运行 Task 2 测试确认 GREEN**

Run: `node --test tests/auth-session.test.js tests/message-router.test.js`

Expected: 全部 PASS，且 `TOKEN_SYNC_ISSUE` 不恢复任务、来源白名单和公开状态脱敏仍通过。

- [ ] **Step 5: 提交后台快照改动**

```powershell
git add -- auth/auth-store.js tests/auth-session.test.js tests/message-router.test.js
git -c user.name=Codex -c user.email=codex@local commit -m "fix: persist compatible PikPak auth snapshots"
```

### Task 3: 对齐网页版 token 刷新与 captcha 认证

**Files:**
- Create: `lib/md5.js`
- Modify: `api/errors.js`
- Modify: `api/pikpak-client.js`
- Modify: `tests/pikpak-client.test.js`

**Interfaces:**
- Consumes: `authStore.get/save/clear`，以及父项目固定网页参数和 MD5 captcha 签名规则。
- Produces: `createPikPakClient()` 的现有 `checkLogin/listFolderPage/getFile/trashFiles` 接口不变；内部支持一次 token 刷新和一次 captcha 初始化。

- [ ] **Step 1: 添加固定客户端、刷新和 captcha 的失败测试**

```js
test('缺少可选网页字段时用固定客户端访问 about', async () => {
  const snapshot = makeAuthSnapshot({ refreshToken: '', userId: '', clientId: '' });
  const { client, requests } = makeClient([jsonResponse({ quota: {} })], snapshot);
  await client.checkLogin();
  assert.equal(requests[0].headers['x-client-id'], 'YUMx5nI8ZU8Ap8pm');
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
  ]);
  await client.checkLogin();
  const init = requests.find(({ url }) => url.includes('/v1/shield/captcha/init'));
  assert.equal(JSON.parse(init.body).captcha_token, '');
  assert.equal(authStore.snapshot.captchaToken, 'ck0.new');
  assert.equal(requests.filter(({ url }) => url.endsWith('/drive/v1/about')).length, 2);
});
```

参数化增加 `4122`、`4121`、`16` 时只刷新一次后重试，并验证 captcha 二次失败不会循环：

```js
for (const errorCode of [4122, 4121, 16]) {
  test(`error_code ${errorCode} 只刷新一次后重试`, async () => {
    const { client, requests } = makeClient([
      jsonResponse({ error_code: errorCode }),
      jsonResponse({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 }),
      jsonResponse({ quota: {} })
    ]);
    await client.checkLogin();
    assert.equal(requests.filter(({ url }) => url.includes('/v1/auth/token')).length, 1);
    assert.equal(requests.filter(({ url }) => url.endsWith('/drive/v1/about')).length, 2);
  });
}

test('captcha 重试后再次 code 9 直接失败', async () => {
  const { client, requests } = makeClient([
    jsonResponse({ error_code: 9 }),
    jsonResponse({ captcha_token: 'ck0.new' }),
    jsonResponse({ error_code: 9 })
  ]);
  await assert.rejects(client.checkLogin(), (error) => error.apiCode === 9);
  assert.equal(requests.filter(({ url }) => url.includes('/shield/captcha/init')).length, 1);
});
```

- [ ] **Step 2: 运行 API 定向测试确认 RED**

Run: `node --test tests/pikpak-client.test.js`

Expected: 固定 client、`client_secret`、access 错误刷新和 captcha 初始化用例失败；现有分页、回收站、限流和脱敏用例继续执行。

- [ ] **Step 3: 引入父项目 MD5 并实现网页版认证流**

将 `D:\code\netdisk-saver\lib\md5.js` 的 MIT 许可实现原样复制到独立项目 `lib/md5.js`，由 `api/pikpak-client.js` 顶部导入：

```js
import '../lib/md5.js';

const WEB_CLIENT_ID = 'YUMx5nI8ZU8Ap8pm';
const WEB_CLIENT_SECRET = 'dbw2OtmVEeuUvIptb1Coyg';
const CLIENT_VERSION = '2.0.0';
const PACKAGE_NAME = 'mypikpak.com';
const ACCESS_ERROR_CODES = new Set([4122, 4121, 16]);
```

把父项目 `WEB_ALGORITHMS` 逐项复制到客户端，并实现：

```js
function captchaSign(clientId, deviceId, timestamp) {
  let value = clientId + CLIENT_VERSION + PACKAGE_NAME + deviceId + timestamp;
  for (const algorithm of WEB_ALGORITHMS) value = globalThis.NSMD5(value + algorithm);
  return `1.${value}`;
}

function effectiveClientId(auth) {
  return auth.clientId || WEB_CLIENT_ID;
}
```

`getUsableAuth()` 只要求有效 access token、deviceId 和有效期；接近过期时才要求 refresh token。`refreshAuth()` 拒绝非网页 clientId，body 加入 `client_secret`，并保存轮换后的 refresh token。

`refreshCaptcha(action, auth)` 调用 `/v1/shield/captcha/init?client_id=...`，请求体使用空 `captcha_token`、相同 `device_id`、当前毫秒时间戳、固定版本/包名和 `captcha_sign`；成功后保存新 captcha token。drive 请求捕获结构化 `apiCode`：access 错误码只刷新一次，code 9 只初始化 captcha 一次，随后重试原请求。

在 `api/errors.js` 为 `ApiRequestError` 增加非敏感数值字段：

```js
constructor(message, { kind = 'api', status = 0, retryAfterMs, reason = 'api-error', apiCode = 0 } = {}) {
  super(String(message || 'PikPak API request failed'));
  this.apiCode = Number(apiCode) || 0;
}
```

构造错误前继续通过 `redactApiMessage` 移除 access、refresh、captcha 和 device 值；保留现有 HTTP 状态和 `Retry-After` 分类。

- [ ] **Step 4: 运行 API 与任务恢复测试确认 GREEN**

Run: `node --test tests/pikpak-client.test.js tests/retry-policy.test.js tests/task-runner.test.js`

Expected: 全部 PASS；短/长限流重试、401 暂停、captcha 暂停兜底和持久 alarm 语义不变。

- [ ] **Step 5: 提交 API 认证改动**

```powershell
git add -- lib/md5.js api/errors.js api/pikpak-client.js tests/pikpak-client.test.js
git -c user.name=Codex -c user.email=codex@local commit -m "fix: match netdisk-saver PikPak authentication"
```

### Task 4: 全量验证、打包并同步 Edge 加载目录

**Files:**
- Modify only if checks expose a direct defect: `scripts/check-runtime.mjs`
- Generated and ignored: `dist/pikpak-deduplicator-0.1.0.zip`
- External runtime target: `H:\pikpak-deduplicator-0.1.0`

**Interfaces:**
- Consumes: Tasks 1–3 的已提交运行时文件。
- Produces: 通过全量自动化的 ZIP，以及与工作树运行时文件哈希一致的 Edge 加载目录。

- [ ] **Step 1: 运行完整静态与自动化检查**

Run: `npm run check`

Expected: runtime JS 语法、危险永久删除/下载/遥测/外域扫描通过，全部 Node 测试 PASS。

- [ ] **Step 2: 构建发布 ZIP**

Run: `npm run package`

Expected: `dist/pikpak-deduplicator-0.1.0.zip` 根目录包含 `manifest.json`，并包含 `lib/md5.js`、认证、API、后台、任务、存储和 dashboard 运行时文件；不包含 `.git`、测试或设计文档。

- [ ] **Step 3: 同步当前 Edge 加载目录**

把 ZIP 解包后的完整运行时目录同步到 `H:\pikpak-deduplicator-0.1.0`，覆盖旧扩展文件但不触碰该目录以外内容。同步后比较以下文件 SHA-256：

```powershell
$files = @(
  'auth\session-core.js',
  'auth\auth-store.js',
  'content\pikpak-session-sync.js',
  'api\errors.js',
  'api\pikpak-client.js',
  'lib\md5.js',
  'background\message-router.js',
  'background\service-worker.js',
  'manifest.json'
)
$files | ForEach-Object {
  $source = (Get-FileHash -Algorithm SHA256 -LiteralPath $_).Hash
  $loaded = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path 'H:\pikpak-deduplicator-0.1.0' $_)).Hash
  [pscustomobject]@{ File = $_; Match = $source -eq $loaded }
}
```

Expected: 每一项 `Match` 都为 `True`。

- [ ] **Step 4: 记录真实 Edge 复验边界**

让用户在 `edge://extensions` 对扩展点击“重新加载”，刷新已登录的 `https://mypikpak.com/`，等待最多 5 秒，再打开扩展并点击“开始新扫描”。只有界面显示“已同步登录态”且扫描文件/目录计数开始变化时，真实账号验收才记为 PASS；否则记录精确阶段和公开错误码，不读取或输出 token。

- [ ] **Step 5: 检查工作树与提交状态**

```powershell
git diff --check
git status --short
git log --oneline -5
```

Expected: 源码和测试改动均已提交；仅允许 `.gitignore` 已排除的 `dist` 构建产物留在磁盘。
