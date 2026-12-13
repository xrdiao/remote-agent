/* The classic scripts own state and DOM actions. Modules receive only these interfaces. */
globalThis.RaBridge = (() => {
  const readers = {
    overview: () => ({
      navigation: ovS,
      computers: Array.from(ovSt, ([id, entry]) => ({
        id, status: entry.dataStatus, error: entry.dataError, data: entry.data,
        offset: entry.offset, seen: entry.seen, folded: entry.folded,
      })),
    }),
    chat: () => ({ data: lastChat, stale: Boolean(chatStale) }),
    raCore: () => RaCoreUI.readSnapshot(),
    fusion: () => Array.from(fusionWorkspaces, ([computer, workspace]) => ({
      computer, runs: workspace.runs || [], apps: workspace.apps || [],
    })),
  };
  const graphPinsKey = 'overview-graph-pins';
  let overviewViews, overviewGraph;

  return Object.freeze({
    snapshotKeys: Object.freeze(Object.keys(readers)),
    serializeSnapshot: key => JSON.stringify(readers[key]()),
    observeSnapshots(onChange, scheduleOverview) {
      document.addEventListener('ra-ui:overview', () => onChange('overview', 'raCore'));
      document.addEventListener('ra-ui:chat', () => onChange('chat'));
      document.addEventListener('ra-ui:fusion', () => {
        onChange('fusion', 'chat');
        scheduleOverview();
      });
      document.addEventListener('ra-ui:overview-dirty', scheduleOverview);
    },
    renderOverview: () => ovRender(),
    patchOverviewCard: (node, content) => ovPatch(node, content),
    translateOverview: value => ovT(value),
    escapeText: value => esc(value),
    readGraphPins: () => store.get(graphPinsKey),
    writeGraphPins: value => store.set(graphPinsKey, value),
    openGraphDetails(content) {
      openSheet('ov-graph-detail', content);
      return $('sheet');
    },
    closeGraphDetails: () => closeSheet(),
    readHubGraph: () => hubGraphSnapshot(),
    readAgentMessageHistory: (id, before) => mobileHubRequest(mobileHub,
      'agent-history?' + new URLSearchParams({ agent_id: id, ...(before != null && { before_cursor: before }) })),
    readAgentRelations: before => mobileHubRequest(mobileHub,
      'agent-graph?' + new URLSearchParams({ before_cursor: before })),
    openHubManagement: () => showHubSettings(),
    registerOverviewViews(views) {
      overviewViews = Object.freeze(views);
      ovRender();
    },
    registerOverviewGraph(graph) {
      overviewGraph = Object.freeze(graph);
      if (ovS.view === 'graph') ovRender();
    },
    get overviewViews() { return overviewViews; },
    get overviewGraph() { return overviewGraph; },
  });
})();
