import test from 'node:test';
import assert from 'node:assert/strict';
import { selectByStrategy, setManualSelection } from '../core/selection-policy.js';

test('批量策略重置选择且不会自动全选整组', () => {
  const groups = [{ duplicateKey: 'g', members: [
    { id: '10', fullPath: '/file10' },
    { id: '2', fullPath: '/file2' },
  ] }];

  assert.deepEqual([...selectByStrategy(groups, { mode: 'non-first', direction: 'asc' })], ['10']);
  assert.deepEqual([...selectByStrategy(groups, { mode: 'first', direction: 'asc' })], ['2']);
});

test('批量策略按三成员路径顺序支持正序与倒序', () => {
  const groups = [{ duplicateKey: 'g', members: [
    { id: 'b', fullPath: '/same/b' },
    { id: 'a', fullPath: '/same/a' },
    { id: 'c', fullPath: '/same/c' },
  ] }];

  assert.deepEqual([...selectByStrategy(groups, { mode: 'non-first', direction: 'asc' })], ['b', 'c']);
  assert.deepEqual([...selectByStrategy(groups, { mode: 'first', direction: 'desc' })], ['c']);
  assert.deepEqual([...selectByStrategy(groups, { mode: 'non-first', direction: 'desc' })], ['b', 'a']);
});

test('批量策略接受空输入并拒绝未知策略或路径排序方向', () => {
  assert.deepEqual([...selectByStrategy([], { mode: 'first', direction: 'asc' })], []);
  assert.throws(
    () => selectByStrategy([], { mode: 'all', direction: 'asc' }),
    new TypeError('未知批量选择策略'),
  );
  assert.throws(
    () => selectByStrategy([], { mode: 'first', direction: 'natural' }),
    new TypeError('未知路径排序方向'),
  );
});

test('批量策略不会自动全选单成员组', () => {
  const groups = [{ duplicateKey: 'single', members: [
    { id: 'only', fullPath: '/only' },
  ] }];

  assert.deepEqual([...selectByStrategy(groups, { mode: 'first', direction: 'asc' })], []);
  assert.deepEqual([...selectByStrategy(groups, { mode: 'non-first', direction: 'asc' })], []);
});

test('手动选择允许整组全部成员被选中', () => {
  let ids = new Set(['2']);
  ids = setManualSelection(ids, '10', true);
  assert.deepEqual(new Set(ids), new Set(['2', '10']));
});

test('手动取消只移除指定成员', () => {
  const ids = setManualSelection(new Set(['2', '10']), '10', false);
  assert.deepEqual(ids, new Set(['2']));
});
