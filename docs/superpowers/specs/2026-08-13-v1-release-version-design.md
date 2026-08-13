# PikPak 云端去重 v1.0.0 发布版本设计

## 目标

将当前插件发布版本从 `0.1.0` 统一调整为 `1.0.0`，并确保 Manifest、运行时校验、自动化测试、README 和发布 ZIP 文件名保持一致。

## 修改范围

- `manifest.json` 的扩展版本改为 `1.0.0`；
- 运行时检查脚本的预期版本改为 `1.0.0`；
- 打包脚本生成 `dist/pikpak-deduplicator-1.0.0.zip`；
- Manifest 与打包测试改为验证 `1.0.0` 和新 ZIP 文件名；
- README 中的发布产物名称改为 `pikpak-deduplicator-1.0.0.zip`；
- 使用固定测试 Manifest 版本的测试夹具同步改为 `1.0.0`，以覆盖诊断日志版本输出。

## 明确不修改

- 不修改扫描、去重、路径排序、批量选择、取消全部选择或移入回收站逻辑；
- 不修改 IndexedDB 数据库版本或迁移规则；
- 不重写历史设计与实施文档中的 `0.1.0` 记录；
- 不更改 Edge 当前加载目录 `H:\pikpak-deduplicator-0.1.0`，避免使已加载的解压扩展失效；
- 本任务不创建 Git 标签、GitHub Release，也不自动推送远端。

## 验证

1. 先让版本契约测试以期望 `1.0.0` 和新 ZIP 文件名进入 RED；
2. 更新最小生产配置与说明后，使定向测试转为 GREEN；
3. 运行 `npm run check`，要求全部运行时检查和 Node 测试通过；
4. 运行 `npm run package`，要求生成 `dist/pikpak-deduplicator-1.0.0.zip`；
5. 核对 ZIP 根目录包含 `manifest.json`，其版本为 `1.0.0`，且不包含测试、文档或凭证文件；
6. 运行 `git diff --check`，确认文本格式无错误。
