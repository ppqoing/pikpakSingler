import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

export const REQUIRED_DASHBOARD_CONTROLS = Object.freeze([
  'open-login',
  'refresh-auth',
  'start-scan',
  'select-first',
  'select-non-first',
  'clear-selection',
  'open-trash-confirm',
  'export-logs',
]);

const SENSITIVE_STATE_KEYS = new Set([
  'accesstoken',
  'refreshtoken',
  'captchatoken',
  'authorization',
  'cookie',
  'cookies',
  'deviceid',
]);

export function findChromeExecutable({ env = process.env, exists = existsSync } = {}) {
  const candidates = [
    env.CHROME_FOR_TESTING_PATH,
    env.CHROME_PATH,
  ].filter(Boolean);

  for (const candidate of new Set(candidates)) {
    if (exists(candidate)) return candidate;
  }

  throw new Error(
    '未找到 Chrome for Testing。请通过 CHROME_FOR_TESTING_PATH 指定其 chrome.exe；'
      + '普通 Chrome 137+ 已移除 --load-extension，不能用于此自动测试。',
  );
}

export function buildChromeArguments({ userDataDir, extensionDir, loadExtension = true }) {
  if (!userDataDir || !extensionDir) {
    throw new Error('Chrome 烟雾测试需要 userDataDir 和 extensionDir');
  }

  const extensionArguments = loadExtension ? [
    `--disable-extensions-except=${extensionDir}`,
    `--load-extension=${extensionDir}`,
  ] : [];

  return [
    `--user-data-dir=${userDataDir}`,
    ...extensionArguments,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-component-update',
  ];
}

export function findInstalledExtensionId(preferences, extensionDir) {
  const settings = preferences?.extensions?.settings;
  if (!settings || typeof settings !== 'object') return null;

  const expectedPath = normalizeWindowsPath(extensionDir);
  for (const [extensionId, setting] of Object.entries(settings)) {
    if (!/^[a-p]{32}$/.test(extensionId)) continue;
    if (setting?.state !== 1 || typeof setting.path !== 'string') continue;
    if (normalizeWindowsPath(setting.path) === expectedPath) return extensionId;
  }
  return null;
}

export function assertDashboardSnapshot(snapshot) {
  if (snapshot?.title !== 'PikPak 云端去重') {
    throw new Error(`Chrome 管理页标题不正确：${snapshot?.title ?? '<missing>'}`);
  }

  for (const controlId of REQUIRED_DASHBOARD_CONTROLS) {
    if (snapshot?.controls?.[controlId] !== true) {
      throw new Error(`Chrome 管理页缺少关键控件：${controlId}`);
    }
  }

  if (snapshot?.messageResponse?.ok !== true
    || typeof snapshot.messageResponse.authenticated !== 'boolean') {
    throw new Error('Chrome 后台 GET_STATE 消息未成功返回公开状态');
  }

  const sensitiveKey = findSensitiveKey(snapshot.messageResponse);
  if (sensitiveKey) {
    throw new Error(`Chrome GET_STATE 响应包含敏感字段：${sensitiveKey}`);
  }
}

function normalizeWindowsPath(value) {
  return win32.normalize(value.replaceAll('/', '\\')).replace(/[\\/]+$/, '').toLowerCase();
}

function findSensitiveKey(value) {
  if (!value || typeof value !== 'object') return null;
  for (const [key, child] of Object.entries(value)) {
    if (SENSITIVE_STATE_KEYS.has(key.toLowerCase())) return key;
    const nested = findSensitiveKey(child);
    if (nested) return nested;
  }
  return null;
}
