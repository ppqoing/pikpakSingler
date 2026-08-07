import { joinCloudPath } from './path-order.js';

export function pickServerChecksum(entry) {
  const hash = String(entry.hash || '').trim();
  if (hash) return { type: 'pikpak-gcid', value: hash };

  const md5 = String(entry.md5_checksum || '').trim();
  return md5 ? { type: 'md5', value: md5 } : null;
}

export function makeDuplicateKey(checksum, sizeBytes) {
  if (!checksum || typeof checksum.type !== 'string' || typeof checksum.value !== 'string') return null;

  const type = checksum.type.trim();
  const value = checksum.value.trim();
  return type && value && Number.isSafeInteger(sizeBytes) && sizeBytes >= 0
    ? `${type}:${value}:${sizeBytes}`
    : null;
}

export function normalizeEntry(entry, parentPath) {
  const sizeBytes = toSafeInteger(entry.size);
  const checksum = pickServerChecksum(entry);
  const isCompleteFile = entry.kind === 'drive#file'
    && entry.phase === 'PHASE_TYPE_COMPLETE'
    && !entry.trashed;

  return {
    id: entry.id,
    kind: entry.kind,
    name: entry.name,
    parentId: entry.parent_id,
    sizeBytes,
    checksum,
    duplicateKey: isCompleteFile ? makeDuplicateKey(checksum, sizeBytes) : null,
    trashed: entry.trashed,
    phase: entry.phase,
    fullPath: joinCloudPath(parentPath, entry.name)
  };
}

function toSafeInteger(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const sizeBytes = Number(value);
  return Number.isSafeInteger(sizeBytes) ? sizeBytes : null;
}
