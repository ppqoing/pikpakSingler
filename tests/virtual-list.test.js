import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeVisibleRange,
  computeVariableVisibleRange,
} from '../dashboard/virtual-list.js';

test('十万行只返回视口附近的渲染窗口', () => {
  const range = computeVisibleRange({
    scrollTop: 220_000,
    viewportHeight: 600,
    rowCount: 100_000,
    rowHeight: 44,
    overscan: 6,
  });

  assert.ok(range.end - range.start < 40);
  assert.ok(range.start > 4_900);
  assert.equal(range.topSpacerHeight, range.start * 44);
  assert.equal(range.bottomSpacerHeight, (100_000 - range.end) * 44);
});

test('空列表和越界滚动返回安全的空或末尾窗口', () => {
  assert.deepEqual(computeVisibleRange({
    scrollTop: 0,
    viewportHeight: 400,
    rowCount: 0,
    rowHeight: 44,
    overscan: 4,
  }), {
    start: 0,
    end: 0,
    topSpacerHeight: 0,
    bottomSpacerHeight: 0,
  });

  const range = computeVisibleRange({
    scrollTop: 99_999,
    viewportHeight: 400,
    rowCount: 10,
    rowHeight: 44,
    overscan: 2,
  });
  assert.equal(range.end, 10);
  assert.ok(range.start < range.end);
});

test('混合 56px 组标题和 44px 成员行保持精确上下垫片', () => {
  const heights = [56, 44, 44, 56, 44, 44, 44];
  const range = computeVariableVisibleRange({
    scrollTop: 140,
    viewportHeight: 60,
    rowHeights: heights,
    overscan: 1,
  });

  assert.deepEqual(range, {
    start: 1,
    end: 5,
    topSpacerHeight: 56,
    bottomSpacerHeight: 88,
    totalHeight: 332,
  });
});
