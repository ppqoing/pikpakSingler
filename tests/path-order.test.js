import assert from 'node:assert/strict';
import test from 'node:test';

import { compareFullPaths, joinCloudPath } from '../core/path-order.js';

test('拼接云端路径时保留根路径且避免重复斜杠', () => {
  assert.equal(joinCloudPath('/', 'movie.mkv'), '/movie.mkv');
  assert.equal(joinCloudPath('/Videos/', 'movie.mkv'), '/Videos/movie.mkv');
});

test('自然排序不区分大小写并让 file2 排在 file10 前', () => {
  const paths = ['/B/file10.mkv', '/b/file2.mkv', '/a/file.mkv'];
  assert.deepEqual(paths.toSorted((a, b) => compareFullPaths(a, b, 'asc')), [
    '/a/file.mkv', '/b/file2.mkv', '/B/file10.mkv'
  ]);
  assert.deepEqual(paths.toSorted((a, b) => compareFullPaths(a, b, 'desc')), [
    '/B/file10.mkv', '/b/file2.mkv', '/a/file.mkv'
  ]);
});
