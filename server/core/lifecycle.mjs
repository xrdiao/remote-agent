import { installPwaTaskPipeline } from './pwa-operations.mjs';
import { projectRoot, projectScope, storePwaTask } from './tasks.mjs';
import { startCoreDatabase } from './import-legacy.mjs';
import { RaCoreJournal } from './workspace-journal.mjs';
import { createOriginRegistry } from './workspace-origin.mjs';
import { createNodeRegistry } from './workspace-registry.mjs';
import { createRaCoreService } from './workspace-service.mjs';

export function openExecutionCore(dataDir, { computerId, sessions, agents, openCodeDriver } = {}) {
  let database;
  try { database = startCoreDatabase(dataDir); }
  catch (error) {
    const sqliteCode = error.errcode & 0xff;
    if (sqliteCode === 5 || sqliteCode === 6 || error.code === 'EEXIST')
      throw Object.assign(Error('kernel_data_directory_already_in_use'), { cause: error });
    throw error;
  }
  try {
    installPwaTaskPipeline({ projectRoot, projectScope, storePwaTask });
    const workspace = computerId && createRaCoreService({ journal: new RaCoreJournal(database),
      nodes: createNodeRegistry(computerId),
      origins: createOriginRegistry({ computerId, sessions, agents, openCodeDriver }) });
    return { workspace, close: () => database.close() };
  } catch (error) {
    database.close();
    throw error;
  }
}

export { connectNativeTaskSignals } from './native-task-signals.mjs';

export async function openConfiguredExecutionCore(dataDir, { core_impl = 'js', ...options } = {}) {
  if (core_impl === 'js') return openExecutionCore(dataDir, options);
  if (core_impl !== 'rust') throw Error('invalid_core_implementation');
  const { startRustExecutionCore } = await import('./rust-runtime.mjs');
  return startRustExecutionCore(dataDir, options);
}
