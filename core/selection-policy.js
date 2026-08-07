import { compareFullPaths } from './path-order.js';

export function selectByStrategy(groups, { mode, direction }) {
  if (!['first', 'non-first'].includes(mode)) {
    throw new TypeError('未知批量选择策略');
  }
  if (!['asc', 'desc'].includes(direction)) {
    throw new TypeError('未知路径排序方向');
  }

  const selected = new Set();
  for (const group of groups) {
    if (group.members.length < 2) {
      continue;
    }
    const members = group.members.toSorted((a, b) => (
      compareFullPaths(a.fullPath, b.fullPath, direction)
    ));
    const targets = mode === 'first' ? members.slice(0, 1) : members.slice(1);
    for (const member of targets) {
      selected.add(member.id);
    }
  }
  return selected;
}

export function setManualSelection(currentIds, fileId, selected) {
  const nextIds = new Set(currentIds);
  if (selected) {
    nextIds.add(fileId);
  } else {
    nextIds.delete(fileId);
  }
  return nextIds;
}
