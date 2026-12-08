import { installPwaTaskPipeline } from './pwa-operations.mjs';
import { projectRoot, projectScope, storePwaTask } from './tasks.mjs';
import { startCoreDatabase } from './import-legacy.mjs';
import { RaCoreJournal } from './workspace-journal.mjs';
import { createOriginRegistry } from './workspace-origin.mjs';
import { createNodeRegistry } from './workspace-registry.mjs';
import { installRustFusionJournal } from './fusion-store.mjs';
import { installRustHostJournal } from './rust-host-journal.mjs';
import { createRustTaskEvents } from './rust-events.mjs';
import { createRaCoreService } from './workspace-service.mjs';

function workspaceService(journal, { computerId, sessions, agents, openCodeDriver }) {
  return computerId && createRaCoreService({ journal, nodes: createNodeRegistry(computerId),
    origins: createOriginRegistry({ computerId, sessions, agents, openCodeDriver }) });
}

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
    const workspace = computerId && workspaceService(new RaCoreJournal(database),
      { computerId, sessions, agents, openCodeDriver });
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
  const [{ startRustExecutionCore }, { RustWorkspaceJournal }] = await Promise.all([
    import('./rust-runtime.mjs'), import('./rust-workspace.mjs'),
  ]);
  const runtime = await startRustExecutionCore(dataDir, options);
  try {
    if (!options.computerId) return runtime;
    const { installRustPeerJournal } = await import('./peer-ledger.mjs');
    const detachFusion = await installRustFusionJournal(runtime);
    let detachPeer;
    try { detachPeer = await installRustPeerJournal(runtime); }
    catch (error) { detachFusion(); throw error; }
    installPwaTaskPipeline({ projectRoot, projectScope, computerId: () => options.computerId }, runtime);
    const events = await createRustTaskEvents(runtime);
    const detachHost = installRustHostJournal(runtime);
    return { ...runtime, events, workspace: workspaceService(new RustWorkspaceJournal(runtime), options),
      async close() {
        events.close();
        detachHost();
        detachPeer();
        detachFusion();
        installPwaTaskPipeline(undefined);
        await runtime.close();
      } };
  } catch (error) {
    await runtime.close();
    throw error;
  }
}
