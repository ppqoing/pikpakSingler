import { redactApiMessage } from '../api/errors.js';

const PUBLIC_FIELDS = [
  'level', 'event', 'jobId', 'scanId', 'taskType', 'stage', 'operation',
  'status', 'kind', 'reason', 'apiCode', 'folderId', 'folderPath',
  'hasPageToken', 'fileCount', 'folderCount', 'attempt', 'decision',
  'nextRetryAt', 'message'
];

export function createDiagnosticLogger({
  repository,
  downloads,
  getVersion,
  now = () => Date.now()
}) {
  return { record, exportLogs };

  async function record(event = {}) {
    const entry = { timestamp: new Date(now()).getTime() };
    for (const field of PUBLIC_FIELDS) {
      const value = field === 'operation'
        ? normalizeOperation(event[field])
        : sanitizeValue(event[field]);
      if (value !== undefined) entry[field] = value;
    }
    await repository.append(entry);
    return entry;
  }

  async function exportLogs({ jobId, taskType, automatic } = {}) {
    const entries = await repository.list({ jobId });
    const exportedAt = new Date(now()).toISOString();
    const text = [
      JSON.stringify({
        format: 'pikpak-deduplicator-diagnostic-log',
        version: getVersion(),
        exportedAt,
        count: entries.length
      }),
      ...entries.map(entry => JSON.stringify(entry))
    ].join('\n') + '\n';
    const filename = buildFilename({ jobId, taskType, automatic, exportedAt });
    const downloadId = await downloads.download({
      url: `data:application/x-ndjson;charset=utf-8,${encodeURIComponent(text)}`,
      filename,
      saveAs: false,
      conflictAction: 'uniquify'
    });

    return { downloadId, filename, count: entries.length };
  }
}

function sanitizeValue(value) {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? redactApiMessage(value) : value;
}

function normalizeOperation(value) {
  if (typeof value !== 'string') return undefined;
  const match = /^\s*([a-z]+)\s+(\S+)/i.exec(redactApiMessage(value));
  if (!match) return undefined;

  try {
    const pathname = new URL(match[2], 'https://diagnostic.invalid').pathname;
    return `${match[1].toUpperCase()} ${pathname}`;
  } catch {
    return undefined;
  }
}

function buildFilename({ jobId, taskType, automatic, exportedAt }) {
  const type = safeFilenamePart(taskType || (automatic ? 'automatic' : 'all'));
  const job = safeFilenamePart(jobId || 'all');
  const timestamp = exportedAt.replaceAll(':', '-').replaceAll('.', '-');
  return `PikPak-Deduplicator/logs/pikpak-${type}-${job}-${timestamp}.ndjson`;
}

function safeFilenamePart(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]/g, '_');
}
