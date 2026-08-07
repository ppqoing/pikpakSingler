export function computeVisibleRange({
  scrollTop,
  viewportHeight,
  rowCount,
  rowHeight,
  overscan = 4,
}) {
  const count = nonNegativeInteger(rowCount);
  const height = positiveNumber(rowHeight, 'rowHeight');
  if (count === 0) return emptyRange();

  const viewport = Math.max(0, finiteNumber(viewportHeight));
  const maxScroll = Math.max(0, count * height - viewport);
  const top = Math.min(Math.max(0, finiteNumber(scrollTop)), maxScroll);
  const extra = nonNegativeInteger(overscan);
  const firstVisible = Math.min(count - 1, Math.floor(top / height));
  const visibleCount = Math.max(1, Math.ceil(viewport / height) + 1);
  const start = Math.max(0, firstVisible - extra);
  const end = Math.min(count, firstVisible + visibleCount + extra);

  return {
    start,
    end,
    topSpacerHeight: start * height,
    bottomSpacerHeight: (count - end) * height,
  };
}

export function buildVariableRowMetrics(rowHeights) {
  if (!Array.isArray(rowHeights)) throw new TypeError('rowHeights 必须是数组');
  const offsets = new Array(rowHeights.length + 1);
  offsets[0] = 0;
  for (let index = 0; index < rowHeights.length; index += 1) {
    offsets[index + 1] = offsets[index] + positiveNumber(rowHeights[index], 'rowHeights');
  }
  return { offsets, totalHeight: offsets.at(-1) || 0 };
}

export function computeVariableVisibleRange({
  scrollTop,
  viewportHeight,
  rowHeights,
  overscan = 4,
  metrics = buildVariableRowMetrics(rowHeights),
}) {
  const count = Array.isArray(rowHeights) ? rowHeights.length : 0;
  if (count === 0) return { ...emptyRange(), totalHeight: 0 };
  if (!metrics || metrics.offsets?.length !== count + 1) {
    throw new TypeError('虚拟行度量与行数不匹配');
  }

  const viewport = Math.max(0, finiteNumber(viewportHeight));
  const maxScroll = Math.max(0, metrics.totalHeight - viewport);
  const top = Math.min(Math.max(0, finiteNumber(scrollTop)), maxScroll);
  const bottom = Math.min(metrics.totalHeight, top + viewport);
  const extra = nonNegativeInteger(overscan);
  const firstVisible = findRowAtOffset(metrics.offsets, top);
  const visibleEnd = viewport > 0
    ? findFirstOffsetAtLeast(metrics.offsets, bottom)
    : firstVisible + 1;
  const start = Math.max(0, firstVisible - extra);
  const end = Math.min(count, visibleEnd + extra);

  return {
    start,
    end,
    topSpacerHeight: metrics.offsets[start],
    bottomSpacerHeight: metrics.totalHeight - metrics.offsets[end],
    totalHeight: metrics.totalHeight,
  };
}

function findRowAtOffset(offsets, target) {
  let low = 0;
  let high = offsets.length - 2;
  while (low < high) {
    const middle = Math.floor((low + high + 1) / 2);
    if (offsets[middle] <= target) low = middle;
    else high = middle - 1;
  }
  return low;
}

function findFirstOffsetAtLeast(offsets, target) {
  let low = 1;
  let high = offsets.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (offsets[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function emptyRange() {
  return { start: 0, end: 0, topSpacerHeight: 0, bottomSpacerHeight: 0 };
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function positiveNumber(value, field) {
  const number = finiteNumber(value);
  if (number <= 0) throw new TypeError(`${field} 必须大于 0`);
  return number;
}

function nonNegativeInteger(value) {
  const number = Math.floor(finiteNumber(value));
  return Math.max(0, number);
}
