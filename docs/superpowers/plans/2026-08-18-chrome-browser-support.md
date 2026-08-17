# Chrome Browser Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 保留现有 Edge 产物，并新增可在 Google Chrome 本地加载的独立产物和可重复的真实 Chrome 自动烟雾测试。

**Architecture:** Chrome 与 Edge 共用现有 Manifest V3 运行时。构建脚本通过浏览器参数选择输出目录和 ZIP 名称；Chrome 烟雾测试使用临时用户数据目录启动本机 Chrome，通过 DevTools Protocol 打开扩展管理页并验证后台消息往返，不访问真实 PikPak 数据。

**Tech Stack:** Microsoft Edge/Google Chrome Manifest V3、Node.js 22、Windows PowerShell、Node.js Test Runner、Chrome DevTools Protocol。

## Global Constraints

- `npm run package`、`dist/stage/` 和 `dist/pikpak-deduplicator-1.0.0.zip` 的现有 Edge 行为必须保持不变。
- Chrome 与 Edge 必须共用 `manifest.json` 和运行时代码，不复制认证、扫描、选择、重试或回收站逻辑。
- Chrome 测试必须使用临时用户数据目录，不能读取或修改用户日常 Chrome 配置。
- 自动测试不能登录真实 PikPak、扫描真实云盘或执行移入回收站。
- 不修改 ACL，不强制清理被其他进程占用的既有 `dist`；打包测试使用项目内独立临时输出目录。

---

### Task 1: Chrome 构建产物

**Files:**
- Modify: `scripts/build-package.ps1`
- Modify: `package.json`
- Modify: `tests/manifest.test.js`
- Create: `tests/chrome-support.test.js`

**Interfaces:**
- Consumes: 现有运行时白名单和 `manifest.json` 版本 `1.0.0`。
- Produces: `build-package.ps1 -Browser edge|chrome -OutputRoot <project-child>`；npm 命令 `package:chrome`；Chrome 目录 `chrome-stage` 与 ZIP `pikpak-deduplicator-chrome-1.0.0.zip`。

- [ ] **Step 1: 写 Chrome 打包失败测试**

在 `tests/chrome-support.test.js` 中从项目内 `.tmp` 创建唯一输出目录，执行：

```js
const build = spawnSync('powershell', [
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', buildScript,
  '-Browser', 'chrome', '-OutputRoot', outputRoot,
], { cwd: resolve(projectRoot, 'tests'), encoding: 'utf8' });
assert.equal(build.status, 0, commandFailure(build));
assert.deepEqual(await listZipEntries(zipPath), expectedRuntimeEntries);
```

同时断言 `package.json` 包含：

```js
assert.equal(scripts['package:chrome'],
  'powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-package.ps1 -Browser chrome');
```

- [ ] **Step 2: 运行测试并确认 RED**

Run: `node --test tests/chrome-support.test.js`

Expected: FAIL，因为构建脚本尚未接受 `Browser` / `OutputRoot`，且 `package:chrome` 不存在。

- [ ] **Step 3: 最小化实现参数化构建**

将 `scripts/build-package.ps1` 参数改为：

```powershell
param(
  [ValidateSet('edge', 'chrome')][string]$Browser = 'edge',
  [string]$OutputRoot = ''
)
```

空 `OutputRoot` 使用项目 `dist`；非空值必须解析为项目根目录内的子目录并通过现有 reparse-point 防护。输出名映射固定为：

```powershell
$stageName = if ($Browser -eq 'chrome') { 'chrome-stage' } else { 'stage' }
$zipName = if ($Browser -eq 'chrome') {
  'pikpak-deduplicator-chrome-1.0.0.zip'
} else {
  'pikpak-deduplicator-1.0.0.zip'
}
```

在 `package.json` 添加 `package:chrome`，不改现有 `package`。

- [ ] **Step 4: 让现有打包测试使用独立临时输出**

修改 `tests/manifest.test.js`，为 Edge 打包测试传 `-Browser edge -OutputRoot <unique-project-temp>`，并在 `finally` 清理该唯一目录；ZIP 内容断言保持不变。不得删除或接管既有 `dist/stage`。

- [ ] **Step 5: 运行 GREEN 与相关回归**

Run: `node --test tests/chrome-support.test.js tests/manifest.test.js`

Expected: PASS，Edge 和 Chrome ZIP 都只含同一运行时白名单。

- [ ] **Step 6: 提交**

```powershell
git add -- scripts/build-package.ps1 package.json tests/manifest.test.js tests/chrome-support.test.js
git commit -m "build: add Chrome extension package"
```

### Task 2: 隔离 Chrome 自动烟雾测试

**Files:**
- Create: `scripts/chrome-smoke-lib.mjs`
- Create: `scripts/test-chrome-local.mjs`
- Modify: `tests/chrome-support.test.js`
- Modify: `package.json`

**Interfaces:**
- Consumes: `dist/chrome-stage`、本机 Chrome 路径或 `CHROME_PATH`。
- Produces: `findChromeExecutable()`、`buildChromeArguments()`、`findInstalledExtensionId()`、`assertDashboardSnapshot()`；npm 命令 `test:chrome`。

- [ ] **Step 1: 写烟雾测试辅助函数的失败测试**

测试标准路径回退、隔离启动参数、从 Chrome Preferences 找到与 `chrome-stage` 路径一致的扩展 ID，以及下列页面快照验证：

```js
assertDashboardSnapshot({
  title: 'PikPak 云端去重',
  controls: {
    'open-login': true,
    'refresh-auth': true,
    'start-scan': true,
    'select-first': true,
    'select-non-first': true,
    'clear-selection': true,
    'open-trash-confirm': true,
    'export-logs': true,
  },
  messageResponse: { ok: true, result: { authenticated: false } },
});
```

- [ ] **Step 2: 运行测试并确认 RED**

Run: `node --test tests/chrome-support.test.js`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `scripts/chrome-smoke-lib.mjs`。

- [ ] **Step 3: 实现纯辅助函数**

`scripts/chrome-smoke-lib.mjs` 只负责路径检测、启动参数构造、Preferences 解析和页面结果验证。Chrome 参数必须包含：

```js
[
  `--user-data-dir=${userDataDir}`,
  `--disable-extensions-except=${extensionDir}`,
  `--load-extension=${extensionDir}`,
  '--remote-debugging-port=0',
  '--no-first-run',
  '--no-default-browser-check',
]
```

- [ ] **Step 4: 实现真实 Chrome 驱动脚本**

`scripts/test-chrome-local.mjs` 必须：

1. 校验 `dist/chrome-stage/manifest.json` 存在；
2. 创建 `os.tmpdir()` 下的唯一用户数据目录；
3. 启动 Chrome 并轮询 `DevToolsActivePort`；
4. 轮询 `Default/Preferences` 得到扩展 ID；
5. 使用 `/json/new?chrome-extension://<id>/dashboard/index.html` 创建页面；
6. 通过 DevTools WebSocket 执行 DOM 检查和 `chrome.runtime.sendMessage({ type: 'GET_STATE' })`；
7. 调用 DevTools `Browser.close`，等待进程退出，并在 `finally` 清理临时目录；
8. 任一等待在 30 秒超时后报出明确阶段名称并以非零码结束。

- [ ] **Step 5: 添加 npm 命令并运行 GREEN**

在 `package.json` 添加：

```json
"test:chrome": "npm run package:chrome && node scripts/test-chrome-local.mjs"
```

Run: `node --test tests/chrome-support.test.js`

Expected: PASS。

- [ ] **Step 6: 提交**

```powershell
git add -- scripts/chrome-smoke-lib.mjs scripts/test-chrome-local.mjs tests/chrome-support.test.js package.json
git commit -m "test: add isolated Chrome smoke test"
```

### Task 3: Chrome 使用文档与真实验收

**Files:**
- Modify: `README.md`
- Modify: `tests/chrome-support.test.js`

**Interfaces:**
- Consumes: Task 1 的 Chrome 产物名称和 Task 2 的 npm 命令。
- Produces: Chrome 本地安装、构建、自动测试和测试边界说明。

- [ ] **Step 1: 写 README 失败断言**

在 `tests/chrome-support.test.js` 断言 README 包含：

```js
assert.match(readme, /chrome:\/\/extensions\//i);
assert.match(readme, /dist\/chrome-stage/);
assert.match(readme, /npm run package:chrome/);
assert.match(readme, /npm run test:chrome/);
assert.match(readme, /pikpak-deduplicator-chrome-1\.0\.0\.zip/);
```

- [ ] **Step 2: 运行测试并确认 RED**

Run: `node --test tests/chrome-support.test.js`

Expected: FAIL，因为 README 尚未包含 Chrome 本地安装与构建说明。

- [ ] **Step 3: 更新 README**

将项目介绍改为 Chrome/Edge 双浏览器；在“安装扩展”中优先给出 Chrome 的 `chrome://extensions/`、开发者模式和 `dist/chrome-stage`，保留 Edge 的 `edge://extensions/` 与 `dist/stage`。构建说明加入 `package:chrome`、`test:chrome`、Chrome ZIP 名称，并明确自动烟雾测试不访问真实 PikPak 数据。

- [ ] **Step 4: 运行文档测试与静态检查**

Run: `node --test tests/chrome-support.test.js tests/manifest.test.js`

Run: `node scripts/check-runtime.mjs`

Expected: 全部 PASS。

- [ ] **Step 5: 构建并运行本机 Chrome 自动测试**

Run: `npm run test:chrome`

Expected: 输出 Chrome 可执行文件、扩展 ID、管理页检查结果和 `GET_STATE` 成功结果，退出码 0。若 Windows 沙箱阻止 GUI 启动，使用已经获批的 GUI 权限重跑；不能改用用户默认 Chrome 配置。

- [ ] **Step 6: 使用 Computer Use 做可见页面核对**

读取 Computer Use 的 `guidance.md`、`api.md` 和 `confirmations.md`，锁定测试 Chrome 窗口，截图确认管理页显示 Chrome 中的扩展 UI。不得点击“开始新扫描”或“移入回收站”。

- [ ] **Step 7: 完整回归与提交**

Run: `npm test`

Run: `git diff --check`

Expected: 0 failures；若仅既有 `dist` 锁导致失败，必须在独立临时输出修正测试后重新获得干净结果，不能把失败报告为通过。

```powershell
git add -- README.md tests/chrome-support.test.js
git commit -m "docs: add Chrome local installation guide"
```
