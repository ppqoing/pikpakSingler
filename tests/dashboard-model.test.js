import test from 'node:test';
import assert from 'node:assert/strict';

import { createDashboardModel } from '../dashboard/dashboard-model.js';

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
