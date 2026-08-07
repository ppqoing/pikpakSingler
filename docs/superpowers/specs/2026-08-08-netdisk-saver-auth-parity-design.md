# PikPak 去重扩展登录态兼容设计

## 目标

独立扩展的 PikPak 登录链路改为与 `D:\code\netdisk-saver` 当前实现保持一致，解决真实 Edge 中网页已登录但扩展无法同步、刷新或继续扫描的问题。扫描、去重、选择和移入回收站逻辑不变。

## 方案

### 登录态提取

以 `netdisk-saver/lib/auth-session.js` 为行为基准，完整支持：

- 同一顶层 localStorage 项内递归提取 access token、refresh token、用户、客户端、设备和 captcha 上下文；
- `credentials_<clientId>`、直接 token 键、`deviceid`、`_deviceid`、`device_sign`、`client_version` 和 `captcha_<clientId>`；
- PikPak `deviceid` 规范化、唯一设备上下文补全、同分候选冲突拒绝；
- 按完整候选评分选择，不把不同会话的 token 拼接；
- SPA 登录完成、token 轮换或上下文变化后每 5 秒自动重新同步。

独立扩展保留 `TOKEN_SYNC`、`TOKEN_SYNC_ISSUE` 消息名和 `PikPakAuthSession` 全局对象名，其余选择语义与 `netdisk-saver` 一致。

### API 认证兼容

以 `netdisk-saver/api/pikpak.js` 的认证行为为基准：

- 使用网页版固定 `clientId`、`clientSecret`、版本号和包名作为缺失字段的兼容值；
- 有有效 access token 时允许检查登录和访问网盘，refresh token 仅在刷新时强制要求；
- 刷新请求包含 `client_secret`，保存轮换后的 access token 和 refresh token；
- 遇到 access 错误码时刷新一次，遇到 captcha 错误码时按相同签名算法初始化一次 captcha；
- 继续使用当前项目的限流、网络错误分类和持久任务恢复机制；
- 所有错误和公开状态继续脱敏，不向 DOM、IndexedDB 或日志暴露 token、设备值或完整响应。

文件列表、单文件复核和移入回收站仍调用独立扩展已有 API 路由，不引入分享保存、建目录或永久删除能力。

## 数据流

1. `mypikpak.com` 内容脚本读取 localStorage，按 `netdisk-saver` 规则生成快照。
2. 后台校验来源，只把完整快照写入 `chrome.storage.local`，同会话 token 轮换采用合并语义。
3. API 客户端按网页版固定参数补足兼容上下文，必要时刷新 token 或 captcha。
4. 新快照保存后恢复 `paused-auth` 扫描或回收站任务。

## 测试与验收

- 将 `netdisk-saver` 中直接键、设备签名、captcha、候选评分和会话合并用例移植为独立项目回归测试；
- 增加固定客户端兼容、refresh `client_secret`、access 错误刷新和 captcha 单次重试测试；
- 保持完整 `npm run check`、运行时危险路由扫描和发布 ZIP 内容检查通过；
- 自动化通过后同步到 Edge 当前加载目录 `H:\pikpak-deduplicator-0.1.0`；真实账号显示已同步并开始扫描由 Edge 现场复验。

## 范围外

- 不修改扫描、重复键、路径排序、选择或回收站语义；
- 不引入账号密码读取、下载文件、永久删除、遥测或第三方网络目标；
- 不让独立扩展在运行时依赖父项目文件。
