import { installPwaTaskPipeline } from './pwa-operations.mjs';
import { projectRoot, projectScope } from './task-projection.mjs';
import { createOriginRegistry } from './workspace-origin.mjs';
import { createNodeRegistry } from './workspace-registry.mjs';
import { installRustFusionJournal } from './fusion-store.mjs';
import { installRustHostJournal } from './rust-host-journal.mjs';
import { createRustTaskEvents } from './rust-events.mjs';
import { createRaCoreService } from './workspace-service.mjs';

export { allowsSelfAdaptation, selfAdaptationConfig, startSelfAdaptation } from './self-adaptation.mjs';

function workspaceService(journal, { computerId, sessions, agents }) {
  return computerId && createRaCoreService({ journal, nodes: createNodeRegistry(computerId),
    origins: createOriginRegistry({ computerId, sessions, agents }) });
}

export async function openRustExecutionCore(dataDir, options = {}) {
  const [{ startRustExecutionCore }, { RustWorkspaceJournal }] = await Promise.all([
    import('./rust-runtime.mjs'), import('./rust-workspace.mjs'),
  ]);
  const runtime = await startRustExecutionCore(dataDir, options);
  try {
    if (!options.computerId) {
      const detachHost = installRustHostJournal(runtime);
      return { ...runtime, close() { detachHost(); return runtime.close(); } };
    }
    const detachFusion = await installRustFusionJournal(runtime);
    installPwaTaskPipeline({ projectRoot, projectScope, computerId: () => options.computerId }, runtime);
    const events = await createRustTaskEvents(runtime, options.computerId);
    const detachHost = installRustHostJournal(runtime);
    return { ...runtime, events, workspace: workspaceService(new RustWorkspaceJournal(runtime), options),
      async close() {
        events.close();
        detachHost();
        detachFusion();
        installPwaTaskPipeline(undefined);
        await runtime.close();
      } };
  } catch (error) {
    await runtime.close();
    throw error;
  }
}
