# PikPak 云端文件去重扩展实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建一个可在 Microsoft Edge 加载的独立 Manifest V3 扩展，全量读取 PikPak 云端文件元数据，以服务端校验值和字节大小识别重复文件，并把用户选中的路径安全地移入回收站。

**Architecture:** 管理页只通过消息调用后台 service worker；后台使用 PikPak 网页登录态调用内部 API，并把扫描队列、文件元数据、选择状态、删除结果和重试时间持久化到 IndexedDB。领域规则保持为无浏览器依赖的纯 JavaScript，扫描和删除按小批次运行，使用 `chrome.alarms` 作为限流重试与后台恢复的唤醒机制。

**Tech Stack:** Microsoft Edge / Chromium Manifest V3、原生 JavaScript ES modules、HTML/CSS、IndexedDB、Chrome Extension APIs、Node.js 22 内置测试运行器、`fake-indexeddb`（仅测试）、PowerShell 7 打包脚本。

## Global Constraints

- 项目根目录固定为 `D:\code\netdisk-saver\pikpak-deduplicator`，不得修改父目录中的现有“网盘快存”扩展。
- 扫描只访问文件列表和元数据接口；不得请求下载链接、读取文件内容或在本地计算文件内容哈希。
- 判重键严格为 `checksumType + ":" + checksumValue + ":" + sizeBytes`；优先 `hash`，仅在其为空时使用 `md5_checksum`，不同算法不得混组。
- 缺少服务端校验值的文件不进入重复组，不得退化为文件名、路径、扩展名或时间判重。
- 每次“开始新扫描”必须清空旧索引并从根目录重新扫描；不实现增量或定时扫描。
- 自动批量选择会重置当前选择，且不会自动选中某组全部成员；手动操作允许整组全部选中。
- 删除只允许调用 `batchTrash` 类回收站操作；项目中不得实现 `batchDelete`、永久删除或清空回收站。
- `429`、`500`、`502`、`503`、`504`、`509` 和网络临时错误无限次定时重试，优先 `Retry-After`，单次退避最长 10 分钟。
- 访问令牌、刷新令牌、captcha token、Cookie 和设备标识不得进入 IndexedDB、日志、DOM 或错误详情。
- 运行时代码不引入第三方依赖；`fake-indexeddb` 只允许存在于 `devDependencies`。
- 所有用户文档和界面文案使用中文。

---

## 文件结构

```text
pikpak-deduplicator/
├─ manifest.json                         # MV3 权限、后台、管理页入口与登录同步脚本
├─ package.json                          # Node 测试与检查命令，仅含测试依赖
├─ README.md                             # 中文安装、使用、安全边界与验收状态
├─ auth/
│  ├─ session-core.js                    # 登录快照选择、合并、来源校验和脱敏
│  └─ auth-store.js                      # chrome.storage.local 登录态读写
├─ content/
│  └─ pikpak-session-sync.js             # mypikpak.com localStorage 同步
├─ api/
│  ├─ errors.js                          # API 错误类型与响应归一化
│  └─ pikpak-client.js                   # 列表、单文件复核、token 刷新与 batchTrash
├─ core/
│  ├─ file-metadata.js                   # 服务端校验值提取与文件元数据归一化
│  ├─ path-order.js                      # 完整路径构造和自然正反序
│  ├─ selection-policy.js                # 首项/非首项批量选择纯规则
│  └─ retry-policy.js                    # Retry-After、错误分类与退避时间
├─ storage/
│  ├─ db.js                              # IndexedDB 建库、迁移与事务助手
│  └─ dedup-repository.js                # 扫描、分组、选择、任务和删除结果仓储
├─ tasks/
│  ├─ scan-task.js                       # 单页扫描、递归目录队列与扫描收尾
│  └─ trash-task.js                      # 删除快照、逐项复核和批量移入回收站
├─ background/
│  ├─ message-router.js                  # 严格消息白名单与来源校验
│  ├─ task-runner.js                     # 持久任务泵、watchdog 与 alarms 恢复
│  └─ service-worker.js                  # MV3 事件注册与依赖装配
├─ dashboard/
│  ├─ index.html                         # 独立管理页结构与统一确认对话框
│  ├─ styles.css                         # 大数据表格、状态与响应式样式
│  ├─ dashboard-model.js                 # 管理页状态和后台消息适配
│  ├─ virtual-list.js                    # 固定行高窗口计算和 DOM 窗口化
│  └─ app.js                             # 事件绑定、渲染、分页与倒计时
├─ scripts/
│  ├─ check-runtime.mjs                  # manifest 引用、JS 语法和危险路由扫描
│  └─ build-package.ps1                  # 只打包运行时文件到 dist ZIP
└─ tests/
   ├─ manifest.test.js
   ├─ file-metadata.test.js
   ├─ path-order.test.js
   ├─ selection-policy.test.js
   ├─ retry-policy.test.js
   ├─ auth-session.test.js
   ├─ dedup-repository.test.js
   ├─ pikpak-client.test.js
   ├─ scan-task.test.js
   ├─ trash-task.test.js
   ├─ message-router.test.js
   ├─ task-runner.test.js
   ├─ dashboard-model.test.js
   ├─ virtual-list.test.js
   └─ helpers/
      ├─ chrome-mock.js
      ├─ pikpak-fixtures.js
      └─ repository-fixture.js
```

### Task 1: 建立可加载、可测试的 MV3 项目骨架

**Files:**
- Create: `manifest.json`
- Create: `package.json`
- Create: `background/service-worker.js`
- Create: `dashboard/index.html`
- Create: `dashboard/styles.css`
- Create: `content/pikpak-session-sync.js`
- Create: `auth/session-core.js`
- Create: `tests/manifest.test.js`

**Interfaces:**
- Consumes: 已批准设计文档中的权限和页面边界。
- Produces: Edge 可识别的 MV3 清单；后续任务可创建清单中已声明的运行时文件。

- [ ] **Step 1: 写清单结构失败测试**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';

test('manifest 只声明 PikPak 去重所需权限', async () => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions.sort(), ['alarms', 'storage', 'unlimitedStorage']);
  assert.deepEqual(manifest.host_permissions.sort(), [
    'https://api-drive.mypikpak.com/*',
    'https://mypikpak.com/*',
    'https://user.mypikpak.com/*',
  ]);
  assert.equal(manifest.background.type, 'module');
  assert.equal(manifest.content_scripts.length, 1);
  assert.deepEqual(manifest.content_scripts[0].matches, ['https://mypikpak.com/*']);
  await access(new URL(`../${manifest.background.service_worker}`, import.meta.url));
});
```

- [ ] **Step 2: 运行测试并确认因文件缺失失败**

Run: `node --test tests/manifest.test.js`

Expected: FAIL，错误包含无法读取 `manifest.json`。

- [ ] **Step 3: 写最小项目清单和空入口**

`manifest.json` 使用以下精确主体：

```json
{
  "manifest_version": 3,
  "name": "PikPak 云端去重",
  "version": "0.1.0",
  "description": "仅使用 PikPak 服务端校验值扫描重复文件，并按路径选择后移入回收站。",
  "permissions": ["storage", "unlimitedStorage", "alarms"],
  "host_permissions": [
    "https://mypikpak.com/*",
    "https://api-drive.mypikpak.com/*",
    "https://user.mypikpak.com/*"
  ],
  "background": { "service_worker": "background/service-worker.js", "type": "module" },
  "content_scripts": [{
    "matches": ["https://mypikpak.com/*"],
    "js": ["auth/session-core.js", "content/pikpak-session-sync.js"],
    "run_at": "document_idle"
  }],
  "action": { "default_title": "打开 PikPak 云端去重" }
}
```

`package.json` 设置 `"type": "module"`、`"engines": {"node": ">=22"}`，脚本为 `"test": "node --test"`。三个初始运行时脚本必须语法有效且不执行 API 请求；测试依赖在 Task 4 首次需要时加入。

- [ ] **Step 4: 运行清单测试和运行时语法检查**

Run: `npm test -- tests/manifest.test.js`

Expected: PASS。

Run: `node --check background/service-worker.js && node --check content/pikpak-session-sync.js && node --check auth/session-core.js`

Expected: 三个命令退出码均为 0。

- [ ] **Step 5: 提交骨架**

```bash
git add manifest.json package.json background dashboard content auth tests/manifest.test.js
git commit -m "chore: scaffold PikPak deduplicator extension"
```

### Task 2: 实现服务端校验值、路径和自然排序领域规则

**Files:**
- Create: `core/file-metadata.js`
- Create: `core/path-order.js`
- Create: `tests/file-metadata.test.js`
- Create: `tests/path-order.test.js`

**Interfaces:**
- Consumes: PikPak 条目字段 `id`、`kind`、`name`、`parent_id`、`size`、`hash`、`md5_checksum`、`trashed`、`phase`。
- Produces: `pickServerChecksum(entry) -> { type, value } | null`；`makeDuplicateKey(checksum, sizeBytes) -> string | null`；`normalizeEntry(entry, parentPath) -> NormalizedEntry`；`joinCloudPath(parentPath, name) -> string`；`compareFullPaths(a, b, direction) -> number`。

- [ ] **Step 1: 写校验值优先级和缺失值失败测试**

```js
test('优先使用 hash，只有 hash 为空时才使用 md5_checksum', () => {
  assert.deepEqual(pickServerChecksum({ hash: 'GCID', md5_checksum: 'MD5' }), {
    type: 'pikpak-gcid', value: 'GCID'
  });
  assert.deepEqual(pickServerChecksum({ hash: '', md5_checksum: 'MD5' }), {
    type: 'md5', value: 'MD5'
  });
  assert.equal(pickServerChecksum({ hash: '', md5_checksum: '' }), null);
});

test('不同算法不能形成相同重复键', () => {
  assert.notEqual(
    makeDuplicateKey({ type: 'pikpak-gcid', value: 'same' }, 12),
    makeDuplicateKey({ type: 'md5', value: 'same' }, 12)
  );
});
```

- [ ] **Step 2: 写路径构造与自然正反序失败测试**

```js
test('自然排序不区分大小写并让 file2 排在 file10 前', () => {
  const paths = ['/B/file10.mkv', '/b/file2.mkv', '/a/file.mkv'];
  assert.deepEqual(paths.toSorted((a, b) => compareFullPaths(a, b, 'asc')), [
    '/a/file.mkv', '/b/file2.mkv', '/B/file10.mkv'
  ]);
  assert.deepEqual(paths.toSorted((a, b) => compareFullPaths(a, b, 'desc')), [
    '/B/file10.mkv', '/b/file2.mkv', '/a/file.mkv'
  ]);
});
```

- [ ] **Step 3: 运行测试并确认导出缺失**

Run: `npm test -- tests/file-metadata.test.js tests/path-order.test.js`

Expected: FAIL，错误指向模块或导出不存在。

- [ ] **Step 4: 写最小纯函数实现**

```js
export function pickServerChecksum(entry) {
  const hash = String(entry.hash || '').trim();
  if (hash) return { type: 'pikpak-gcid', value: hash };
  const md5 = String(entry.md5_checksum || '').trim();
  return md5 ? { type: 'md5', value: md5 } : null;
}

export function makeDuplicateKey(checksum, sizeBytes) {
  return checksum && Number.isSafeInteger(sizeBytes) && sizeBytes >= 0
    ? `${checksum.type}:${checksum.value}:${sizeBytes}`
    : null;
}
```

`normalizeEntry` 必须把 `size` 转为安全整数，把目录与未完成文件的 `duplicateKey` 设为 `null`，并且不复制 `web_content_link`、`links` 或 `medias` 字段。`compareFullPaths` 使用单例 `Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })`。

- [ ] **Step 5: 运行领域测试**

Run: `npm test -- tests/file-metadata.test.js tests/path-order.test.js`

Expected: PASS。

- [ ] **Step 6: 提交领域元数据规则**

```bash
git add core/file-metadata.js core/path-order.js tests/file-metadata.test.js tests/path-order.test.js
git commit -m "feat: normalize PikPak checksum metadata"
```

### Task 3: 实现批量选择与手动整组选择规则

**Files:**
- Create: `core/selection-policy.js`
- Create: `tests/selection-policy.test.js`

**Interfaces:**
- Consumes: `compareFullPaths(a, b, direction)`；分组形状 `{ duplicateKey, members: [{ id, fullPath }] }`。
- Produces: `selectByStrategy(groups, { mode, direction }) -> Set<string>`，其中 `mode` 仅接受 `first` 或 `non-first`；`setManualSelection(currentIds, fileId, selected) -> Set<string>`。

- [ ] **Step 1: 写两种批量策略和整组手选失败测试**

```js
test('批量策略重置选择且不会自动全选整组', () => {
  const groups = [{ duplicateKey: 'g', members: [
    { id: '10', fullPath: '/file10' },
    { id: '2', fullPath: '/file2' },
  ] }];
  assert.deepEqual([...selectByStrategy(groups, { mode: 'non-first', direction: 'asc' })], ['10']);
  assert.deepEqual([...selectByStrategy(groups, { mode: 'first', direction: 'asc' })], ['2']);
});

test('手动选择允许整组全部成员被选中', () => {
  let ids = new Set(['2']);
  ids = setManualSelection(ids, '10', true);
  assert.deepEqual(new Set(ids), new Set(['2', '10']));
});
```

- [ ] **Step 2: 运行测试并确认失败**

Run: `npm test -- tests/selection-policy.test.js`

Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现选择策略并拒绝未知 mode/direction**

```js
export function selectByStrategy(groups, { mode, direction }) {
  if (!['first', 'non-first'].includes(mode)) throw new TypeError('未知批量选择策略');
  if (!['asc', 'desc'].includes(direction)) throw new TypeError('未知路径排序方向');
  const selected = new Set();
  for (const group of groups) {
    const members = group.members.toSorted((a, b) => compareFullPaths(a.fullPath, b.fullPath, direction));
    const targets = mode === 'first' ? members.slice(0, 1) : members.slice(1);
    for (const member of targets) selected.add(member.id);
  }
  return selected;
}
```

- [ ] **Step 4: 运行测试**

Run: `npm test -- tests/selection-policy.test.js`

Expected: PASS，覆盖二成员、三成员、正序、倒序和空输入。

- [ ] **Step 5: 提交选择规则**

```bash
git add core/selection-policy.js tests/selection-policy.test.js
git commit -m "feat: add path-based selection strategies"
```

### Task 4: 建立可恢复的 IndexedDB 数据层

**Files:**
- Create: `storage/db.js`
- Create: `storage/dedup-repository.js`
- Create: `tests/dedup-repository.test.js`
- Create: `tests/helpers/repository-fixture.js`
- Modify: `package.json`

**Interfaces:**
- Consumes: `NormalizedEntry` 和 Task 3 的选择策略。
- Produces: `openDedupDatabase({ indexedDB, IDBKeyRange }) -> Promise<IDBDatabase>`；`createDedupRepository(db) -> DedupRepository`。
- `DedupRepository` methods: `resetForNewScan(scan)`, `commitScanPage(page)`, `takeNextFolder(scanId)`, `getFolder(scanId, folderId)`, `countFiles(scanId)`, `getScan(scanId)`, `finalizeScan(scanId)`, `replaceSelection(scanId, mode, direction)`, `setManualSelection(scanId, fileId, selected)`, `getSelectionSummary(scanId)`, `listGroupsPage(query)`, `createTrashJob(job)`, `takeTrashCandidates(jobId, limit)`, `recordTrashResults(jobId, results)`, `getJob(jobId)`, `listResumableJobs()`, `updateJob(jobId, patch)`, `cancelJob(jobId)`, `saveJobRetry(jobId, retry)`, `clearJobRetry(jobId)`。

- [ ] **Step 1: 添加 fake-indexeddb 并写建库失败测试**

Run: `npm install --save-dev fake-indexeddb@^6`

```js
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';

test('数据库创建全部仓库和关键索引', async () => {
  const db = await openDedupDatabase({ indexedDB, IDBKeyRange });
  assert.deepEqual([...db.objectStoreNames].sort(), [
    'duplicateGroups', 'files', 'folderQueue', 'jobs',
    'scanRuns', 'selection', 'trashResults'
  ]);
  const tx = db.transaction('files');
  assert.equal(tx.objectStore('files').indexNames.contains('byScanDuplicate'), true);
});
```

- [ ] **Step 2: 写原子重扫、分页提交和 100001 条记录测试**

测试必须证明：`resetForNewScan` 删除旧扫描数据并只创建一个根目录队列项；`commitScanPage` 在一个事务中写文件、子目录、下一页游标和计数；生成 100001 个条目后通过索引计数，测试代码不调用 `getAll()` 读取全库。

- [ ] **Step 3: 运行测试并确认缺少数据层**

Run: `npm test -- tests/dedup-repository.test.js`

Expected: FAIL，模块不存在。

- [ ] **Step 4: 实现数据库版本 1 和事务助手**

数据库使用复合主键：`files [scanId,id]`、`folderQueue [scanId,folderId]`、`duplicateGroups [scanId,duplicateKey]`、`selection [scanId,fileId]`、`trashResults [jobId,fileId]`。`files.byScanDuplicate` 为 `[scanId,duplicateKey]`，`selection.byScanSelected` 为 `[scanId,selected]`。

```js
export async function openDedupDatabase({ indexedDB = globalThis.indexedDB, IDBKeyRange = globalThis.IDBKeyRange } = {}) {
  if (!indexedDB || !IDBKeyRange) throw new Error('IndexedDB 不可用');
  // 打开 pikpak-deduplicator，版本 1；onupgradeneeded 中创建七个仓库和索引。
}
```

`commitScanPage` 必须先由测试构造失败注入，验证任何一个写入失败时计数、游标、文件和分组增量全部回滚。

- [ ] **Step 5: 实现游标式分组、选择和删除仓储方法**

`finalizeScan` 删除成员数小于 2 的分组并计算扫描汇总；`replaceSelection` 先清空当前扫描选择，再逐组读取成员并分块写选择；`listGroupsPage` 返回不超过 100 个组及其成员，不允许全库 `getAll()`。

- [ ] **Step 6: 运行数据层测试**

Run: `npm test -- tests/dedup-repository.test.js`

Expected: PASS；100001 条生成数据测试完成且进程内存不依赖全量数组读取。

- [ ] **Step 7: 提交 IndexedDB 数据层**

```bash
git add package.json package-lock.json storage tests/dedup-repository.test.js tests/helpers/repository-fixture.js
git commit -m "feat: persist large dedup scans in IndexedDB"
```

### Task 5: 实现网页登录态同步和敏感信息边界

**Files:**
- Modify: `auth/session-core.js`
- Create: `auth/auth-store.js`
- Modify: `content/pikpak-session-sync.js`
- Create: `tests/auth-session.test.js`
- Create: `tests/helpers/chrome-mock.js`

**Interfaces:**
- Consumes: `mypikpak.com` localStorage 键值对和 `chrome.storage.local`。
- Produces: `PikPakAuthSession.selectSnapshot(entries, { now })`、`mergeSnapshot(current, incoming)`、`isAllowedSyncSender(url)`、`redactSecrets(value)`；`createAuthStore(chrome).get/save/clear/saveIssue`。

- [ ] **Step 1: 写成对快照、来源限制和脱敏失败测试**

```js
test('不会把不同 localStorage 项中的 access 和 refresh token 拼接', () => {
  const result = PikPakAuthSession.selectSnapshot([
    ['sdk-a', JSON.stringify({ access_token: makeJwt('u1'), refresh_token: 'r1', device_id: DEVICE })],
    ['sdk-b', JSON.stringify({ access_token: makeJwt('u2'), refresh_token: 'r2', device_id: DEVICE })],
  ], { now: NOW });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ambiguous_snapshot');
});

test('只接受 mypikpak.com 内容脚本来源并隐藏 token', () => {
  assert.equal(PikPakAuthSession.isAllowedSyncSender('https://mypikpak.com/drive'), true);
  assert.equal(PikPakAuthSession.isAllowedSyncSender('https://evil.example/'), false);
  assert.doesNotMatch(PikPakAuthSession.redactSecrets('refresh_token=r-secret'), /r-secret/);
});
```

- [ ] **Step 2: 运行测试并确认初始空实现失败**

Run: `npm test -- tests/auth-session.test.js`

Expected: FAIL，缺少登录快照 API。

- [ ] **Step 3: 从现有用户项目抽取并收窄 PikPak 会话逻辑**

只保留 PikPak 平台：解析 JWT、同一 localStorage 项内递归收集字段、补全单一设备上下文、按过期时间选择候选、合并轮换后的 access/refresh token。发生并列冲突时返回 `ambiguous_snapshot`，不得猜测。

`content/pikpak-session-sync.js` 每 5 秒检查一次变化，只发送 `{ type: 'TOKEN_SYNC', snapshot }` 或脱敏后的 `{ type: 'TOKEN_SYNC_ISSUE', issue }`，不得把快照渲染到页面。

- [ ] **Step 4: 实现 auth-store 原子保存**

```js
export function createAuthStore(chromeApi) {
  return {
    async get() { return (await chromeApi.storage.local.get('pikpakAuth')).pikpakAuth || null; },
    async save(snapshot) { await chromeApi.storage.local.set({ pikpakAuth: snapshot, pikpakAuthIssue: null }); },
    async clear() { await chromeApi.storage.local.remove(['pikpakAuth', 'pikpakAuthIssue']); },
    async saveIssue(issue) { await chromeApi.storage.local.set({ pikpakAuthIssue: sanitizeIssue(issue) }); },
  };
}
```

- [ ] **Step 5: 运行登录态测试和语法检查**

Run: `npm test -- tests/auth-session.test.js`

Expected: PASS。

Run: `node --check auth/session-core.js && node --check auth/auth-store.js && node --check content/pikpak-session-sync.js`

Expected: 全部退出码为 0。

- [ ] **Step 6: 提交登录态同步**

```bash
git add auth content tests/auth-session.test.js tests/helpers/chrome-mock.js
git commit -m "feat: sync PikPak web session safely"
```

### Task 6: 实现 PikPak 元数据 API 和无限次定时重试策略

**Files:**
- Create: `api/errors.js`
- Create: `api/pikpak-client.js`
- Create: `core/retry-policy.js`
- Create: `tests/pikpak-client.test.js`
- Create: `tests/retry-policy.test.js`
- Create: `tests/helpers/pikpak-fixtures.js`

**Interfaces:**
- Consumes: `authStore.get/save/clear` 和标准 `fetch`。
- Produces: `createPikPakClient({ fetchImpl, authStore, now })`，方法 `checkLogin()`, `listFolderPage({ parentId, pageToken })`, `getFile(fileId)`, `trashFiles(fileIds)`；`ApiRequestError`；`classifyRetry(error, { attempt, nowMs }) -> { kind, delayMs?, nextRetryAt?, reason }`。

- [ ] **Step 1: 写只读列表、单文件复核和 batchTrash 请求测试**

```js
test('列表请求只读取非回收站完整条目并保持分页令牌', async () => {
  const page = await client.listFolderPage({ parentId: 'folder-1', pageToken: 'next-1' });
  assert.equal(page.nextPageToken, 'next-2');
  assert.match(requests[0].url, /\/drive\/v1\/files/);
  assert.match(requests[0].url, /page_token=next-1/);
  assert.doesNotMatch(requests[0].url, /download|content_link|media/);
});

test('移入回收站只调用 batchTrash', async () => {
  await client.trashFiles(['f1', 'f2']);
  assert.equal(requests[0].method, 'PATCH');
  assert.match(requests[0].url, /\/drive\/v1\/files:batchTrash$/);
  assert.deepEqual(JSON.parse(requests[0].body), { ids: ['f1', 'f2'] });
});
```

- [ ] **Step 2: 写 Retry-After 和无限退避失败测试**

```js
test('Retry-After 优先，退避在第 9 次后仍可继续且封顶十分钟', () => {
  assert.equal(classifyRetry(apiError(429, { retryAfter: '120' }), { attempt: 0, nowMs: 0 }).delayMs, 120000);
  assert.equal(classifyRetry(apiError(503), { attempt: 100, nowMs: 0 }).delayMs, 600000);
  assert.equal(classifyRetry(apiError(403), { attempt: 0, nowMs: 0 }).kind, 'terminal');
});
```

- [ ] **Step 3: 运行测试并确认模块缺失**

Run: `npm test -- tests/pikpak-client.test.js tests/retry-policy.test.js`

Expected: FAIL。

- [ ] **Step 4: 实现认证请求和一次 token 刷新**

API 根地址固定为 `https://api-drive.mypikpak.com`，token 根地址固定为 `https://user.mypikpak.com`。请求只携带 `Authorization`、`X-Client-ID`、可用时的 `X-Device-ID` 与 `X-Captcha-Token`。访问令牌接近过期时使用同一网页客户端身份刷新一次，保存服务端轮换后的 refresh token；`invalid_grant` 清除扩展登录态并返回 `pause-auth`。

`listFolderPage` 使用 `limit=500`、`with_audit=true` 和 `phase=PHASE_TYPE_COMPLETE, trashed=false` 过滤。`getFile` 仅返回复核所需字段。任何响应错误都先脱敏再构造 `ApiRequestError`。

- [ ] **Step 5: 实现重试分类**

```js
const FALLBACK_DELAYS = [5000, 15000, 30000, 60000, 120000];
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504, 509]);

export function classifyRetry(error, { attempt, nowMs }) {
  if (error.kind === 'auth' || error.kind === 'captcha') return { kind: 'pause-auth', reason: error.kind };
  if (error.kind === 'network' || RETRYABLE_STATUS.has(error.status)) {
    const delayMs = Math.min(error.retryAfterMs ?? fallbackDelay(attempt), 600000);
    return { kind: 'retry', delayMs, nextRetryAt: nowMs + delayMs, reason: error.reason };
  }
  return { kind: 'terminal', reason: error.reason };
}
```

- [ ] **Step 6: 运行 API 和重试测试**

Run: `npm test -- tests/pikpak-client.test.js tests/retry-policy.test.js`

Expected: PASS，且测试覆盖 `429/500/502/503/504/509`、网络错误、验证码暂停和权限终止。

- [ ] **Step 7: 提交 API 客户端**

```bash
git add api core/retry-policy.js tests/pikpak-client.test.js tests/retry-policy.test.js tests/helpers/pikpak-fixtures.js
git commit -m "feat: add PikPak metadata and trash API"
```

### Task 7: 实现全量递归扫描任务

**Files:**
- Create: `tasks/scan-task.js`
- Create: `tests/scan-task.test.js`

**Interfaces:**
- Consumes: `client.listFolderPage`、`normalizeEntry` 和仓储的扫描方法。
- Produces: `startNewScan({ repo, scanId, nowMs })`；`processNextScanPage({ repo, client, scanId }) -> { state: 'continue'|'complete'|'cancelled' }`。

- [ ] **Step 1: 写新扫描清空旧数据和递归分页失败测试**

```js
test('新扫描从根目录开始并在提交当前页后保存下一页游标', async () => {
  await startNewScan({ repo, scanId: 's2', nowMs: 200 });
  await processNextScanPage({ repo, client, scanId: 's2' });
  assert.deepEqual(await repo.getFolder('s2', ''), { path: '/', pageToken: 'p2', status: 'pending' });
  assert.equal(await repo.countFiles('s2'), 500);
});

test('缺少校验值的文件计数但不进入重复组', async () => {
  await runFixture([{ id: 'a', kind: 'drive#file', size: '3', hash: '' }]);
  assert.equal((await repo.getScan('s')).missingChecksumCount, 1);
  assert.equal((await repo.listGroupsPage({ scanId: 's', limit: 100 })).groups.length, 0);
});
```

- [ ] **Step 2: 写不读取下载字段的测试**

测试夹具给文件加入会在 getter 被读取时抛错的 `web_content_link`、`links` 和 `medias` 字段；完整扫描必须通过，证明归一化只读取白名单元数据字段。

- [ ] **Step 3: 运行扫描测试并确认失败**

Run: `npm test -- tests/scan-task.test.js`

Expected: FAIL，任务模块不存在。

- [ ] **Step 4: 实现单页持久化扫描**

```js
export async function processNextScanPage({ repo, client, scanId }) {
  const scan = await repo.getScan(scanId);
  if (scan.cancelRequested) return { state: 'cancelled' };
  const folder = await repo.takeNextFolder(scanId);
  if (!folder) {
    await repo.finalizeScan(scanId);
    await repo.replaceSelection(scanId, 'non-first', 'asc');
    return { state: 'complete' };
  }
  const page = await client.listFolderPage({ parentId: folder.folderId, pageToken: folder.pageToken });
  const entries = page.files.map((entry) => normalizeEntry(entry, folder.path));
  await repo.commitScanPage({ scanId, folder, entries, nextPageToken: page.nextPageToken });
  return { state: 'continue' };
}
```

目录进入队列时保存其完整路径；文件只在 `kind=drive#file`、`phase=PHASE_TYPE_COMPLETE`、`trashed=false` 时计入。每页成功后才移动游标。

- [ ] **Step 5: 运行扫描测试**

Run: `npm test -- tests/scan-task.test.js`

Expected: PASS，覆盖多层目录、空目录、多页、取消、事务失败后同页重试和扫描完成后的默认非首项选择。

- [ ] **Step 6: 提交扫描任务**

```bash
git add tasks/scan-task.js tests/scan-task.test.js
git commit -m "feat: scan all PikPak metadata recursively"
```

### Task 8: 实现删除前复核和批量移入回收站

**Files:**
- Create: `tasks/trash-task.js`
- Create: `tests/trash-task.test.js`

**Interfaces:**
- Consumes: `client.getFile`、`client.trashFiles`、`pickServerChecksum` 和仓储删除方法。
- Produces: `createTrashJobFromSelection({ repo, scanId, jobId, nowMs })`；`processNextTrashBatch({ repo, client, jobId, batchSize = 50 }) -> { state }`。

- [ ] **Step 1: 写选择快照和整组允许删除失败测试**

```js
test('手动选中的整组全部进入删除任务快照', async () => {
  await repo.setManualSelection('s', 'f1', true);
  await repo.setManualSelection('s', 'f2', true);
  await createTrashJobFromSelection({ repo, scanId: 's', jobId: 't', nowMs: 1 });
  assert.deepEqual((await repo.takeTrashCandidates('t', 50)).map((x) => x.fileId).sort(), ['f1', 'f2']);
});
```

- [ ] **Step 2: 写复核跳过和 batchTrash 失败测试**

覆盖以下精确结果码：`missing`、`already-trashed`、`kind-changed`、`size-changed`、`checksum-changed`、`trashed`、`retry-wait`、`failed`。只有复核通过的 ID 才能传入 `client.trashFiles`。

- [ ] **Step 3: 运行测试并确认失败**

Run: `npm test -- tests/trash-task.test.js`

Expected: FAIL。

- [ ] **Step 4: 实现删除任务快照和复核**

```js
function matchesFrozenTarget(current, target) {
  const checksum = pickServerChecksum(current);
  if (current.trashed) return 'already-trashed';
  if (current.kind !== 'drive#file') return 'kind-changed';
  if (Number(current.size) !== target.sizeBytes) return 'size-changed';
  if (!checksum || checksum.type !== target.checksumType || checksum.value !== target.checksumValue) {
    return 'checksum-changed';
  }
  return 'ok';
}
```

`createTrashJobFromSelection` 冻结文件 ID、扫描路径、校验类型、校验值和大小；不得在执行过程中重新读取实时选择集合。

- [ ] **Step 5: 实现 50 项批次、幂等结果与失败重试**

先逐项 `getFile`，再把通过项的 ID 一次传给 `trashFiles`。成功项标记 `trashed`，确定性跳过项不重试；可重试 API 错误由上层 task runner 持久化等待，成功结果再次运行时不得重复提交。

- [ ] **Step 6: 运行删除测试并扫描危险字符串**

Run: `npm test -- tests/trash-task.test.js`

Expected: PASS。

Run: `rg -n "batchDelete|trash:empty|永久删除|清空回收站" api tasks background dashboard`

Expected: 无匹配。

- [ ] **Step 7: 提交回收站任务**

```bash
git add tasks/trash-task.js tests/trash-task.test.js
git commit -m "feat: revalidate files before moving to trash"
```

### Task 9: 实现消息路由、持久任务泵和 alarms 恢复

**Files:**
- Create: `background/message-router.js`
- Create: `background/task-runner.js`
- Modify: `background/service-worker.js`
- Create: `tests/message-router.test.js`
- Create: `tests/task-runner.test.js`

**Interfaces:**
- Consumes: auth store、repository、PikPak client、scan task、trash task 和 `classifyRetry`。
- Produces: `createMessageRouter(deps).route(message, sender)`；`createTaskRunner(deps).pump()`、`.wake(jobId)`、`.cancel(jobId)`；注册 `runtime.onMessage`、`alarms.onAlarm`、`runtime.onStartup`、`runtime.onInstalled` 和 `action.onClicked`。

- [ ] **Step 1: 写严格消息白名单和来源校验失败测试**

允许的消息类型固定为：`GET_STATE`、`OPEN_LOGIN`、`TOKEN_SYNC`、`TOKEN_SYNC_ISSUE`、`CLEAR_AUTH`、`START_SCAN`、`CANCEL_JOB`、`SET_SORT_DIRECTION`、`APPLY_SELECTION_STRATEGY`、`SET_FILE_SELECTION`、`LIST_GROUPS`、`GET_DELETE_PREVIEW`、`START_TRASH`、`RETRY_FAILED_TRASH`。未知类型返回 `{ ok:false, code:'unknown-message' }`；只有 `mypikpak.com` 内容脚本能发送 token 消息。

- [ ] **Step 2: 写 retry alarm 和后台恢复失败测试**

```js
test('限流会先保存 nextRetryAt 再创建 alarm，alarm 后继续同一任务', async () => {
  client.listFolderPage.mockRejectedValueOnce(apiError(429, { retryAfter: '5' }));
  await runner.pump('scan-job');
  assert.equal((await repo.getJob('scan-job')).nextRetryAt, NOW + 5000);
  assert.deepEqual(chrome.alarms.created.at(-1), { name: 'pikpak-job:scan-job', when: NOW + 5000 });
  await chrome.alarms.fire('pikpak-job:scan-job');
  assert.equal(client.listFolderPage.calls.length, 2);
});
```

- [ ] **Step 3: 运行后台测试并确认失败**

Run: `npm test -- tests/message-router.test.js tests/task-runner.test.js`

Expected: FAIL。

- [ ] **Step 4: 实现任务泵和 watchdog**

`pump(jobId)` 使用进程内 `Set` 防止同一任务并发运行。每处理一页或一批都已由仓储提交；继续运行前创建 30 秒 watchdog alarm，成功进入下一批时刷新 alarm。遇到 retry 时保存 `attempt`、`nextRetryAt`、脱敏原因后创建精确 one-shot alarm；遇到登录或 captcha 错误时标记 `paused-auth`，不创建无限 alarm。

同一 service worker 生命周期内用零延迟调度继续下一批；如果 worker 被 Edge 终止，watchdog、`onStartup` 或重新打开管理页会扫描未完成任务并恢复。

- [ ] **Step 5: 实现 service worker 装配和管理页入口**

```js
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/index.html') });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  router.route(message, sender).then(sendResponse, (error) => sendResponse(toPublicError(error)));
  return true;
});
```

`toPublicError` 只返回脱敏后的 `code`、`message` 和非敏感诊断。启动时恢复 `running`、`retry-wait` 和 watchdog 超时任务。

- [ ] **Step 6: 运行后台测试**

Run: `npm test -- tests/message-router.test.js tests/task-runner.test.js`

Expected: PASS，覆盖重复唤醒不并发、取消停止新请求、无限次 retry 计数继续增长、登录暂停和管理页重新打开恢复。

- [ ] **Step 7: 提交后台协调层**

```bash
git add background tests/message-router.test.js tests/task-runner.test.js
git commit -m "feat: resume persistent jobs with alarms"
```

### Task 10: 实现 10 万级管理页、虚拟列表与普通删除确认

**Files:**
- Modify: `dashboard/index.html`
- Modify: `dashboard/styles.css`
- Create: `dashboard/dashboard-model.js`
- Create: `dashboard/virtual-list.js`
- Create: `dashboard/app.js`
- Create: `tests/dashboard-model.test.js`
- Create: `tests/virtual-list.test.js`

**Interfaces:**
- Consumes: Task 9 的后台消息协议和每页最多 100 个重复组的数据。
- Produces: `createDashboardModel(sendMessage)`；`computeVisibleRange({ scrollTop, viewportHeight, rowCount, rowHeight, overscan })`；可直接打开的管理页。

- [ ] **Step 1: 写管理页状态动作失败测试**

```js
test('两种批量动作发送重置式策略，手动动作只更新一项', async () => {
  const sent = [];
  const model = createDashboardModel(async (message) => { sent.push(message); return { ok: true }; });
  await model.applyStrategy('non-first');
  await model.setFileSelection('f1', true);
  assert.deepEqual(sent, [
    { type: 'APPLY_SELECTION_STRATEGY', mode: 'non-first', direction: 'asc' },
    { type: 'SET_FILE_SELECTION', fileId: 'f1', selected: true },
  ]);
});
```

- [ ] **Step 2: 写窗口化范围失败测试**

```js
test('十万行只返回视口附近的渲染窗口', () => {
  const range = computeVisibleRange({ scrollTop: 220000, viewportHeight: 600, rowCount: 100000, rowHeight: 44, overscan: 6 });
  assert.ok(range.end - range.start < 40);
  assert.ok(range.start > 4900);
});
```

- [ ] **Step 3: 运行管理页测试并确认失败**

Run: `npm test -- tests/dashboard-model.test.js tests/virtual-list.test.js`

Expected: FAIL。

- [ ] **Step 4: 实现中文管理页结构**

页面固定包含：账号区、扫描控制和重试倒计时、五项扫描汇总、路径正序/倒序、批量选中首项、批量选中非首项、仅显示已选项、结果分页、虚拟列表、所选汇总、移入回收站按钮、普通 `<dialog>` 确认、删除进度与失败重试。

确认对话框显示所选文件数、重复组数、总大小和路径预览；不增加“整组已全选”的专属警告。按钮在无选择或任务运行时禁用。

- [ ] **Step 5: 实现每页 100 组和扁平行虚拟化**

管理页一次只请求 100 个组；把当前页展开状态转换为固定 56px 的组标题行和 44px 的成员行。DOM 只创建 `computeVisibleRange` 返回的行，使用顶部和底部空白垫片维持滚动位置。切页时释放旧行和事件引用。

- [ ] **Step 6: 实现实时刷新和可访问性**

任务运行时每秒请求 `GET_STATE`，等待重试时用本地时钟显示倒计时；完成或暂停后停止高频轮询。复选框、排序按钮、折叠按钮和对话框具有中文可访问名称，键盘可操作，颜色不是唯一状态表达。

- [ ] **Step 7: 运行管理页测试和静态页面检查**

Run: `npm test -- tests/dashboard-model.test.js tests/virtual-list.test.js`

Expected: PASS。

Run: `node --check dashboard/dashboard-model.js && node --check dashboard/virtual-list.js && node --check dashboard/app.js`

Expected: 全部退出码为 0。

- [ ] **Step 8: 提交管理页**

```bash
git add dashboard tests/dashboard-model.test.js tests/virtual-list.test.js
git commit -m "feat: add virtualized duplicate review dashboard"
```

### Task 11: 完成运行时安全检查、发布包和中文交付文档

**Files:**
- Create: `scripts/check-runtime.mjs`
- Create: `scripts/build-package.ps1`
- Create: `README.md`
- Modify: `package.json`
- Modify: `tests/manifest.test.js`

**Interfaces:**
- Consumes: 全部运行时文件和 manifest。
- Produces: `npm run check`、`npm run package`；`dist/pikpak-deduplicator-0.1.0.zip`。

- [ ] **Step 1: 扩展清单测试覆盖全部运行时引用**

测试从 manifest 收集 service worker、content scripts，并明确检查 `dashboard/index.html` 及其 CSS/JS 存在。再递归读取 `api/`、`tasks/`、`background/`、`dashboard/`，断言不包含 `batchDelete`、`trash:empty`、下载端点、遥测 URL或非 PikPak 网络域名。

- [ ] **Step 2: 写运行时检查脚本**

`scripts/check-runtime.mjs` 必须：解析 manifest；确认版本 `0.1.0` 和权限精确集合；收集运行时 `.js`；对每个文件调用当前 Node 的 `--check`；扫描禁止字符串；任一步失败时退出非零。

`package.json` 新增：

```json
{
  "scripts": {
    "test": "node --test",
    "check": "node scripts/check-runtime.mjs && node --test",
    "package": "powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-package.ps1"
  }
}
```

- [ ] **Step 3: 写只包含运行时文件的打包脚本**

`build-package.ps1` 从脚本位置解析项目根目录，验证目标位于项目内，仅重建精确的 `dist/stage`，复制 `manifest.json`、`auth/`、`content/`、`api/`、`core/`、`storage/`、`tasks/`、`background/`、`dashboard/`，再用 `Compress-Archive` 生成 `dist/pikpak-deduplicator-0.1.0.zip`。ZIP 根目录必须直接包含 `manifest.json`，不得包含 `tests/`、`docs/`、`scripts/`、`node_modules/` 或第二层项目目录。

- [ ] **Step 4: 写中文 README**

README 包含：功能与“不下载”边界、`edge://extensions/` 加载步骤、网页登录、全量扫描、正反序和两种批量选择、手动整组选择、普通删除确认、回收站恢复说明、自动限流重试、接口非官方风险、隐私说明、构建命令和真实账号验收表。

真实账号登录、真实校验字段、10 万级真实性能和实际移入回收站在未运行前标为 `未验证`，不得标为通过。

- [ ] **Step 5: 运行完整自动化验证**

Run: `npm run check`

Expected: 所有 Node 测试通过，所有运行时 JavaScript 语法检查通过，危险路由扫描无结果。

- [ ] **Step 6: 构建并检查发布 ZIP**

Run: `npm run package`

Expected: 生成 `dist/pikpak-deduplicator-0.1.0.zip`。

Run: `powershell -NoProfile -Command "Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[IO.Compression.ZipFile]::OpenRead('dist/pikpak-deduplicator-0.1.0.zip'); $z.Entries.FullName; $z.Dispose()"`

Expected: 第一层含 `manifest.json`；无 `tests/`、`docs/`、`scripts/`、`node_modules/`。

- [ ] **Step 7: 检查工作区并提交交付物源码**

Run: `git status --short`

Expected: 仅有本任务预期的 README、脚本、package 文件和测试变更；`dist/` 应在 `.gitignore` 中且不提交。

```bash
git add .gitignore README.md package.json package-lock.json scripts tests/manifest.test.js
git commit -m "docs: package PikPak deduplicator for Edge"
```

## 最终验收检查点

- [ ] `npm run check` 最新一次运行全部通过。
- [ ] 发布 ZIP 根目录含 `manifest.json`，只包含运行时文件。
- [ ] `rg -n "batchDelete|trash:empty" api tasks background dashboard` 无结果。
- [ ] `rg -n "web_content_link|download_url|medias.*link" api tasks core` 无下载路径使用。
- [ ] 自动测试证明不同校验算法不混组、缺少校验值不判重、两种批量选择不自动全选整组、手动可以整组全选。
- [ ] 自动测试证明删除前复核与 `batchTrash` 唯一路由。
- [ ] 自动测试证明限流重试无次数上限、单次最长 10 分钟，并能由 alarm 恢复。
- [ ] Edge 真实账号验收未运行的项目在 README 中保持 `未验证`。
