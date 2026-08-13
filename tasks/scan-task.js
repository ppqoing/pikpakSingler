import { normalizeEntry } from '../core/file-metadata.js';

const ROOT_FOLDER_ID = 'root';
const claimedFolders = new Map();

export async function startNewScan({ repo, scanId, nowMs }) {
  clearClaimedFolder(scanId);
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
  if (scan?.cancelRequested) {
    clearClaimedFolder(scanId);
    return { state: 'cancelled' };
  }

  const folder = getClaimedFolder(scanId) || await claimNextFolder(repo, scanId);
  if (!folder) {
    await repo.replaceSelection(scanId, 'non-first', 'asc');
    await repo.finalizeScan(scanId);
    clearClaimedFolder(scanId);
    return { state: 'complete' };
  }

  let page;
  try {
    page = await client.listFolderPage({
      parentId: folder.folderId === scan.rootFolderId ? '' : folder.folderId,
      pageToken: folder.pageToken
    });
  } catch (error) {
    error.diagnosticContext = {
      scanId,
      folderId: folder.folderId,
      folderPath: folder.fullPath,
      hasPageToken: Boolean(folder.pageToken)
    };
    throw error;
  }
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
  clearClaimedFolder(scanId);
  return { state: 'continue' };
}

function isScannableFile(entry) {
  return entry.kind === 'drive#file'
    && entry.phase === 'PHASE_TYPE_COMPLETE'
    && !entry.trashed;
}

async function claimNextFolder(repo, scanId) {
  const folder = await repo.takeNextFolder(scanId);
  if (folder) claimedFolders.set(scanId, folder);
  return folder;
}

function getClaimedFolder(scanId) {
  return claimedFolders.get(scanId);
}

function clearClaimedFolder(scanId) {
  claimedFolders.delete(scanId);
}
