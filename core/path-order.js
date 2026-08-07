const fullPathCollator = new Intl.Collator('zh-CN', {
  numeric: true,
  sensitivity: 'base'
});

export function joinCloudPath(parentPath, name) {
  const parent = String(parentPath || '/').replace(/\/+$/, '');
  const child = String(name || '').replace(/^\/+/, '');
  return `${parent || ''}/${child}`;
}

export function compareFullPaths(a, b, direction) {
  const result = fullPathCollator.compare(a, b);
  return direction === 'desc' ? -result : result;
}
