const targetReads = new Map();
export function editorTargets(base, timeout = 1500) {
  const key = `${base}|${timeout}`;
  if (!targetReads.has(key)) targetReads.set(key,
    fetch(`${base}/json/list`, { signal: AbortSignal.timeout(timeout) }).then(r => r.json()).finally(() => targetReads.delete(key)));
  return targetReads.get(key);
}
export const editorWorkbenches = async (base, timeout = 1500) => (await editorTargets(base, timeout)).filter(row => row.type === 'page' && /workbench/.test(row.url));
