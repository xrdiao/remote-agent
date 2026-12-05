// The only Codex renderer probe updates the sidebar directory. It does not
// select a conversation or read the transcript or composer.
export function refreshSidebarCatalog() {
  return `(async () => {
    const doc = document.getElementById('active-frame')?.contentDocument || document;
    const root = doc.getElementById('root') || doc.body;
    const key = Object.keys(root || {}).find(name => name.startsWith('__reactContainer$'));
    const fiber = key && root[key];
    const queue = [fiber?.stateNode?.current || fiber];
    for (let i = 0; i < queue.length && i < 4096; i++) {
      const row = queue[i];
      if (!row) continue;
      const value = row.memoizedProps?.value;
      if (typeof value?.refetchQueries === 'function' && typeof value.getQueryData === 'function') {
        await value.refetchQueries({ queryKey: ['recent-conversations-meta'], type: 'all' });
        return true;
      }
      if (row.child) queue.push(row.child);
      if (row.sibling) queue.push(row.sibling);
    }
    return false;
  })()`;
}
