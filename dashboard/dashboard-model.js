import { compareFullPaths } from '../core/path-order.js';

const PAGE_SIZE = 100;
const DIRECTIONS = new Set(['asc', 'desc']);
const STRATEGIES = new Set(['first', 'non-first']);

export function createDashboardModel(sendMessage) {
  if (typeof sendMessage !== 'function') throw new TypeError('sendMessage 必须是函数');

  const listeners = new Set();
  const manualSelection = new Map();
  let strategyMode = 'non-first';
  let cursorHistory = [undefined];
  let pageIndex = 0;
  const state = {
    authenticated: false,
    scan: null,
    job: null,
    activeScanId: null,
    activeJobId: null,
    direction: 'asc',
    groups: [],
    nextCursor: null,
    pageNumber: 1,
    hasPreviousPage: false,
    selection: { selectedCount: 0, selectedBytes: 0 },
  };

  return {
    getState: () => state,
    subscribe,
    refreshState,
    openLogin: () => request({ type: 'OPEN_LOGIN' }),
    clearAuth,
    startScan,
    cancelJob,
    setSortDirection,
    applyStrategy,
    clearSelection,
    setFileSelection,
    loadFirstGroupsPage,
    loadNextGroupsPage,
    loadPreviousGroupsPage,
    getDeletePreview,
    startTrash,
    retryFailedTrash,
    exportDiagnosticLogs,
  };

  function subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener 必须是函数');
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function notify() {
    for (const listener of listeners) listener(state);
  }

  async function request(message) {
    const response = await sendMessage(message);
    if (response?.ok) return response;
    const error = new Error(response?.message || '后台请求失败');
    error.code = response?.code || 'request-failed';
    error.diagnostics = response?.diagnostics;
    throw error;
  }

  async function refreshState() {
    const response = await request({ type: 'GET_STATE' });
    state.authenticated = Boolean(response.authenticated);
    state.scan = response.scan || null;
    state.job = response.job || null;
    state.activeScanId = response.activeScanId || null;
    state.activeJobId = response.activeJobId || null;
    if (DIRECTIONS.has(response.sortDirection) && response.sortDirection !== state.direction) {
      state.direction = response.sortDirection;
      sortCurrentGroups();
    }
    notify();
    return state;
  }

  async function clearAuth() {
    const response = await request({ type: 'CLEAR_AUTH' });
    state.authenticated = false;
    notify();
    return response;
  }

  async function startScan() {
    const response = await request({ type: 'START_SCAN' });
    state.activeScanId = response.scanId;
    state.activeJobId = response.jobId;
    state.groups = [];
    state.nextCursor = null;
    state.selection = { selectedCount: 0, selectedBytes: 0 };
    cursorHistory = [undefined];
    pageIndex = 0;
    manualSelection.clear();
    strategyMode = 'non-first';
    updatePageState();
    notify();
    return response;
  }

  async function cancelJob(jobId = state.activeJobId) {
    if (!jobId) throw new TypeError('当前没有可取消的任务');
    return request({ type: 'CANCEL_JOB', jobId });
  }

  async function setSortDirection(direction) {
    assertOneOf(direction, DIRECTIONS, '未知路径排序方向');
    const response = await request({ type: 'SET_SORT_DIRECTION', direction });
    state.direction = direction;
    sortCurrentGroups();
    notify();
    return response;
  }

  async function applyStrategy(mode) {
    assertOneOf(mode, STRATEGIES, '未知批量选择策略');
    const response = await request({
      type: 'APPLY_SELECTION_STRATEGY',
      mode,
      direction: state.direction,
    });
    strategyMode = mode;
    manualSelection.clear();
    applySelectionToGroups();
    if (response.selection) state.selection = normalizeSelection(response.selection);
    notify();
    return response;
  }

  async function clearSelection() {
    const response = await request({ type: 'CLEAR_SELECTION' });
    strategyMode = null;
    manualSelection.clear();
    for (const group of state.groups) {
      for (const member of group.members) member.selected = false;
    }
    state.selection = normalizeSelection(response.selection);
    notify();
    return response;
  }

  async function setFileSelection(fileId, selected) {
    if (typeof fileId !== 'string' || !fileId) throw new TypeError('文件标识不能为空');
    const nextSelected = Boolean(selected);
    const response = await request({
      type: 'SET_FILE_SELECTION',
      fileId,
      selected: nextSelected,
    });
    manualSelection.set(fileId, nextSelected);
    for (const group of state.groups) {
      const member = group.members.find(item => item.id === fileId);
      if (!member || member.selected === nextSelected) continue;
      state.selection = {
        selectedCount: Math.max(0, state.selection.selectedCount + (nextSelected ? 1 : -1)),
        selectedBytes: Math.max(0, state.selection.selectedBytes + (nextSelected ? 1 : -1) * safeBytes(member.sizeBytes)),
      };
      member.selected = nextSelected;
      break;
    }
    notify();
    return response;
  }

  async function loadFirstGroupsPage() {
    cursorHistory = [undefined];
    pageIndex = 0;
    return loadGroupsPage(undefined);
  }

  async function loadNextGroupsPage() {
    if (!state.nextCursor) return state;
    pageIndex += 1;
    cursorHistory = cursorHistory.slice(0, pageIndex);
    cursorHistory[pageIndex] = state.nextCursor;
    return loadGroupsPage(cursorHistory[pageIndex]);
  }

  async function loadPreviousGroupsPage() {
    if (pageIndex === 0) return state;
    pageIndex -= 1;
    return loadGroupsPage(cursorHistory[pageIndex]);
  }

  async function loadGroupsPage(afterDuplicateKey) {
    const message = { type: 'LIST_GROUPS', limit: PAGE_SIZE };
    if (afterDuplicateKey) message.afterDuplicateKey = afterDuplicateKey;
    const response = await request(message);
    state.groups = normalizeGroups(response.groups);
    state.nextCursor = response.nextCursor || null;
    updatePageState();
    notify();
    return state;
  }

  async function getDeletePreview() {
    const response = await request({ type: 'GET_DELETE_PREVIEW' });
    state.selection = normalizeSelection(response);
    notify();
    return response;
  }

  async function startTrash() {
    const response = await request({ type: 'START_TRASH' });
    state.activeJobId = response.jobId;
    notify();
    return response;
  }

  async function retryFailedTrash(jobId = state.activeJobId) {
    if (!jobId) throw new TypeError('当前没有可重试的删除任务');
    const response = await request({ type: 'RETRY_FAILED_TRASH', jobId });
    state.activeJobId = response.jobId;
    notify();
    return response;
  }

  async function exportDiagnosticLogs(jobId = state.activeJobId) {
    const message = { type: 'EXPORT_DIAGNOSTIC_LOGS' };
    if (jobId) message.jobId = jobId;
    return request(message);
  }

  function normalizeGroups(groups) {
    const normalized = Array.isArray(groups)
      ? groups.map(group => ({
        ...group,
        members: Array.isArray(group.members)
          ? group.members.map(member => ({ ...member, selected: Boolean(member.selected) }))
          : [],
      }))
      : [];
    state.groups = normalized;
    sortCurrentGroups();
    return state.groups;
  }

  function sortCurrentGroups() {
    for (const group of state.groups) {
      group.members.sort((a, b) => compareFullPaths(a.fullPath, b.fullPath, state.direction));
    }
  }

  function applySelectionToGroups() {
    for (const group of state.groups) {
      group.members.forEach((member, index) => {
        const automatic = strategyMode === 'first'
          ? index === 0
          : strategyMode === 'non-first' && index > 0;
        member.selected = manualSelection.has(member.id)
          ? manualSelection.get(member.id)
          : automatic;
      });
    }
  }

  function updatePageState() {
    state.pageNumber = pageIndex + 1;
    state.hasPreviousPage = pageIndex > 0;
  }
}

function normalizeSelection(value) {
  return {
    selectedCount: Math.max(0, Number(value?.selectedCount) || 0),
    selectedBytes: Math.max(0, Number(value?.selectedBytes) || 0),
  };
}

function safeBytes(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
}

function assertOneOf(value, allowed, message) {
  if (!allowed.has(value)) throw new TypeError(message);
}
