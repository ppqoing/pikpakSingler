import { redactApiMessage } from '../api/errors.js';

const PUBLIC_FIELDS = [
  'level', 'event', 'jobId', 'scanId', 'taskType', 'stage', 'operation',
  'status', 'kind', 'reason', 'apiCode', 'folderId', 'folderPath',
  'hasPageToken', 'fileCount', 'folderCount', 'attempt', 'decision',
  'nextRetryAt', 'message'
];
const STRING_FIELDS = new Set([
  'level', 'event', 'jobId', 'scanId', 'taskType', 'stage',
  'kind', 'reason', 'folderId', 'folderPath', 'decision', 'message'
]);
const NUMBER_FIELDS = new Set([
  'apiCode', 'fileCount', 'folderCount', 'attempt', 'nextRetryAt'
]);
const SENSITIVE_ASSIGNMENT = /(["']?\b(?:authorization|cookie|password|passphrase|request[\s_-]?headers?|response[\s_-]?body|device[\s_-]?signature|(?:access|refresh|captcha)[\s_-]?token)\b["']?(?:\s*[:=]\s*|\s+)).*/gi;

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
        : sanitizeField(field, event[field]);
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

function sanitizeField(field, value) {
  if (STRING_FIELDS.has(field)) {
    return typeof value === 'string' ? redactDiagnosticString(value) : undefined;
  }
  if (NUMBER_FIELDS.has(field)) return Number.isFinite(value) ? value : undefined;
  if (field === 'hasPageToken') return typeof value === 'boolean' ? value : undefined;
  if (field === 'status') {
    if (typeof value === 'string') return redactDiagnosticString(value);
    return Number.isFinite(value) ? value : undefined;
  }
  return undefined;
}

function redactDiagnosticString(value) {
  return redactApiMessage(value).replace(SENSITIVE_ASSIGNMENT, (match, prefix) => {
    if (/authorization/i.test(prefix) && /bearer\s+\[redacted\]$/i.test(match)) {
      return `${prefix}Bearer [redacted]`;
    }
    return `${prefix}[redacted]`;
  });
}

function normalizeOperation(value) {
  if (typeof value !== 'string') return undefined;
  const match = /^\s*([a-z]+)\s+(\S+)/i.exec(redactDiagnosticString(value));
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
