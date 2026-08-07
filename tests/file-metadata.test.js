import assert from 'node:assert/strict';
import test from 'node:test';

import {
  makeDuplicateKey,
  normalizeEntry,
  pickServerChecksum
} from '../core/file-metadata.js';

test('优先使用 hash，只有 hash 为空时才使用 md5_checksum', () => {
  assert.deepEqual(pickServerChecksum({ hash: 'GCID', md5_checksum: 'MD5' }), {
    type: 'pikpak-gcid', value: 'GCID'
  });
  assert.deepEqual(pickServerChecksum({ hash: '', md5_checksum: 'MD5' }), {
    type: 'md5', value: 'MD5'
  });
  assert.equal(pickServerChecksum({ hash: '', md5_checksum: '' }), null);
});

test('不同算法不能形成相同重复键', () => {
  assert.notEqual(
    makeDuplicateKey({ type: 'pikpak-gcid', value: 'same' }, 12),
    makeDuplicateKey({ type: 'md5', value: 'same' }, 12)
  );
});

test('无效校验值或非安全文件大小不能形成重复键', () => {
  assert.equal(makeDuplicateKey(null, 12), null);
  assert.equal(makeDuplicateKey({}, 12), null);
  assert.equal(makeDuplicateKey({ type: '', value: 'same' }, 12), null);
  assert.equal(makeDuplicateKey({ type: 'md5', value: '' }, 12), null);
  assert.equal(makeDuplicateKey({ type: '   ', value: 'same' }, 12), null);
  assert.equal(makeDuplicateKey({ type: 'md5', value: '   ' }, 12), null);
  assert.equal(makeDuplicateKey({ type: 'md5', value: 'same' }, -1), null);
  assert.equal(makeDuplicateKey({ type: 'md5', value: 'same' }, 1.5), null);
});

test('标准化条目只保留领域字段并构造已完成文件的重复键', () => {
  const normalized = normalizeEntry({
    id: 'file-1',
    kind: 'drive#file',
    name: 'file2.mkv',
    parent_id: 'folder-1',
    size: '12',
    hash: 'GCID',
    md5_checksum: 'MD5',
    trashed: false,
    phase: 'PHASE_TYPE_COMPLETE',
    web_content_link: 'https://example.invalid/file',
    links: { application_octet_stream: { url: 'https://example.invalid/download' } },
    medias: [{ link: { url: 'https://example.invalid/media' } }]
  }, '/Videos');

  assert.deepEqual(normalized, {
    id: 'file-1',
    kind: 'drive#file',
    name: 'file2.mkv',
    parentId: 'folder-1',
    sizeBytes: 12,
    checksum: { type: 'pikpak-gcid', value: 'GCID' },
    duplicateKey: 'pikpak-gcid:GCID:12',
    trashed: false,
    phase: 'PHASE_TYPE_COMPLETE',
    fullPath: '/Videos/file2.mkv'
  });
});

test('目录、未完成条目与无效大小的重复键为 null', () => {
  const directory = normalizeEntry({ kind: 'drive#folder', name: 'Videos', size: '0', hash: 'GCID' }, '/');
  const incomplete = normalizeEntry({ kind: 'drive#file', name: 'pending.mkv', size: '12', hash: 'GCID', phase: 'PHASE_TYPE_RUNNING' }, '/');
  const invalidSize = normalizeEntry({ kind: 'drive#file', name: 'bad.mkv', size: '1.5', hash: 'GCID', phase: 'PHASE_TYPE_COMPLETE' }, '/');

  assert.equal(directory.duplicateKey, null);
  assert.equal(incomplete.duplicateKey, null);
  assert.equal(invalidSize.sizeBytes, null);
  assert.equal(invalidSize.duplicateKey, null);
});

test('回收站中的已完成文件不能形成重复键', () => {
  const trashed = normalizeEntry({
    kind: 'drive#file',
    name: 'trashed.mkv',
    size: '12',
    hash: 'GCID',
    trashed: true,
    phase: 'PHASE_TYPE_COMPLETE'
  }, '/');

  assert.equal(trashed.duplicateKey, null);
});
