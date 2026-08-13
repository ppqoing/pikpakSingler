import test from 'node:test';
import assert from 'node:assert/strict';

import { createDashboardModel } from '../dashboard/dashboard-model.js';

test('导出诊断日志发送当前任务标识', async () => {
  const sent = [];
  const model = createDashboardModel(async message => {
    sent.push(message);
    if (message.type === 'GET_STATE') {
      return { ok: true, activeJobId: 'scan-current' };
    }
    return {
      ok: true,
      downloadId: 7,
      filename: 'PikPak-Deduplicator/logs/test.ndjson',
      count: 3,
    };
  });

  await model.refreshState();
  const result = await model.exportDiagnosticLogs();

  assert.deepEqual(sent.at(-1), { type: 'EXPORT_DIAGNOSTIC_LOGS', jobId: 'scan-current' });
  assert.equal(result.downloadId, 7);
});

test('两种批量动作发送重置式策略，手动动作只更新一项', async () => {
  const sent = [];
  const model = createDashboardModel(async message => {
    sent.push(message);
    return { ok: true };
  });

  await model.applyStrategy('non-first');
  await model.setFileSelection('f1', true);

  assert.deepEqual(sent, [
    { type: 'APPLY_SELECTION_STRATEGY', mode: 'non-first', direction: 'asc' },
    { type: 'SET_FILE_SELECTION', fileId: 'f1', selected: true },
  ]);
});

test('取消全部选择清空当前页且后续加载仍保持未选', async () => {
  const sent = [];
  let page = 0;
  const model = createDashboardModel(async message => {
    sent.push(message);
    if (message.type === 'LIST_GROUPS') {
      page += 1;
      return {
        ok: true,
        groups: [{
          duplicateKey: `g-${page}`,
          members: [
            { id: `f-${page}-1`, fullPath: `/p/${page}/1`, sizeBytes: 10 },
            { id: `f-${page}-2`, fullPath: `/p/${page}/2`, sizeBytes: 20 }
          ]
        }],
        nextCursor: null
      };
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

test('新打开结果页使用仓储返回的选择状态而不猜测默认策略', async () => {
  const model = createDashboardModel(async message => {
    assert.equal(message.type, 'LIST_GROUPS');
    return {
      ok: true,
      groups: [{
        duplicateKey: 'g-cleared',
        members: [
          { id: 'f1', fullPath: '/p/1', sizeBytes: 10, selected: false },
          { id: 'f2', fullPath: '/p/2', sizeBytes: 20, selected: false }
        ]
      }],
      nextCursor: null
    };
  });

  await model.loadFirstGroupsPage();

  assert.ok(model.getState().groups[0].members.every(member => !member.selected));
});

test('结果页固定每次最多请求 100 组并沿用游标', async () => {
  const sent = [];
  const responses = [
    { ok: true, groups: [{ duplicateKey: 'g1', members: [] }], nextCursor: 'g1' },
    { ok: true, groups: [{ duplicateKey: 'g2', members: [] }], nextCursor: null },
  ];
  const model = createDashboardModel(async message => {
    sent.push(message);
    return responses.shift();
  });

  await model.loadFirstGroupsPage();
  await model.loadNextGroupsPage();

  assert.deepEqual(sent, [
    { type: 'LIST_GROUPS', limit: 100 },
    { type: 'LIST_GROUPS', limit: 100, afterDuplicateKey: 'g1' },
  ]);
  assert.deepEqual(model.getState().groups.map(group => group.duplicateKey), ['g2']);
  assert.equal(model.getState().nextCursor, null);
});

test('切换路径方向立即自然重排当前页每组成员', async () => {
  const sent = [];
  const model = createDashboardModel(async message => {
    sent.push(message);
    if (message.type === 'LIST_GROUPS') {
      return {
        ok: true,
        groups: [{
          duplicateKey: 'g',
          members: [
            { id: '10', fullPath: '/B/file10.mkv' },
            { id: '2', fullPath: '/b/file2.mkv' },
            { id: '1', fullPath: '/a/file.mkv' },
          ],
        }],
        nextCursor: null,
      };
    }
    return { ok: true, direction: message.direction };
  });

  await model.loadFirstGroupsPage();
  assert.deepEqual(model.getState().groups[0].members.map(member => member.id), ['1', '2', '10']);

  await model.setSortDirection('desc');

  assert.deepEqual(sent.at(-1), { type: 'SET_SORT_DIRECTION', direction: 'desc' });
  assert.deepEqual(model.getState().groups[0].members.map(member => member.id), ['10', '2', '1']);
  assert.equal(model.getState().direction, 'desc');
});

test('后台错误响应会以中文可展示错误拒绝动作', async () => {
  const model = createDashboardModel(async () => ({
    ok: false,
    code: 'paused-auth',
    message: '请重新登录',
  }));

  await assert.rejects(
    model.startScan(),
    error => error.code === 'paused-auth' && error.message === '请重新登录',
  );
});
