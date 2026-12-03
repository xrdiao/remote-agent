  const fusionNativeControllers = () => window.__remoteAgentFusionControllers ||= new Map();
  const fusionNativeKey = (app, id) => JSON.stringify([app, id]);
  const fusionNativeChanged = (app, id) => doc.defaultView.dispatchEvent(new doc.defaultView.CustomEvent('remote-agent-fusion-tool', { detail: { app, threadId: id } }));
  const fusionToolBackends = {
    __proto__: null,
    codex: codexFusionTools,
    cursor: { bind: fusionCursorBind, unbind: fusionCursorUnbind },
    devin: { bind: fusionDevinBind },
  };
  const fusionNativeTools = {
    bind(app, id, spec) {
      const backend = fusionToolBackends[app];
      if (!backend) throw new Error('这个软件没有原生主控工具接口');
      return backend.bind(id, spec);
    },
    unbind(app, id) {
      const backend = fusionToolBackends[app];
      if (backend?.unbind) return backend.unbind(id);
      const controllers = fusionNativeControllers(), key = fusionNativeKey(app, id), spec = controllers.get(key);
      spec?.stop?.();
      for (const waiting of spec?.waiting || []) { waiting.stop(); waiting.reject(new Error('Fusion 主控工具连接已释放')); }
      controllers.delete(key); return true;
    },
    requests(app, id) {
      const backend = fusionToolBackends[app];
      if (backend?.requests) return backend.requests(id);
      return [...(fusionNativeControllers().get(fusionNativeKey(app, id))?.pending || new Map()).values()].map(row => row.request);
    },
    async identify(app, id, input) {
      const identify = fusionToolBackends[app]?.identify;
      if (!identify) throw new Error('Codex MCP 请求不属于已登记的主控 Binding');
      return identify(app, id, input);
    },
    async receipt(app, id, query) {
      const receipt = fusionToolBackends[app]?.receipt;
      if (!receipt) throw new Error('Codex 管理工具回执缺少精确绑定');
      return receipt(app, id, query);
    },
    reply(app, id, value) {
      const backend = fusionToolBackends[app];
      if (backend?.reply) return backend.reply(id, value);
      const pending = fusionNativeControllers().get(fusionNativeKey(app, id))?.pending.get(String(value.requestId));
      if (!pending) throw new Error('管理工具请求已结束，未回复其他原生请求');
      fusionNativeControllers().get(fusionNativeKey(app, id)).pending.delete(String(value.requestId));
      pending.stop?.dispose(); pending.resolve({ content: value.result.contentItems.map(item => ({ type: 'text', text: item.text })), isError: !value.result.success });
      fusionNativeChanged(app, id); return true;
    },
  };
