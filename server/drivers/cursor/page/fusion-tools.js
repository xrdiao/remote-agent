  const fusionCursorBridges = () => {
    const inst = cursorSessionInstantiation(), ids = new Map();
    for (let scope = inst; scope; scope = scope._parent)
      for (const [id] of scope._services._entries) if (!ids.has(String(id))) ids.set(String(id), id);
    const service = inst.invokeFunction(accessor => accessor.get(ids.get('extensionService')));
    return service._extensionHostManagers._extensionHostManagers.flatMap(manager =>
      Object.values(manager.extensionHost?._rpcProtocol?._locals || {}).filter(value =>
        value && Object.getOwnPropertyDescriptor(Object.getPrototypeOf(value) || {}, '$getMcpSnapshots')));
  };
  const fusionCursorSnapshot = spec => ({
    serverIdentifier: 'ra-fusion', serverName: 'Remote Agent Fusion', status: 'connected',
    instructions: spec.instructions, resources: [], prompts: [],
    tools: nativeValue(spec.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))),
  });
  const fusionCursorRequestContext = (value, spec) => {
    const context = value.clone(), type = (owner, name) => owner.constructor.fields.list().find(field => field.localName === name).T;
    const tools = spec.tools.map(({ name, description, inputSchema }) => ({ name: `ra-fusion-${name}`,
      providerIdentifier: 'Remote Agent Fusion', toolName: name, description, inputSchema }));
    context.tools = [...context.tools.filter(tool => !tool.name.startsWith('ra-fusion-')),
      ...tools.map(tool => type(context, 'tools').fromJson(tool))];
    context.mcpInstructions = [...context.mcpInstructions.filter(row => row.serverIdentifier !== 'ra-fusion'),
      type(context, 'mcpInstructions').fromJson({ serverName: 'Remote Agent Fusion', serverIdentifier: 'ra-fusion', instructions: spec.instructions })];
    if (context.mcpMetaToolOptions) context.mcpMetaToolOptions.mcpDescriptors = [
      ...context.mcpMetaToolOptions.mcpDescriptors.filter(row => row.serverIdentifier !== 'ra-fusion'),
      type(context.mcpMetaToolOptions, 'mcpDescriptors').fromJson({ serverName: 'Remote Agent Fusion', serverIdentifier: 'ra-fusion',
        serverUseInstructions: spec.instructions, tools: spec.tools.map(({ name, description, inputSchema }) => ({ toolName: name, description, inputSchema })) }),
    ];
    return context;
  };
  const fusionCursorCall = (id, tool, args, callId, token) => {
    const spec = fusionNativeControllers().get(fusionNativeKey('cursor', id));
    if (!spec.tools.some(row => row.name === tool)) throw new Error('没有登记这个主控工具');
    const data = cursorSessionServices().data.getComposerDataIfLoaded(id);
    const user = data.fullConversationHeadersOnly.findLast(row => row.type === 1);
    if (!user || !data.latestChatGenerationUUID || token?.isCancellationRequested) throw new Error('这个原生工具轮次已结束');
    return new Promise((resolve, reject) => {
      const request = { id: callId, params: { threadId: id, turnId: user.bubbleId,
        generationId: data.latestChatGenerationUUID, callId, tool, arguments: args } };
      const pending = { request, resolve, reject, stop: null };
      pending.stop = token?.onCancellationRequested(() => {
        spec.pending.delete(String(callId)); pending.stop?.dispose();
        reject(new Error('原生工具请求已取消')); fusionNativeChanged('cursor', id);
      });
      spec.pending.set(String(callId), pending); fusionNativeChanged('cursor', id);
    });
  };
  const fusionCursorBind = (id, spec) => {
    const key = fusionNativeKey('cursor', id), controllers = fusionNativeControllers();
    const prior = controllers.get(key);
    const state = { ...spec, pending: prior?.pending || new Map(), bridges: prior?.bridges || [] };
    controllers.set(key, state);
    let contextBridge = window.__remoteAgentFusionCursorContext;
    if (!contextBridge) {
      const service = cursorSessionServices().composer.composerChatService._composerAgentService;
      contextBridge = { service, threads: new Set(), original: service.buildComposerRequestContext,
        descriptor: Object.getOwnPropertyDescriptor(service, 'buildComposerRequestContext') };
      service.buildComposerRequestContext = async function(context, composerId, ...options) {
        const value = await contextBridge.original.call(this, context, composerId, ...options);
        const spec = controllers.get(fusionNativeKey('cursor', composerId));
        return spec ? fusionCursorRequestContext(value, spec) : value;
      };
      window.__remoteAgentFusionCursorContext = contextBridge;
    }
    contextBridge.threads.add(id);
    const installed = window.__remoteAgentFusionCursorRpc ||= new WeakMap();
    for (const target of fusionCursorBridges()) {
      let bridge = installed.get(target);
      if (!bridge) {
        bridge = { threads: new Set(), originals: {}, descriptors: {} };
        const get = context => controllers.get(fusionNativeKey('cursor', context?.composerId));
        for (const name of ['$getMcpSnapshots', '$getMcpSnapshot', '$getMcpSnapshotTools', '$callMcpLeaseTool']) {
          bridge.originals[name] = target[name]; bridge.descriptors[name] = Object.getOwnPropertyDescriptor(target, name);
        }
        target.$getMcpSnapshots = async function(context) {
          const value = await bridge.originals.$getMcpSnapshots.call(this, context), spec = get(context);
          return spec ? [...value, fusionCursorSnapshot(spec)] : value;
        };
        target.$getMcpSnapshot = function(server, context) {
          const spec = get(context);
          return server === 'ra-fusion' && spec ? fusionCursorSnapshot(spec) : bridge.originals.$getMcpSnapshot.call(this, server, context);
        };
        target.$getMcpSnapshotTools = async function(context) {
          const value = await bridge.originals.$getMcpSnapshotTools.call(this, context), spec = get(context);
          return spec ? [...value, { ...fusionCursorSnapshot(spec), source: 'internal' }] : value;
        };
        target.$callMcpLeaseTool = function(...args) {
          return args[0] === 'ra-fusion' && controllers.has(fusionNativeKey('cursor', args[6]))
            ? fusionCursorCall(args[6], args[1], args[2], args[3], args[7])
            : bridge.originals.$callMcpLeaseTool.apply(this, args);
        };
        installed.set(target, bridge);
      }
      bridge.threads.add(id);
      if (!state.bridges.includes(target)) state.bridges.push(target);
    }
    if (!state.bridges.length) throw new Error('当前 Cursor 原生工具桥尚未就绪');
    return { profileReady: true };
  };
  const fusionCursorUnbind = id => {
    const controllers = fusionNativeControllers(), key = fusionNativeKey('cursor', id), spec = controllers.get(key);
    if (!spec) return true;
    for (const pending of spec.pending.values()) { pending.stop?.dispose(); pending.reject(new Error('Fusion 主控工具连接已释放')); }
    controllers.delete(key);
    const contextBridge = window.__remoteAgentFusionCursorContext;
    contextBridge.threads.delete(id);
    if (!contextBridge.threads.size) {
      if (contextBridge.descriptor) Object.defineProperty(contextBridge.service, 'buildComposerRequestContext', contextBridge.descriptor);
      else delete contextBridge.service.buildComposerRequestContext;
      delete window.__remoteAgentFusionCursorContext;
    }
    for (const target of spec.bridges) {
      const bridge = window.__remoteAgentFusionCursorRpc.get(target);
      bridge.threads.delete(id);
      if (!bridge.threads.size) {
        for (const [name, descriptor] of Object.entries(bridge.descriptors)) {
          if (descriptor) Object.defineProperty(target, name, descriptor); else delete target[name];
        }
        window.__remoteAgentFusionCursorRpc.delete(target);
      }
    }
    return true;
  };
