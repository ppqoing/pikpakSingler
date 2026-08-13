const MAX_LOG_ENTRIES = 2_000;

export function createDiagnosticLogRepository(db) {
  return { append, list };

  async function append(entry) {
    if (!Number.isFinite(entry?.timestamp)) {
      throw new TypeError('日志 timestamp 必须是有限数字');
    }
    const transaction = db.transaction('diagnosticLogs', 'readwrite');
    const completed = transactionDone(transaction);
    const logs = transaction.objectStore('diagnosticLogs');
    await requestResult(logs.add({ ...entry }));

    let overflow = (await requestResult(logs.count())) - MAX_LOG_ENTRIES;
    const byTimestamp = logs.index('byTimestamp');
    while (overflow > 0) {
      const cursor = await requestResult(byTimestamp.openCursor());
      if (!cursor) break;
      await requestResult(cursor.delete());
      overflow -= 1;
    }

    await completed;
    return { ...entry };
  }

  async function list({ jobId, limit = MAX_LOG_ENTRIES } = {}) {
    const maximum = Math.max(0, Number.isFinite(limit) ? Math.floor(limit) : MAX_LOG_ENTRIES);
    if (maximum === 0) return [];

    const transaction = db.transaction('diagnosticLogs');
    const completed = transactionDone(transaction);
    const store = transaction.objectStore('diagnosticLogs');
    const source = jobId === undefined ? store.index('byTimestamp') : store.index('byJob');
    const records = await readAll(source, jobId === undefined ? undefined : jobId);
    await completed;

    return records
      .sort(compareByTimestampAndId)
      .slice(-maximum)
      .map(({ id, ...entry }) => entry);
  }
}

function readAll(source, query) {
  return new Promise((resolve, reject) => {
    const records = [];
    const request = source.openCursor(query);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve(records);
        return;
      }
      records.push(cursor.value);
      cursor.continue();
    };
  });
}

function compareByTimestampAndId(left, right) {
  if (left.timestamp !== right.timestamp) return left.timestamp < right.timestamp ? -1 : 1;
  return left.id - right.id;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}
