# PikPak 本地错误日志实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为扫描和回收站任务增加脱敏滚动日志、终止失败自动下载和 Dashboard 手动导出，并保留足够的安全上下文继续判定当前 `permission_denied`。

**Architecture:** IndexedDB v3 新增独立日志仓库；诊断模块只接受白名单字段并输出 NDJSON。API 客户端和扫描任务给错误补充安全上下文，任务执行器记录重试/暂停/终止事件并只在终止失败后自动导出。消息路由和 Dashboard 只增加一个手动导出入口，不改变原有任务与文件操作。

**Tech Stack:** Edge Manifest V3、ES modules、IndexedDB、`chrome.downloads`、Node.js 22 `node:test`、`fake-indexeddb`。

## Global Constraints

- 不记录 Cookie、Authorization、access token、refresh token、captcha token、密码、设备签名、请求头或响应正文。
- URL 只记录大写 HTTP 方法与 pathname，不记录查询参数。
- 失败目录路径可以进入仅保存在本机的日志；不得逐文件记录成功事件。
- 最多保留最新 2,000 条日志。
- 日志存储或自动下载失败不得改变扫描、重试、取消或回收站任务状态。
- 不改变判重、路径排序、批量选择、手动选择、取消全部选择、回收站及登录态同步行为。
- 在新证据出现前，不把所有 `permission_denied` 解释为 captcha，也不自动跳过目录。

---

## 文件结构

- Create: `storage/diagnostic-log-repository.js` — 日志写入、容量裁剪和按任务读取。
- Create: `diagnostics/diagnostic-logger.js` — 白名单脱敏、NDJSON 生成与本地下载。
- Create: `tests/diagnostic-logger.test.js` — 真实 fake-indexeddb 日志存储、脱敏和下载行为。
- Modify: `storage/db.js` — IndexedDB v3 与 `diagnosticLogs` 仓库。
- Modify: `api/errors.js`, `api/pikpak-client.js` — 保留安全 API operation。
- Modify: `tasks/scan-task.js` — 失败时附加目录上下文。
- Modify: `background/task-runner.js` — 生命周期日志和终止失败自动导出。
- Modify: `background/service-worker.js`, `background/message-router.js` — 装配诊断服务和公开手动导出消息。
- Modify: `dashboard/dashboard-model.js`, `dashboard/index.html`, `dashboard/app.js` — “导出诊断日志”按钮。
- Modify: `manifest.json` — 增加 `downloads` 权限。
- Modify: `scripts/check-runtime.mjs`, `scripts/build-package.ps1` — 将 `diagnostics/` 纳入运行时检查和发行包，并保持危险云端下载检查。
- Modify: relevant tests — 保留跨功能回归边界。

---

### Task 1: 持久化、脱敏和日志文件导出

**Files:**
- Create: `storage/diagnostic-log-repository.js`
- Create: `diagnostics/diagnostic-logger.js`
- Create: `tests/diagnostic-logger.test.js`
- Modify: `storage/db.js`
- Modify: `tests/dedup-repository.test.js`

**Interfaces:**
- Produces: `createDiagnosticLogRepository(db) -> { append(entry), list({ jobId?, limit? }) }`。
- Produces: `createDiagnosticLogger({ repository, downloads, getVersion, now }) -> { record(event), exportLogs({ jobId?, taskType?, automatic? }) }`。
- `record(event)` 返回已保存的白名单日志对象；未知字段被删除。
- `exportLogs(...)` 返回 `{ downloadId, filename, count }`，生成 `application/x-ndjson` data URL。

- [ ] **Step 1: 写数据库升级和容量裁剪失败测试**

在 `tests/dedup-repository.test.js` 把仓库清单加入 `diagnosticLogs`，把升级预期改为 v3，并断言旧 v2 数据仍保留。在 `tests/diagnostic-logger.test.js` 使用真实 `fake-indexeddb` 写入 2,005 条后断言只返回序号 6 到 2,005：

```js
test('日志仓库只保留最新 2000 条并可按任务读取', async () => {
  const db = await openDedupDatabase({ indexedDB, IDBKeyRange });
  const repository = createDiagnosticLogRepository(db);
  for (let sequence = 1; sequence <= 2_005; sequence += 1) {
    await repository.append({ timestamp: sequence, jobId: sequence % 2 ? 'job-a' : 'job-b', sequence });
  }
  const all = await repository.list({ limit: 2_100 });
  assert.equal(all.length, 2_000);
  assert.equal(all[0].sequence, 6);
  assert.equal(all.at(-1).sequence, 2_005);
  assert.ok((await repository.list({ jobId: 'job-a' })).every(item => item.jobId === 'job-a'));
});
```

- [ ] **Step 2: 运行 RED**

Run: `node --test tests/dedup-repository.test.js tests/diagnostic-logger.test.js`

Expected: FAIL，数据库版本仍为 2，且两个新模块不存在。

- [ ] **Step 3: 最小实现 IndexedDB v3 和日志仓库**

在 `storage/db.js`：

```js
const DATABASE_VERSION = 3;

if (oldVersion < 3) {
  const logs = db.createObjectStore('diagnosticLogs', { keyPath: 'id', autoIncrement: true });
  logs.createIndex('byTimestamp', 'timestamp');
  logs.createIndex('byJob', 'jobId');
}
```

在 `storage/diagnostic-log-repository.js` 提供严格上限：

```js
const MAX_LOG_ENTRIES = 2_000;

export function createDiagnosticLogRepository(db) {
  return { append, list };

  async function append(entry) {
    // 同一 readwrite 事务 add、count，并从 byTimestamp 最旧游标删除 overflow 条。
  }

  async function list({ jobId, limit = MAX_LOG_ENTRIES } = {}) {
    // 读取 byJob 或 byTimestamp，按 timestamp/id 正序返回最后 limit 条。
  }
}
```

- [ ] **Step 4: 写脱敏和下载失败测试**

```js
test('日志只保存白名单字段且导出内容不泄露凭证与响应正文', async () => {
  await logger.record({
    event: 'task-failed', level: 'error', jobId: 'job-1',
    operation: 'GET /drive/v1/files?token=secret', reason: 'permission_denied',
    message: 'Authorization: Bearer access-secret',
    accessToken: 'access-secret', responseBody: 'private-body'
  });
  const result = await logger.exportLogs({ jobId: 'job-1', taskType: 'scan' });
  const text = decodeURIComponent(downloads.calls[0].url.split(',')[1]);
  assert.match(text, /GET \/drive\/v1\/files/);
  assert.match(text, /permission_denied/);
  assert.doesNotMatch(text, /access-secret|private-body|responseBody|accessToken|\?token=/i);
  assert.match(result.filename, /^PikPak-Deduplicator\/logs\/pikpak-scan-job-1-/);
});
```

- [ ] **Step 5: 运行 RED**

Run: `node --test tests/diagnostic-logger.test.js`

Expected: FAIL，`createDiagnosticLogger` 不存在。

- [ ] **Step 6: 最小实现白名单记录和 NDJSON 下载**

`diagnostics/diagnostic-logger.js` 仅投影以下字段：

```js
const PUBLIC_FIELDS = [
  'level', 'event', 'jobId', 'scanId', 'taskType', 'stage', 'operation',
  'status', 'kind', 'reason', 'apiCode', 'folderId', 'folderPath',
  'hasPageToken', 'fileCount', 'folderCount', 'attempt', 'decision',
  'nextRetryAt', 'message'
];
```

`operation` 只保留 `METHOD /pathname`，字符串字段先调用 `redactApiMessage`。导出时首行写：

```js
JSON.stringify({
  format: 'pikpak-deduplicator-diagnostic-log',
  version: getVersion(),
  exportedAt: new Date(now()).toISOString(),
  count: entries.length,
})
```

随后每行一个日志对象，并调用：

```js
await downloads.download({
  url: `data:application/x-ndjson;charset=utf-8,${encodeURIComponent(text)}`,
  filename,
  saveAs: false,
  conflictAction: 'uniquify',
});
```

- [ ] **Step 7: 运行 GREEN 并提交**

Run: `node --test tests/dedup-repository.test.js tests/diagnostic-logger.test.js`

Expected: PASS。

```powershell
git add storage/db.js storage/diagnostic-log-repository.js diagnostics/diagnostic-logger.js tests/dedup-repository.test.js tests/diagnostic-logger.test.js
git commit -m "feat: persist and export diagnostic logs"
```

---

### Task 2: 给 API 与扫描失败补充安全上下文

**Files:**
- Modify: `api/errors.js`
- Modify: `api/pikpak-client.js`
- Modify: `tasks/scan-task.js`
- Modify: `tests/pikpak-client.test.js`
- Modify: `tests/scan-task.test.js`

**Interfaces:**
- Extends: `new ApiRequestError(message, { kind, status, retryAfterMs, reason, apiCode, operation })`。
- Produces: 扫描页错误的 `error.diagnosticContext = { scanId, folderId, folderPath, hasPageToken }`。
- Consumes: Task 3 的任务执行器将读取上述两个安全字段。

- [ ] **Step 1: 写 operation 脱查询参数失败测试**

```js
test('目录列表 API 错误保留方法和 pathname 但不保留查询参数', async () => {
  const { client } = makeClient([jsonResponse({ error: 'permission_denied' }, { status: 403 })]);
  await assert.rejects(client.listFolderPage({ parentId: 'folder-secret', pageToken: 'page-secret' }), error => {
    assert.equal(error.operation, 'GET /drive/v1/files');
    assert.equal(error.status, 403);
    assert.equal(error.reason, 'permission_denied');
    assert.doesNotMatch(error.operation, /folder-secret|page-secret|\?/);
    return true;
  });
});
```

- [ ] **Step 2: 写扫描目录上下文失败测试**

```js
test('扫描 API 失败附加当前目录上下文但不保存页令牌值', async () => {
  const failure = new ApiRequestError('denied', { status: 403, reason: 'permission_denied' });
  const client = { async listFolderPage() { throw failure; } };
  await assert.rejects(processNextScanPage({ repo, client, scanId: 'scan-context' }), error => {
    assert.deepEqual(error.diagnosticContext, {
      scanId: 'scan-context', folderId: 'folder-1', folderPath: '/Shared', hasPageToken: true
    });
    return true;
  });
});
```

- [ ] **Step 3: 运行 RED**

Run: `node --test tests/pikpak-client.test.js tests/scan-task.test.js`

Expected: FAIL，错误没有 `operation` 或 `diagnosticContext`。

- [ ] **Step 4: 最小实现安全错误上下文**

在 `requestJson` 入口生成：

```js
const operation = `${String(init?.method || 'GET').toUpperCase()} ${new URL(url).pathname}`;
```

所有本方法生成的 `ApiRequestError` 均携带该 `operation`；捕获下层 `ApiRequestError` 时只在其为空时补上。扫描任务只包围 `listFolderPage` 调用：

```js
try {
  page = await client.listFolderPage({ parentId, pageToken: folder.pageToken });
} catch (error) {
  error.diagnosticContext = {
    scanId,
    folderId: folder.folderId,
    folderPath: folder.fullPath,
    hasPageToken: Boolean(folder.pageToken),
  };
  throw error;
}
```

- [ ] **Step 5: 运行 GREEN 并提交**

Run: `node --test tests/pikpak-client.test.js tests/scan-task.test.js`

Expected: PASS。

```powershell
git add api/errors.js api/pikpak-client.js tasks/scan-task.js tests/pikpak-client.test.js tests/scan-task.test.js
git commit -m "feat: preserve safe scan failure context"
```

---

### Task 3: 任务日志、自动导出与失败隔离

**Files:**
- Modify: `background/task-runner.js`
- Modify: `tests/task-runner.test.js`

**Interfaces:**
- Consumes: `diagnostics.record(event)` 和 `diagnostics.exportLogs({ jobId, taskType, automatic })`。
- Default: 未注入 diagnostics 时使用空实现，现有调用方不变。
- Produces: `task-retry`、`task-paused-auth`、`task-failed`、`task-completed`、`task-cancelled` 事件。

- [ ] **Step 1: 扩展测试 harness 并写终止失败自动导出测试**

```js
test('终止失败先持久化并记录安全上下文，再自动导出一次', async () => {
  const error = apiError(403, { reason: 'permission_denied' });
  error.operation = 'GET /drive/v1/files';
  error.diagnosticContext = { folderId: 'f1', folderPath: '/Shared', hasPageToken: true };
  const harness = createHarness({ processScan: async () => { throw error; } });
  await harness.runner.pump('scan-job');
  assert.equal(harness.jobs.get('scan-job').status, 'failed');
  assert.equal(harness.diagnosticEvents.at(-1).event, 'task-failed');
  assert.equal(harness.diagnosticEvents.at(-1).folderPath, '/Shared');
  assert.deepEqual(harness.exports, [{ jobId: 'scan-job', taskType: 'scan', automatic: true }]);
});
```

- [ ] **Step 2: 写日志故障不影响任务的失败测试**

```js
test('诊断存储和自动下载失败不覆盖任务终态', async () => {
  const harness = createHarness({
    processScan: async () => { throw apiError(403, { reason: 'permission_denied' }); },
    diagnostics: {
      async record() { throw new Error('log store unavailable'); },
      async exportLogs() { throw new Error('downloads unavailable'); },
    },
  });
  assert.deepEqual(await harness.runner.pump('scan-job'), { state: 'failed' });
  assert.equal(harness.jobs.get('scan-job').status, 'failed');
});
```

- [ ] **Step 3: 写重试和认证暂停事件测试**

逐项断言 429/5xx 记录 `task-retry` 与 `nextRetryAt`，auth/captcha 记录 `task-paused-auth`，可重试错误不得自动导出。

- [ ] **Step 4: 运行 RED**

Run: `node --test tests/task-runner.test.js`

Expected: FAIL，任务执行器未调用诊断接口。

- [ ] **Step 5: 最小实现安全诊断调用**

增加默认接口和永不抛出的包装：

```js
const NULL_DIAGNOSTICS = Object.freeze({
  async record() {},
  async exportLogs() {},
});

async function safeDiagnostic(action) {
  try { return await action(); }
  catch { console.warn('PikPak diagnostic logging failed'); return null; }
}
```

在 `handleFailure` 根据现有 `decision` 投影 API 和 `diagnosticContext` 字段。重试、暂停与终止状态持久化顺序保持不变；只有 `status === 'failed'` 在持久化并清 alarm 后调用自动导出。

- [ ] **Step 6: 运行 GREEN 和相关回归并提交**

Run: `node --test tests/task-runner.test.js tests/scan-task.test.js tests/trash-task.test.js`

Expected: PASS。

```powershell
git add background/task-runner.js tests/task-runner.test.js
git commit -m "feat: log task failures and auto export"
```

---

### Task 4: Service Worker 装配与 Dashboard 手动导出

**Files:**
- Modify: `background/service-worker.js`
- Modify: `background/message-router.js`
- Modify: `dashboard/dashboard-model.js`
- Modify: `dashboard/index.html`
- Modify: `dashboard/app.js`
- Modify: `manifest.json`
- Modify: `scripts/check-runtime.mjs`
- Modify: `scripts/build-package.ps1`
- Modify: `tests/helpers/chrome-mock.js`
- Modify: `tests/message-router.test.js`
- Modify: `tests/dashboard-model.test.js`
- Modify: `tests/manifest.test.js`

**Interfaces:**
- Adds message: `{ type: 'EXPORT_DIAGNOSTIC_LOGS', jobId? }`。
- Router result: `{ ok: true, downloadId, filename, count }`。
- Dashboard model: `exportDiagnosticLogs(jobId = state.activeJobId)`。

- [ ] **Step 1: 写消息白名单和 Dashboard 模型失败测试**

```js
test('EXPORT_DIAGNOSTIC_LOGS 只导出当前任务日志', async () => {
  const { router, calls } = createHarness({
    diagnostics: {
      async exportLogs(input) {
        calls.push(['export-logs', input]);
        return { downloadId: 7, filename: 'PikPak-Deduplicator/logs/test.log', count: 3 };
      },
    },
  });
  const result = await router.route({ type: 'EXPORT_DIAGNOSTIC_LOGS' });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.at(-1), ['export-logs', { jobId: 'scan-current', taskType: 'scan', automatic: false }]);
});
```

`tests/dashboard-model.test.js` 断言模型发送 `{ type: 'EXPORT_DIAGNOSTIC_LOGS', jobId }`。

- [ ] **Step 2: 写 manifest 和真实默认装配失败测试**

`tests/manifest.test.js` 断言 `permissions` 包含 `downloads`，并继续断言不存在永久删除、下载云端文件、遥测或外域权限。扩展 service worker 的真实 loader 测试，提供 `chromeApi.downloads.download` 并确保 diagnostics 被注入 runner/router。

同时把 `diagnostics` 加入 `scripts/check-runtime.mjs`、`scripts/build-package.ps1` 和 `tests/manifest.test.js` 的运行时目录清单。危险检查继续禁止 PikPak 文件内容下载字段；本地 `chrome.downloads` 日志导出属于允许的诊断输出。

- [ ] **Step 3: 运行 RED**

Run: `node --test tests/message-router.test.js tests/dashboard-model.test.js tests/manifest.test.js`

Expected: FAIL，消息、模型方法、按钮和权限不存在。

- [ ] **Step 4: 最小实现装配、路由和按钮**

Service Worker 创建：

```js
const diagnosticRepository = createDiagnosticLogRepository(db);
const diagnostics = createDiagnosticLogger({
  repository: diagnosticRepository,
  downloads: chromeApi.downloads,
  getVersion: () => chromeApi.runtime.getManifest().version,
});
```

将 `diagnostics` 同时注入 runner 与 router。Dashboard “账号”区域或页面标题区增加：

```html
<button id="export-logs" type="button" class="button ghost">导出诊断日志</button>
```

`app.js` 事件使用现有 `runAction`：

```js
elements['export-logs'].addEventListener('click', () => runAction(
  () => model.exportDiagnosticLogs(),
  '诊断日志已保存到下载目录',
));
```

- [ ] **Step 5: 运行 GREEN 和 UI 相关回归并提交**

Run: `node --test tests/message-router.test.js tests/dashboard-model.test.js tests/manifest.test.js tests/virtual-list.test.js`

Expected: PASS。

```powershell
git add background/service-worker.js background/message-router.js dashboard/dashboard-model.js dashboard/index.html dashboard/app.js manifest.json scripts/check-runtime.mjs scripts/build-package.ps1 tests/helpers/chrome-mock.js tests/message-router.test.js tests/dashboard-model.test.js tests/manifest.test.js
git commit -m "feat: expose diagnostic log downloads"
```

---

### Task 5: 全量验证、打包与实机失败证据

**Files:**
- Modify only if verification exposes a scoped defect: files from Tasks 1–4 and their tests。
- Generated/ignored: `dist/stage`, `dist/pikpak-deduplicator-0.1.0.zip`。

**Interfaces:**
- Consumes: all previous tasks。
- Produces: loadable Edge package and a sanitized local `.log` on terminal failure。

- [ ] **Step 1: 运行静态与全量回归**

Run: `npm run check`

Expected: runtime JavaScript、危险永久删除/云端下载/遥测/外域检查全部通过，Node 全量测试 0 FAIL。

- [ ] **Step 2: 打包并核对内容**

Run: `npm run package`

Expected: ZIP 根目录包含 `manifest.json`，包含 `diagnostics/` 和 `storage/diagnostic-log-repository.js`，不包含测试、文档、源码映射或凭证。

- [ ] **Step 3: 核对工作树与文本格式**

Run: `git diff --check HEAD~4..HEAD && git status --short`

Expected: 无空白错误；只存在明确说明的忽略构建产物。

- [ ] **Step 4: Edge 实机验证**

在确认的加载目录中重新加载新包，不清除 PikPak 登录态。执行：

1. 点击“导出诊断日志”，确认 Edge 下载目录出现 `.log`；
2. 打开日志并检查不含 `Authorization`、Cookie、token、响应正文；
3. 开始新扫描，确认扫描、排序、批量选择、取消全部选择按钮仍按原行为工作；
4. 若再次终止失败，确认自动生成 `.log`，记录 `operation`、HTTP status、API code、`permission_denied` 与失败目录；
5. 按日志证据决定后续是 captcha 恢复、目录权限跳过还是 IndexedDB 修复，不在本计划内猜测扩大修改。

- [ ] **Step 5: 写中文验证记录并提交**

将命令、通过数、Edge 加载目录、日志文件名和脱敏后的根因写入 `.superpowers/sdd/2026-08-07-pikpak-deduplicator/local-error-logging-verification.md`。未跑完的长时间全量扫描必须标为 `PARTIAL`，不得写 PASS。

```powershell
git add .superpowers/sdd/2026-08-07-pikpak-deduplicator/local-error-logging-verification.md
git commit -m "docs: record diagnostic logging verification"
```
