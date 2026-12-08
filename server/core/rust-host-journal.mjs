let context;

export function installRustHostJournal(runtime) {
  const current = {
    async binding(id, record) {
      const entry = await runtime.request('host_journal_binding', { id, record });
      if (!entry) throw Object.assign(Error('operation_not_found'), { code: 'ENOENT' });
      return entry;
    },
    operation: (id, record, create) => runtime.request('host_journal_operation', { id, record, create }),
  };
  context = current;
  return () => { if (context === current) context = undefined; };
}

export const rustHostJournal = () => context;
