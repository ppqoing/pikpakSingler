# 取消全部选择 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 PikPak 去重管理页增加一次清空当前扫描全部已选文件的功能。

**Architecture:** 界面通过新消息 `CLEAR_SELECTION` 调用后台；仓储层在一个 IndexedDB 事务中按 `byScan` 索引删除选择并递增 generation。Dashboard model 只在后台成功后将当前页勾选与汇总归零，并保留“已冻结删除任务不受影响”的现有边界。

**Tech Stack:** Microsoft Edge Manifest V3、原生 JavaScript ES modules、IndexedDB、Node.js `node:test`。

## Global Constraints

- 按钮文案固定为“取消全部选择”，点击后不弹确认框。
- 扫描或回收站任务运行期间禁用该按钮。
- 清空选择不取消、暂停或改写已冻结的任务候选快照。
- 不遍历全部文件或重复组；仅通过 `selection.byScan` 索引删除已选记录。
- 存储失败时事务整体回滚，界面不得伪造清空成功。
- 不增加反选、当前页清空、撤销或任务取消的新语义。

---

## File Structure

- `storage/dedup-repository.js`：提供原子 `clearSelection(scanId)` 仓储操作。
- `background/message-router.js`：白名单化并路由 `CLEAR_SELECTION`。
- `dashboard/dashboard-model.js`：请求后台，成功后清除当前页选中态。
- `dashboard/index.html`：增加“取消全部选择”按钮。
- `dashboard/app.js`：绑定按钮，提示结果，按运行态与选择数量禁用。
- `tests/dedup-repository.test.js`：覆盖原子清空、汇总和 generation。
- `tests/message-router.test.js`：覆盖新消息路由及返回形状。
- `tests/dashboard-model.test.js`：覆盖成功清空、后续分页保持未选与失败不更改本地状态。

---

### Task 1: 仓储与后台路由

**Files:**
- Modify: `storage/dedup-repository.js:7-27,211-250,463-505`
- Modify: `background/message-router.js:4-20,104-116,179-199`
- Test: `tests/dedup-repository.test.js:400-430`
- Test: `tests/message-router.test.js:1-45,200-235`

**Interfaces:**
- Produces: `repo.clearSelection(scanId: string): Promise<{selectedCount: 0, selectedBytes: 0}>`
- Produces: message `{ type: 'CLEAR_SELECTION', scanId?: string }`
- Produces: response `{ ok: true, selection: { selectedCount: 0, selectedBytes: 0 } }`

- [ ] **Step 1: Write the failing repository test**

Add a test that creates selected members, calls the wished-for method, and checks the observable repository state:

```js
test('取消全部选择原子清空汇总并保持 ready', async () => {
  await useRepository(async ({ repository }) => {
    await repository.resetForNewScan(makeScan());
    await repository.commitScanPage({
      scanId: 'scan-1', folderId: 'root', nextPageToken: null,
      entries: [
        makeFile('a1', { duplicateKey: 'g-a', fullPath: '/a/1', sizeBytes: 10 }),
        makeFile('a2', { duplicateKey: 'g-a', fullPath: '/a/2', sizeBytes: 20 }),
        makeFile('b1', { duplicateKey: 'g-b', fullPath: '/b/1', sizeBytes: 30 }),
        makeFile('b2', { duplicateKey: 'g-b', fullPath: '/b/2', sizeBytes: 40 }),
      ],
    });
    await repository.finalizeScan('scan-1');
    await repository.replaceSelection('scan-1', 'non-first', 'asc');
    const before = await repository.getScan('scan-1');

    assert.deepEqual(await repository.clearSelection('scan-1'), {
      selectedCount: 0,
      selectedBytes: 0,
    });
    assert.deepEqual(await repository.getSelectionSummary('scan-1'), {
      selectedCount: 0,
      selectedBytes: 0,
    });
    const after = await repository.getScan('scan-1');
    assert.equal(after.selectionState, 'ready');
    assert.equal(after.selectionGeneration, before.selectionGeneration + 1);
  });
});
```

- [ ] **Step 2: Write the failing router test**

Extend the harness with a strict fake and exercise the public message boundary:

```js
async clearSelection(scanId) {
  calls.push(['clear-selection', scanId]);
  return { selectedCount: 0, selectedBytes: 0 };
}

assert.deepEqual(
  await router.route({ type: 'CLEAR_SELECTION' }, {}),
  { ok: true, selection: { selectedCount: 0, selectedBytes: 0 } },
);
assert.ok(calls.some(call => call[0] === 'clear-selection' && call[1] === 'scan-current'));
```

- [ ] **Step 3: Run RED tests**

Run:

```powershell
node --test tests\dedup-repository.test.js tests\message-router.test.js
```

Expected: FAIL because `repository.clearSelection` does not exist and `CLEAR_SELECTION` is not allowed.

- [ ] **Step 4: Implement the minimal atomic repository method**

Export `clearSelection` from `createDedupRepository` and implement one transaction:

```js
async function clearSelection(scanId) {
  return runTransaction(db, ['scanRuns', 'selection'], 'readwrite', async transaction => {
    const scans = transaction.objectStore('scanRuns');
    const scan = await requestResult(scans.get(scanId));
    if (!scan) throw new Error('扫描不存在');
    const selectionGeneration = (scan.selectionGeneration || 0) + 1;
    await eachCursor(
      transaction.objectStore('selection').index('byScan').openCursor(IDBKeyRange.only(scanId)),
      cursor => cursor.delete(),
    );
    await requestResult(scans.put({
      ...scan,
      selectionState: 'ready',
      selectionGeneration,
    }));
    return { selectedCount: 0, selectedBytes: 0 };
  });
}
```

- [ ] **Step 5: Implement the router case**

Add `CLEAR_SELECTION` to `ALLOWED_MESSAGES`, route it, and resolve the active scan exactly like the existing selection handlers:

```js
case 'CLEAR_SELECTION':
  return clearSelection(message);

async function clearSelection(message) {
  const state = await settings.get();
  const scanId = requiredString(message.scanId || state.activeScanId, 'scanId');
  const selection = await repo.clearSelection(scanId);
  return { ok: true, selection };
}
```

- [ ] **Step 6: Run GREEN tests**

Run:

```powershell
node --test tests\dedup-repository.test.js tests\message-router.test.js
```

Expected: all tests PASS with zero failures.

- [ ] **Step 7: Commit Task 1**

```powershell
git add storage/dedup-repository.js background/message-router.js tests/dedup-repository.test.js tests/message-router.test.js
git commit -m "feat: clear all selected files"
```

---

### Task 2: Dashboard model 与按钮

**Files:**
- Modify: `dashboard/dashboard-model.js:1-150,207-245`
- Modify: `dashboard/index.html:82-100`
- Modify: `dashboard/app.js:23-35,84-105,118-135,357-374`
- Test: `tests/dashboard-model.test.js:1-22`

**Interfaces:**
- Consumes: `{ type: 'CLEAR_SELECTION' }` and its Task 1 response.
- Produces: `model.clearSelection(): Promise<Response>`.

- [ ] **Step 1: Write the failing model success test**

Use real model state transitions and literal server responses:

```js
test('取消全部选择清空当前页且后续加载仍保持未选', async () => {
  const sent = [];
  let page = 0;
  const model = createDashboardModel(async message => {
    sent.push(message);
    if (message.type === 'LIST_GROUPS') {
      page += 1;
      return { ok: true, groups: [{ duplicateKey: `g-${page}`, members: [
        { id: `f-${page}-1`, fullPath: `/p/${page}/1`, sizeBytes: 10 },
        { id: `f-${page}-2`, fullPath: `/p/${page}/2`, sizeBytes: 20 },
      ] }], nextCursor: null };
    }
    if (message.type === 'GET_DELETE_PREVIEW') {
      return { ok: true, selectedCount: 1, selectedBytes: 20 };
    }
    if (message.type === 'CLEAR_SELECTION') {
      return { ok: true, selection: { selectedCount: 0, selectedBytes: 0 } };
    }
    throw new Error(`unexpected ${message.type}`);
  });

  await model.loadFirstGroupsPage();
  await model.getDeletePreview();
  await model.clearSelection();
  assert.deepEqual(model.getState().selection, { selectedCount: 0, selectedBytes: 0 });
  assert.ok(model.getState().groups.every(group => group.members.every(member => !member.selected)));
  await model.loadFirstGroupsPage();
  assert.ok(model.getState().groups.every(group => group.members.every(member => !member.selected)));
  assert.ok(sent.some(message => message.type === 'CLEAR_SELECTION'));
});
```

- [ ] **Step 2: Write the failing model rollback test**

```js
test('取消全选请求失败时保留本地选择', async () => {
  const model = createDashboardModel(async message => {
    if (message.type === 'CLEAR_SELECTION') return { ok: false, message: '存储失败' };
    throw new Error(`unexpected ${message.type}`);
  });
  model.getState().groups = [{ members: [{ id: 'f1', selected: true, sizeBytes: 10 }] }];
  model.getState().selection = { selectedCount: 1, selectedBytes: 10 };

  await assert.rejects(model.clearSelection(), /存储失败/);
  assert.equal(model.getState().groups[0].members[0].selected, true);
  assert.deepEqual(model.getState().selection, { selectedCount: 1, selectedBytes: 10 });
});
```

- [ ] **Step 3: Run RED model tests**

Run:

```powershell
node --test tests\dashboard-model.test.js
```

Expected: FAIL because `model.clearSelection` does not exist.

- [ ] **Step 4: Implement the minimal model method**

Expose `clearSelection`, keep `strategyMode = null` as the cleared state, and make automatic selection explicit:

```js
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

const automatic = strategyMode === 'first'
  ? index === 0
  : strategyMode === 'non-first' && index > 0;
```

- [ ] **Step 5: Add and wire the button**

Add to the existing toolbar:

```html
<button id="clear-selection" type="button" class="button ghost">取消全部选择</button>
```

Register the element and action in `dashboard/app.js`:

```js
elements['clear-selection'].addEventListener('click', () => runAction(async () => {
  await model.clearSelection();
  rebuildRows();
}, '已取消全部选择'));

elements['clear-selection'].disabled = operationBusy || active || state.selection.selectedCount === 0;
```

- [ ] **Step 6: Run GREEN model tests and syntax checks**

Run:

```powershell
node --test tests\dashboard-model.test.js
node --check dashboard\dashboard-model.js
node --check dashboard\app.js
```

Expected: all commands exit 0.

- [ ] **Step 7: Commit Task 2**

```powershell
git add dashboard/dashboard-model.js dashboard/index.html dashboard/app.js tests/dashboard-model.test.js
git commit -m "feat: add clear selection control"
```

---

### Task 3: 整体验证、打包与 Edge 部署

**Files:**
- Verify: all runtime and test files
- Build: `dist/pikpak-deduplicator-0.1.0.zip`
- Deploy: `H:\pikpak-deduplicator-0.1.0`

**Interfaces:**
- Consumes: Tasks 1-2 complete behavior.
- Produces: tested ZIP and an Edge-loaded directory identical to `dist/stage`.

- [ ] **Step 1: Run the complete verification suite**

Run:

```powershell
npm run check
git diff --check
```

Expected: runtime checks pass, all Node tests pass, and `git diff --check` exits 0.

- [ ] **Step 2: Build the package**

Run:

```powershell
npm run package
Get-FileHash -Algorithm SHA256 -LiteralPath dist\pikpak-deduplicator-0.1.0.zip
```

Expected: package script exits 0 and emits a SHA-256 hash.

- [ ] **Step 3: Sync the exact staged runtime to the loaded Edge directory**

First verify both absolute roots, then copy the 23 runtime files from `dist/stage` to `H:\pikpak-deduplicator-0.1.0` without touching files outside that directory. Compare relative path plus SHA-256 after copying; expected differences: `0`.

- [ ] **Step 4: Reload Edge and perform focused UI acceptance**

In the already-authorized Edge session:

1. Reload the extension and open the dashboard.
2. Verify the button text is“取消全部选择”.
3. While a task is active, verify the button is disabled; do not interrupt the task.
4. When no task is active and selected count is nonzero, click the button.
5. Verify all visible checkboxes are clear, summary is `0` and the trash confirmation button is disabled.

- [ ] **Step 5: Record final evidence**

Report exact automated test totals, package SHA-256, H-drive hash comparison, Edge UI result, and whether implementation commits were created. Do not claim the running-task disabled state or real UI clearing passed unless each state was actually observed.
