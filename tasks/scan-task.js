import { normalizeEntry } from '../core/file-metadata.js';

const ROOT_FOLDER_ID = 'root';
const claimedFolders = new WeakMap();

export async function startNewScan({ repo, scanId, nowMs }) {
  clearClaimedFolder(repo, scanId);
  return repo.resetForNewScan({
    id: scanId,
    rootFolderId: ROOT_FOLDER_ID,
    rootPath: '/',
    startedAt: new Date(nowMs).toISOString(),
    cancelRequested: false,
    missingChecksumCount: 0
  });
}

export async function processNextScanPage({ repo, client, scanId }) {
  const scan = await repo.getScan(scanId);
  if (scan?.cancelRequested) return { state: 'cancelled' };

  const folder = getClaimedFolder(repo, scanId) || await claimNextFolder(repo, scanId);
  if (!folder) {
    await repo.finalizeScan(scanId);
    await repo.replaceSelection(scanId, 'non-first', 'asc');
    return { state: 'complete' };
  }

  const page = await client.listFolderPage({
    parentId: folder.folderId === scan.rootFolderId ? '' : folder.folderId,
    pageToken: folder.pageToken
  });
  const entries = page.files
    .map(entry => normalizeEntry(entry, folder.fullPath))
    .filter(entry => entry.kind === 'drive#folder' || isScannableFile(entry));
  const missingChecksumCount = entries.filter(entry => (
    isScannableFile(entry) && !entry.checksum
  )).length;

  await repo.commitScanPage({
    scanId,
    folderId: folder.folderId,
    entries,
    nextPageToken: page.nextPageToken,
    missingChecksumCount
  });
  clearClaimedFolder(repo, scanId);
  return { state: 'continue' };
}

function isScannableFile(entry) {
  return entry.kind === 'drive#file'
    && entry.phase === 'PHASE_TYPE_COMPLETE'
    && !entry.trashed;
}

async function claimNextFolder(repo, scanId) {
  const folder = await repo.takeNextFolder(scanId);
  if (folder) claimedFolderMap(repo).set(scanId, folder);
  return folder;
}

function getClaimedFolder(repo, scanId) {
  return claimedFolders.get(repo)?.get(scanId);
}

function clearClaimedFolder(repo, scanId) {
  claimedFolders.get(repo)?.delete(scanId);
}

function claimedFolderMap(repo) {
  let folders = claimedFolders.get(repo);
  if (!folders) {
    folders = new Map();
    claimedFolders.set(repo, folders);
  }
  return folders;
}
