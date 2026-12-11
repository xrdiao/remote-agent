import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { driverHostChannel, driverHostError } from '../host-channel.mjs';
import { sdkToolDescriptor } from './sdk-tool-server.mjs';

import { claudeQueryMethods as queryMethods } from './sdk-query.mjs';

export function createHostedClaudeSdk(start = () => fork(new URL('./sdk-host-process.mjs', import.meta.url), [], {
  stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [], serialization: 'advanced',
})) {
  let running;

  function connect() {
    if (running?.channel.connected) return running;
    const child = start(), queries = new Map();
    child.unref?.();
    const get = id => {
      const entry = queries.get(id);
      if (!entry) throw driverHostError('native_driver_query_missing');
      return entry;
    };
    const channel = driverHostChannel(child, {
      input: ({ id }) => get(id).input.next(),
      permission: ({ id, name, input, fields }, signal) => {
        signal.throwIfAborted();
        return get(id).permission(name, input, { ...fields, signal });
      },
      tool: ({ id, key, params }, signal) => {
        signal.throwIfAborted();
        return get(id).tools[key].call(params, signal);
      },
    }, {
      onPending(count) {
        if (count) child.channel?.ref?.();
        else child.channel?.unref?.();
      },
      onDisconnect() {
        if (running?.channel === channel) running = undefined;
        for (const entry of queries.values()) void Promise.resolve().then(() => entry.input.return?.()).catch(() => {});
        queries.clear();
      },
    });

    function query({ prompt, options, scopedTask }) {
      const input = prompt[Symbol.asyncIterator](), id = randomUUID(), tools = Object.create(null);
      const config = Object.create(null), { canUseTool: permission, mcpServers, ...nativeOptions } = options;
      for (const [key, server] of Object.entries(mcpServers || {})) {
        if (server.type === 'sdk') {
          const descriptor = sdkToolDescriptor(server);
          if (!descriptor) throw driverHostError('native_driver_tool_channel_unregistered');
          tools[key] = descriptor;
        } else config[key] = server;
      }
      queries.set(id, { input, permission, tools });
      const opened = channel.request('open', { id, scopedTask, options: {
        ...nativeOptions, ...(Object.keys(config).length && { mcpServers: config }),
      }, hasPermission: typeof permission === 'function', tools: Object.fromEntries(Object.entries(tools)
        .map(([key, { name, tools, instructions }]) => [key, { name, tools, instructions }])) });
      void opened.catch(() => queries.delete(id));
      let closing, iterated = false;
      const proxy = {
        [Symbol.asyncIterator]() { return this; },
        async next() {
          iterated = true;
          try {
            await opened;
            const result = await channel.request('next', { id });
            if (result.done) queries.delete(id);
            return result;
          } catch (error) {
            queries.delete(id);
            throw error;
          }
        },
        close() {
          closing ??= opened.then(() => channel.request('close', { id })).catch(() => false).finally(() => {
            if (!iterated) queries.delete(id);
          });
          return closing;
        },
      };
      for (const method of queryMethods) proxy[method] = async (...args) => {
        const methods = await opened;
        if (!methods.includes(method)) throw driverHostError('native_driver_method_unsupported');
        return channel.request('control', { id, method, args });
      };
      return proxy;
    }

    const report = channel.request('hello').then(({ versioned, methods, ...value }) => {
      if (versioned !== 1) throw driverHostError('native_driver_version_unsupported');
      if (value.reason) return value;
      const sdk = { scopedTaskWire: true };
      for (const method of methods) sdk[method] = method === 'query' ? query
        : (...args) => channel.request('call', { method, args });
      return { ...value, sdk };
    });
    running = { channel, report };
    return running;
  }

  return () => {
    try { return connect().report.catch(() => ({ reason: 'claude_sdk_host_unavailable' })); }
    catch { return Promise.resolve({ reason: 'claude_sdk_host_unavailable' }); }
  };
}
