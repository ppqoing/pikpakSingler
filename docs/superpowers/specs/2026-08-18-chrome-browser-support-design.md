# Chrome 浏览器适配设计

## 目标

在不破坏现有 Edge 安装包、扫描、选择、登录同步、自动重试、诊断日志和移入回收站行为的前提下，让插件能够作为本地解压扩展安装到 Google Chrome，并提供可重复执行的真实 Chrome 自动烟雾测试。

## 方案选择

采用“一套标准 Manifest V3 运行时 + 分浏览器构建产物”的方案。

- 保留现有 Edge 构建命令、目录和 ZIP 名称，避免已有用户和发布流程失效。
- Chrome 与 Edge 共用 `manifest.json` 和全部运行时代码，避免复制认证、扫描或删除逻辑。
- 新增 Chrome 专用暂存目录和 ZIP，名称中明确包含 `chrome`。
- 新增真实 Chrome for Testing 烟雾测试，使用隔离的临时用户数据目录，不读写用户日常 Chrome 配置。

不采用 Chrome-only 改造，因为它会破坏 Edge 安装说明和现有产物；不采用双份 Manifest/运行时代码，因为当前使用的 `chrome.*` Manifest V3 API 已是两种浏览器共同支持的接口，复制会增加漂移风险。

## 构建与产物

现有 `npm run package` 行为保持不变，继续生成：

- `dist/stage/`
- `dist/pikpak-deduplicator-1.0.0.zip`

新增 `npm run package:chrome`，生成：

- `dist/chrome-stage/`
- `dist/pikpak-deduplicator-chrome-1.0.0.zip`

两个 ZIP 都直接以 `manifest.json` 为根文件，只包含运行时白名单文件。Chrome 构建复用现有运行时文件清单，不新增浏览器专用业务代码。

## Chrome 自动测试

新增 `npm run test:chrome`，流程如下：

1. 检测 `CHROME_FOR_TESTING_PATH`，也允许开发者通过 `CHROME_PATH` 显式指定兼容测试二进制。
2. 创建临时 Chrome 用户数据目录，避免触碰真实账号、Cookie、扩展和设置。
3. 以 `--load-extension` 和 `--disable-extensions-except` 加载 `dist/chrome-stage`。
4. 通过 Chrome DevTools Protocol 找到扩展及其管理页。
5. 验证 Manifest 被 Chrome 接受、后台 Service Worker 可运行、管理页标题和关键按钮存在。
6. 从管理页调用扩展消息接口，验证 `GET_STATE` 能返回公开状态且不暴露凭证字段。
7. 关闭测试 Chrome 并清理临时目录。

Chrome 官方品牌版从 137 起移除了 `--load-extension`，因此自动烟雾测试不能回退到普通 Chrome Stable。自动化使用官方 Chrome for Testing；普通 Chrome Stable 通过 `chrome://extensions/` 开发者模式加载 `dist/chrome-stage`，并由 Computer Use 做本地安装页面核对。

测试不登录真实 PikPak 账号、不扫描真实云盘，也不执行移入回收站。真实账号验收仍属于用户数据变更边界；扩展运行能力由 Chrome for Testing 隔离烟雾测试覆盖，本地安装入口由 Chrome Stable 开发者模式覆盖。

## 兼容性与错误处理

- Manifest 保持版本 3，继续使用 `chrome.runtime`、`chrome.storage`、`chrome.alarms`、`chrome.downloads`、`chrome.tabs` 和 `chrome.action`。
- 自动测试找不到 Chrome for Testing、浏览器启动失败、扩展未出现或消息接口失败时必须以非零退出码结束，并输出明确诊断。
- Chrome 测试使用唯一临时目录和动态调试端口，避免与已打开的 Chrome 实例竞争默认用户配置锁。
- 无论成功或失败，都尝试终止测试启动的 Chrome 进程并清理临时数据。

## 文档

README 的项目介绍改为同时支持 Chrome 与 Edge，并分别给出：

- Chrome 本地加载 `dist/chrome-stage` 的步骤；
- Edge 本地加载 `dist/stage` 的步骤；
- Chrome 构建、自动测试命令和测试边界；
- Chrome ZIP 的准确文件名。

## 验证标准

- 新增测试先在功能缺失状态下失败，再由最小实现转绿。
- 现有 Node.js 回归测试通过；若现有 `dist` 被外部进程锁定，使用不依赖该目录的干净临时副本验证打包，不能修改 ACL 或强制删除用户文件。
- Chrome 专用 ZIP 内容通过白名单检查。
- 本机安装的 Google Chrome 能从隔离配置加载解压扩展，打开管理页并完成后台消息往返。
- Git 差异仅包含 Chrome 适配、测试、构建和文档相关文件。
