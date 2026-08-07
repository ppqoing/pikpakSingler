import { pickServerChecksum } from '../core/file-metadata.js';

const MAX_BATCH_SIZE = 50;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504, 509]);

export function createTrashJobFromSelection({ repo, scanId, jobId, nowMs }) {
  return repo.createTrashJob({
    id: jobId,
    scanId,
    type: 'trash',
    status: 'pending',
    createdAt: new Date(Number(nowMs)).toISOString()
  });
}

export async function processNextTrashBatch({
  repo,
  client,
  jobId,
  batchSize = MAX_BATCH_SIZE
}) {
  const job = await repo.getJob(jobId);
  if (!job) throw new Error('删除任务不存在');
  if (job.status === 'cancelled') return { state: 'cancelled' };
  if (job.status === 'completed') return { state: 'complete' };

  const limit = Math.min(MAX_BATCH_SIZE, Math.max(1, Math.trunc(Number(batchSize) || MAX_BATCH_SIZE)));
  const candidates = await repo.takeTrashCandidates(jobId, limit);
  if (candidates.length === 0) {
    await repo.updateJob(jobId, { status: 'completed' });
    return { state: 'complete' };
  }

  await repo.updateJob(jobId, { status: 'running' });
  const reviewed = [];
  const approved = [];

  for (const target of candidates) {
    const fileId = targetFileId(target);
    try {
      const current = await client.getFile(fileId);
      if (!current) {
        reviewed.push({ fileId, status: 'missing' });
        continue;
      }
      const status = matchesFrozenTarget(current, target);
      if (status === 'ok') approved.push({ fileId, target });
      else reviewed.push({ fileId, status });
    } catch (error) {
      if (isMissing(error)) {
        reviewed.push({ fileId, status: 'missing' });
      } else if (mustDeferToRunner(error)) {
        if (reviewed.length) await repo.recordTrashResults(jobId, reviewed);
        throw error;
      } else {
        reviewed.push({ fileId, status: 'failed', reason: failureReason(error) });
      }
    }
  }

  if (reviewed.length) await repo.recordTrashResults(jobId, reviewed);

  if (approved.length) {
    try {
      await client.trashFiles(approved.map(item => item.fileId));
      await repo.recordTrashResults(jobId, approved.map(({ fileId }) => ({
        fileId,
        status: 'trashed'
      })));
    } catch (error) {
      if (mustDeferToRunner(error)) throw error;
      await repo.recordTrashResults(jobId, approved.map(({ fileId }) => ({
        fileId,
        status: 'failed',
        reason: failureReason(error)
      })));
    }
  }

  const updated = await repo.getJob(jobId);
  if ((updated.processedCount || 0) >= (updated.candidateCount || 0)) {
    await repo.updateJob(jobId, { status: 'completed' });
    return { state: 'complete' };
  }
  return { state: 'continue' };
}

function matchesFrozenTarget(current, target) {
  const checksum = pickServerChecksum(current);
  if (current.trashed) return 'already-trashed';
  if (current.kind !== 'drive#file') return 'kind-changed';
  if (Number(current.size) !== target.sizeBytes) return 'size-changed';
  if (
    !checksum
    || checksum.type !== targetChecksumType(target)
    || checksum.value !== targetChecksumValue(target)
  ) {
    return 'checksum-changed';
  }
  return 'ok';
}

function targetFileId(target) {
  return target.fileId ?? target.id;
}

function targetChecksumType(target) {
  return target.checksumType ?? target.checksum?.type;
}

function targetChecksumValue(target) {
  return target.checksumValue ?? target.checksum?.value;
}

function isMissing(error) {
  return Number(error?.status) === 404;
}

function mustDeferToRunner(error) {
  return ['network', 'auth', 'captcha'].includes(error?.kind)
    || RETRYABLE_STATUS.has(Number(error?.status));
}

function failureReason(error) {
  return String(error?.reason || 'terminal-error');
}
