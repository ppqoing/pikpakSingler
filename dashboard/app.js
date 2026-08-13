import { createDashboardModel } from './dashboard-model.js';
import {
  buildVariableRowMetrics,
  computeVariableVisibleRange,
} from './virtual-list.js';

const GROUP_ROW_HEIGHT = 56;
const MEMBER_ROW_HEIGHT = 44;
const OVERSCAN_ROWS = 6;
const RUNNING_STATUSES = new Set(['pending', 'running', 'retry-wait']);
const STATUS_LABELS = {
  scanning: '扫描中',
  ready: '扫描完成',
  pending: '等待执行',
  running: '执行中',
  'retry-wait': '等待自动重试',
  'paused-auth': '等待重新登录',
  completed: '已完成',
  cancelled: '已取消',
  failed: '失败',
};

const elements = Object.fromEntries([
  'global-status', 'auth-status', 'open-login', 'refresh-auth', 'clear-auth',
  'export-logs',
  'start-scan', 'cancel-job', 'scan-status', 'scan-phase', 'scan-path',
  'scan-file-count', 'scan-folder-count', 'retry-countdown', 'metric-files',
  'metric-missing', 'metric-groups', 'metric-duplicates', 'metric-reclaimable',
  'sort-asc', 'sort-desc', 'select-first', 'select-non-first', 'clear-selection', 'selected-only',
  'results-empty', 'virtual-viewport', 'virtual-content', 'previous-page',
  'next-page', 'page-number', 'selected-count', 'selected-bytes',
  'open-trash-confirm', 'retry-failed', 'trash-status', 'trash-progress',
  'trash-progress-text', 'trash-dialog', 'confirm-count', 'confirm-groups',
  'confirm-bytes', 'confirm-paths', 'confirm-trash', 'live-region',
].map(id => [id, document.getElementById(id)]));

const model = createDashboardModel(message => chrome.runtime.sendMessage(message));
const expandedGroups = new Set();
let rows = [];
let rowHeights = [];
let rowMetrics = buildVariableRowMetrics([]);
let onlySelected = false;
let operationBusy = false;
let pollTimer = null;
let virtualFrame = null;
let notice = null;
let lastScanStatus = null;

model.subscribe(renderState);
bindEvents();
void initialize();

async function initialize() {
  await runAction(async () => {
    await model.refreshState();
    const state = model.getState();
    if (state.activeScanId && state.scan?.status === 'ready') {
      await loadFirstResultPage();
      await model.getDeletePreview();
    }
    lastScanStatus = state.scan?.status || null;
    schedulePolling();
  });
}

function bindEvents() {
  elements['open-login'].addEventListener('click', () => runAction(
    () => model.openLogin(),
    '已打开 PikPak 登录页',
  ));
  elements['refresh-auth'].addEventListener('click', () => runAction(async () => {
    await model.refreshState();
    schedulePolling();
  }, '账号状态已更新'));
  elements['clear-auth'].addEventListener('click', () => runAction(
    () => model.clearAuth(),
    '扩展登录态已清除',
  ));
  elements['export-logs'].addEventListener('click', () => runAction(
    () => model.exportDiagnosticLogs(),
    '诊断日志已保存到下载目录',
  ));
  elements['start-scan'].addEventListener('click', () => runAction(async () => {
    await model.startScan();
    expandedGroups.clear();
    rebuildRows();
    await model.refreshState();
    schedulePolling();
  }, '已开始新的全量扫描'));
  elements['cancel-job'].addEventListener('click', () => runAction(async () => {
    await model.cancelJob();
    await model.refreshState();
    schedulePolling();
  }, '已请求取消当前任务'));
  elements['sort-asc'].addEventListener('click', () => changeSortDirection('asc'));
  elements['sort-desc'].addEventListener('click', () => changeSortDirection('desc'));
  elements['select-first'].addEventListener('click', () => applyStrategy('first'));
  elements['select-non-first'].addEventListener('click', () => applyStrategy('non-first'));
  elements['clear-selection'].addEventListener('click', () => runAction(async () => {
    await model.clearSelection();
    rebuildRows();
  }, '已取消全部选择'));
  elements['selected-only'].addEventListener('change', event => {
    onlySelected = event.currentTarget.checked;
    elements['virtual-viewport'].scrollTop = 0;
    rebuildRows();
  });
  elements['previous-page'].addEventListener('click', () => changePage('previous'));
  elements['next-page'].addEventListener('click', () => changePage('next'));
  elements['open-trash-confirm'].addEventListener('click', () => runAction(openTrashConfirmation));
  elements['confirm-trash'].addEventListener('click', () => runAction(async () => {
    await model.startTrash();
    elements['trash-dialog'].close();
    await model.refreshState();
    schedulePolling();
  }, '删除任务已开始'));
  elements['retry-failed'].addEventListener('click', () => runAction(async () => {
    await model.retryFailedTrash();
    await model.refreshState();
    schedulePolling();
  }, '失败项已重新排队'));
  elements['virtual-viewport'].addEventListener('scroll', scheduleVirtualRender, { passive: true });
  elements['virtual-content'].addEventListener('click', handleVirtualClick);
  elements['virtual-content'].addEventListener('change', handleVirtualChange);
}

async function changeSortDirection(direction) {
  await runAction(async () => {
    await model.setSortDirection(direction);
    rebuildRows();
  }, direction === 'asc' ? '已按路径正序排列' : '已按路径倒序排列');
}

async function applyStrategy(mode) {
  await runAction(async () => {
    await model.applyStrategy(mode);
    await model.getDeletePreview();
    rebuildRows();
  }, mode === 'first' ? '已重置并选中每组首项' : '已重置并选中每组非首项');
}

async function changePage(direction) {
  await runAction(async () => {
    if (direction === 'previous') await model.loadPreviousGroupsPage();
    else await model.loadNextGroupsPage();
    expandedGroups.clear();
    expandCurrentPage();
    elements['virtual-viewport'].scrollTop = 0;
    rebuildRows();
  });
}

async function handleVirtualChange(event) {
  const checkbox = event.target.closest('input[data-file-id]');
  if (!checkbox) return;
  await runAction(async () => {
    await model.setFileSelection(checkbox.dataset.fileId, checkbox.checked);
    await model.getDeletePreview();
    rebuildRows();
  }, checkbox.checked ? '已选择文件' : '已取消选择文件');
}

async function handleVirtualClick(event) {
  const toggle = event.target.closest('button[data-toggle-group]');
  if (toggle) {
    const key = toggle.dataset.toggleGroup;
    if (expandedGroups.has(key)) expandedGroups.delete(key);
    else expandedGroups.add(key);
    rebuildRows();
    return;
  }

  const copy = event.target.closest('button[data-copy-checksum]');
  if (copy) {
    try {
      await copyText(copy.dataset.copyChecksum);
      announce('完整校验值已复制');
    } catch {
      showNotice('无法复制校验值，请稍后重试', 'danger');
    }
  }
}

async function openTrashConfirmation() {
  const preview = await model.getDeletePreview();
  const selected = selectedMembersOnCurrentPage();
  const fallbackGroups = new Set(selected.map(item => item.duplicateKey)).size;
  const paths = Array.isArray(preview.paths)
    ? preview.paths
    : Array.isArray(preview.selectedPaths)
      ? preview.selectedPaths
      : selected.map(item => item.fullPath);

  elements['confirm-count'].textContent = formatCount(preview.selectedCount);
  elements['confirm-groups'].textContent = formatCount(preview.selectedGroupCount ?? fallbackGroups);
  elements['confirm-bytes'].textContent = formatBytes(preview.selectedBytes);
  elements['confirm-paths'].replaceChildren();
  for (const path of paths.slice(0, 10)) {
    const item = document.createElement('li');
    item.textContent = path;
    elements['confirm-paths'].append(item);
  }
  if (!paths.length) {
    const item = document.createElement('li');
    item.textContent = '当前页没有可预览的已选路径。';
    elements['confirm-paths'].append(item);
  } else if (Number(preview.selectedCount) > paths.length) {
    const item = document.createElement('li');
    item.textContent = `另有 ${formatCount(Number(preview.selectedCount) - paths.length)} 项未在此预览中显示。`;
    elements['confirm-paths'].append(item);
  }
  elements['confirm-trash'].disabled = !Number(preview.selectedCount);
  elements['trash-dialog'].showModal();
}

async function loadFirstResultPage() {
  await model.loadFirstGroupsPage();
  expandedGroups.clear();
  expandCurrentPage();
  rebuildRows();
}

function expandCurrentPage() {
  for (const group of model.getState().groups) expandedGroups.add(group.duplicateKey);
}

function rebuildRows() {
  rows = [];
  for (const group of model.getState().groups) {
    const members = onlySelected
      ? group.members.filter(member => member.selected)
      : group.members;
    if (onlySelected && members.length === 0) continue;
    rows.push({ type: 'group', group, visibleMemberCount: members.length });
    if (!expandedGroups.has(group.duplicateKey)) continue;
    for (const member of members) rows.push({ type: 'member', group, member });
  }
  rowHeights = rows.map(row => row.type === 'group' ? GROUP_ROW_HEIGHT : MEMBER_ROW_HEIGHT);
  rowMetrics = buildVariableRowMetrics(rowHeights);
  elements['virtual-viewport'].setAttribute('aria-rowcount', String(rows.length));
  elements['virtual-viewport'].hidden = rows.length === 0;
  elements['results-empty'].hidden = rows.length > 0;
  if (rows.length === 0) {
    elements['results-empty'].textContent = onlySelected
      ? '当前页没有已选文件。'
      : '当前页没有重复文件组。';
  }
  renderVirtualRows();
  renderState();
}

function scheduleVirtualRender() {
  if (virtualFrame !== null) return;
  virtualFrame = requestAnimationFrame(() => {
    virtualFrame = null;
    renderVirtualRows();
  });
}

function renderVirtualRows() {
  const content = elements['virtual-content'];
  if (rows.length === 0) {
    content.replaceChildren();
    return;
  }
  const range = computeVariableVisibleRange({
    scrollTop: elements['virtual-viewport'].scrollTop,
    viewportHeight: elements['virtual-viewport'].clientHeight || 620,
    rowHeights,
    overscan: OVERSCAN_ROWS,
    metrics: rowMetrics,
  });
  const fragment = document.createDocumentFragment();
  fragment.append(makeSpacer(range.topSpacerHeight));
  for (let index = range.start; index < range.end; index += 1) {
    fragment.append(rows[index].type === 'group'
      ? makeGroupRow(rows[index])
      : makeMemberRow(rows[index]));
  }
  fragment.append(makeSpacer(range.bottomSpacerHeight));
  content.replaceChildren(fragment);
}

function makeSpacer(height) {
  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  spacer.style.height = `${height}px`;
  spacer.setAttribute('aria-hidden', 'true');
  return spacer;
}

function makeGroupRow({ group }) {
  const row = document.createElement('div');
  row.className = 'virtual-row group-row';
  row.setAttribute('role', 'listitem');
  const selectedCount = group.members.filter(member => member.selected).length;
  const checksum = parseDuplicateKey(group.duplicateKey);

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'group-toggle';
  toggle.dataset.toggleGroup = group.duplicateKey;
  toggle.setAttribute('aria-expanded', String(expandedGroups.has(group.duplicateKey)));
  toggle.setAttribute('aria-label', `${expandedGroups.has(group.duplicateKey) ? '收起' : '展开'}重复组 ${checksum.shortValue}`);
  toggle.textContent = `${expandedGroups.has(group.duplicateKey) ? '▾' : '▸'} ${checksum.typeLabel} · ${checksum.shortValue}`;

  const meta = document.createElement('span');
  meta.className = 'group-meta';
  meta.textContent = `${formatBytes(group.members[0]?.sizeBytes)} · ${group.members.length} 项 · 已选 ${selectedCount}`;

  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'copy-checksum';
  copy.dataset.copyChecksum = checksum.value;
  copy.setAttribute('aria-label', `复制重复组完整校验值 ${checksum.shortValue}`);
  copy.textContent = '复制校验值';

  row.append(toggle, meta, copy);
  return row;
}

function makeMemberRow({ member }) {
  const row = document.createElement('div');
  row.className = 'virtual-row member-row';
  row.setAttribute('role', 'listitem');

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'member-check';
  checkbox.dataset.fileId = member.id;
  checkbox.checked = Boolean(member.selected);
  checkbox.disabled = operationBusy || isTaskRunning(model.getState());
  checkbox.setAttribute('aria-label', `选择文件 ${member.fullPath}`);

  const path = document.createElement('span');
  path.className = 'member-path';
  path.title = member.fullPath;
  path.textContent = member.fullPath;

  const result = document.createElement('span');
  result.className = 'member-result';
  result.textContent = trashResultLabel(member);

  row.append(checkbox, path, result);
  return row;
}

function renderState() {
  const state = model.getState();
  const scan = state.scan || {};
  const job = state.job || {};
  const active = isTaskRunning(state);
  const trashJob = job.type === 'trash' ? job : null;

  elements['auth-status'].textContent = state.authenticated ? '已同步登录态' : '未登录或未同步';
  elements['auth-status'].dataset.tone = state.authenticated ? 'success' : 'warning';
  const scanStatus = job.type === 'scan' ? job.status : scan.status;
  elements['scan-status'].textContent = STATUS_LABELS[scanStatus] || '尚未扫描';
  elements['scan-status'].dataset.tone = statusTone(scanStatus);
  elements['scan-phase'].textContent = job.phase || job.stage || STATUS_LABELS[job.status] || '—';
  elements['scan-path'].textContent = scan.currentPath || job.currentPath || '—';
  elements['scan-file-count'].textContent = formatCount(scan.fileCount);
  elements['scan-folder-count'].textContent = formatCount(scan.folderCount);
  elements['metric-files'].textContent = formatCount(scan.fileCount);
  elements['metric-missing'].textContent = formatCount(scan.missingChecksumCount);
  elements['metric-groups'].textContent = formatCount(scan.duplicateGroupCount);
  elements['metric-duplicates'].textContent = formatCount(scan.duplicateFileCount);
  elements['metric-reclaimable'].textContent = formatBytes(scan.reclaimableBytes ?? scan.duplicateBytes);
  elements['sort-asc'].setAttribute('aria-pressed', String(state.direction === 'asc'));
  elements['sort-desc'].setAttribute('aria-pressed', String(state.direction === 'desc'));
  elements['page-number'].textContent = `第 ${formatCount(state.pageNumber)} 页`;
  elements['previous-page'].disabled = operationBusy || !state.hasPreviousPage;
  elements['next-page'].disabled = operationBusy || !state.nextCursor;
  elements['selected-count'].textContent = `已选 ${formatCount(state.selection.selectedCount)} 项`;
  elements['selected-bytes'].textContent = `共 ${formatBytes(state.selection.selectedBytes)}`;

  elements['start-scan'].disabled = operationBusy || active || !state.authenticated;
  elements['cancel-job'].disabled = operationBusy || !active || !state.activeJobId;
  elements['select-first'].disabled = operationBusy || active || state.groups.length === 0;
  elements['select-non-first'].disabled = operationBusy || active || state.groups.length === 0;
  elements['clear-selection'].disabled = operationBusy || active || state.selection.selectedCount === 0;
  elements['open-trash-confirm'].disabled = operationBusy || active || state.selection.selectedCount === 0;
  elements['retry-failed'].disabled = operationBusy || active || !trashJob || Number(trashJob.failedCount) === 0;

  const candidateCount = Math.max(0, Number(trashJob?.candidateCount) || 0);
  const processedCount = Math.min(candidateCount, Math.max(0, Number(trashJob?.processedCount) || 0));
  const failedCount = Math.max(0, Number(trashJob?.failedCount) || 0);
  const skippedCount = Math.max(0, Number(trashJob?.skippedCount) || 0);
  const successCount = Math.max(0, processedCount - failedCount - skippedCount);
  const waitingCount = Math.max(0, candidateCount - processedCount);
  elements['trash-status'].textContent = trashJob ? STATUS_LABELS[trashJob.status] || trashJob.status : '未开始';
  elements['trash-status'].dataset.tone = statusTone(trashJob?.status);
  elements['trash-progress'].max = Math.max(1, candidateCount);
  elements['trash-progress'].value = processedCount;
  elements['trash-progress-text'].textContent = `成功 ${formatCount(successCount)} · 跳过 ${formatCount(skippedCount)} · 失败 ${formatCount(failedCount)} · 等待 ${formatCount(waitingCount)}`;
  updateRetryCountdown();

  if (notice) {
    elements['global-status'].textContent = notice.text;
    elements['global-status'].dataset.tone = notice.tone;
  } else if (active) {
    elements['global-status'].textContent = '任务运行中 · 每秒自动刷新';
    elements['global-status'].dataset.tone = 'success';
  } else {
    elements['global-status'].textContent = '后台已连接 · 静止时停止轮询';
    elements['global-status'].dataset.tone = 'success';
  }
}

function updateRetryCountdown() {
  const job = model.getState().job;
  if (job?.status !== 'retry-wait' || !Number(job.nextRetryAt)) {
    elements['retry-countdown'].textContent = '无等待任务';
    return;
  }
  const remaining = Math.max(0, Number(job.nextRetryAt) - Date.now());
  const seconds = Math.ceil(remaining / 1000);
  const reason = job.lastError ? ` · ${job.lastError}` : '';
  elements['retry-countdown'].textContent = seconds > 0
    ? `${seconds} 秒后重试${reason}`
    : `即将重试${reason}`;
}

function schedulePolling() {
  if (pollTimer !== null) clearTimeout(pollTimer);
  pollTimer = null;
  if (!isTaskRunning(model.getState())) return;
  pollTimer = setTimeout(pollState, 1_000);
}

async function pollState() {
  pollTimer = null;
  try {
    const previousScanStatus = lastScanStatus;
    await model.refreshState();
    const state = model.getState();
    lastScanStatus = state.scan?.status || null;
    if (state.scan?.status === 'ready' && previousScanStatus !== 'ready') {
      await loadFirstResultPage();
      await model.getDeletePreview();
    }
    notice = null;
  } catch (error) {
    showNotice(error.message || '刷新任务状态失败', 'danger');
  } finally {
    renderState();
    schedulePolling();
  }
}

async function runAction(action, successMessage) {
  if (operationBusy) return;
  operationBusy = true;
  notice = null;
  renderState();
  renderVirtualRows();
  try {
    await action();
    if (successMessage) announce(successMessage);
  } catch (error) {
    showNotice(error?.message || '操作失败', 'danger');
  } finally {
    operationBusy = false;
    renderState();
    renderVirtualRows();
  }
}

function showNotice(text, tone = 'success') {
  notice = { text, tone };
  announce(text);
  renderState();
}

function announce(text) {
  elements['live-region'].textContent = '';
  requestAnimationFrame(() => { elements['live-region'].textContent = text; });
}

function selectedMembersOnCurrentPage() {
  const selected = [];
  for (const group of model.getState().groups) {
    for (const member of group.members) {
      if (member.selected) selected.push({ ...member, duplicateKey: group.duplicateKey });
    }
  }
  return selected;
}

function parseDuplicateKey(duplicateKey) {
  const value = String(duplicateKey || '');
  const firstColon = value.indexOf(':');
  const lastColon = value.lastIndexOf(':');
  const type = firstColon >= 0 ? value.slice(0, firstColon) : 'checksum';
  const checksum = firstColon >= 0 && lastColon > firstColon
    ? value.slice(firstColon + 1, lastColon)
    : value;
  return {
    typeLabel: type === 'pikpak-gcid' ? 'GCID' : type === 'md5' ? 'MD5' : type.toUpperCase(),
    value: checksum,
    shortValue: checksum.length > 20 ? `${checksum.slice(0, 12)}…${checksum.slice(-6)}` : checksum,
  };
}

function trashResultLabel(member) {
  const labels = {
    trashed: '已移入回收站',
    missing: '已跳过：文件不存在',
    'already-trashed': '已跳过：原本在回收站',
    'kind-changed': '已跳过：类型已变化',
    'size-changed': '已跳过：大小已变化',
    'checksum-changed': '已跳过：校验值已变化',
    failed: '失败',
    pending: '等待处理',
  };
  return labels[member.trashStatus] || (member.selected ? '已选择' : '未选择');
}

function isTaskRunning(state) {
  if (state.job?.type === 'scan') return RUNNING_STATUSES.has(state.job.status);
  return state.scan?.status === 'scanning' || RUNNING_STATUSES.has(state.job?.status);
}

function statusTone(status) {
  if (['ready', 'completed'].includes(status)) return 'success';
  if (['failed'].includes(status)) return 'danger';
  if (['retry-wait', 'paused-auth', 'cancelled'].includes(status)) return 'warning';
  return '';
}

function formatCount(value) {
  return new Intl.NumberFormat('zh-CN').format(Math.max(0, Number(value) || 0));
}

function formatBytes(value) {
  let bytes = Math.max(0, Number(value) || 0);
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || bytes >= 100 ? 0 : bytes >= 10 ? 1 : 2;
  return `${bytes.toFixed(digits)} ${units[unit]}`;
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.className = 'sr-only';
  document.body.append(textarea);
  textarea.select();
  const copied = document.execCommand('copy');
  textarea.remove();
  if (!copied) throw new Error('复制失败');
}
