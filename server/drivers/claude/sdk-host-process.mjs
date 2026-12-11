import { fileURLToPath } from 'node:url';
import { claudeQueryMethods as queryMethods, closeClaudeQuery, nativeClaudeQuery } from './sdk-query.mjs';
import { createSdkLoader } from './sdk.mjs';
import { driverHostChannel, driverHostError } from '../host-channel.mjs';
import { sdkToolServer } from './sdk-tool-server.mjs';

const sdkMethods = ['query', 'listSessions', 'getSessionInfo', 'getSessionMessages', 'renameSession', 'archiveSession',
  'deleteSession', 'forkSession', 'importSessionToStore'];
const permissionFields = ['requestId', 'toolUseID', 'title', 'displayName', 'description', 'decisionReason',
  'blockedPath', 'agentID', 'defaultToNo', 'mcpServer'];
export function runClaudeSdkHost(load, link = process) {
  const queries = new Map();

  function getQuery(id) {
    if (!queries.has(id)) throw driverHostError('native_driver_query_missing');
    return queries.get(id);
  }

  function closeQuery(entry) {
    if (entry.closed) return entry.closeConfirmed;
    entry.closed = true;
    entry.closeConfirmed = closeClaudeQuery(entry.query);
    for (const server of entry.servers) void server.instance.close().catch(() => {});
    return entry.closeConfirmed;
  }

  async function* readInput(id) {
    while (true) {
      const result = await channel.request('input', { id });
      if (result.done) return;
      yield result.value;
    }
  }

  const handlers = {
    async hello() {
      const { sdk, ...report } = await load();
      return { ...report, versioned: 1, methods: sdkMethods.filter(method => typeof sdk?.[method] === 'function') };
    },
    async call({ method, args }) {
      const { sdk } = await load();
      if (!sdkMethods.includes(method) || method === 'query' || typeof sdk?.[method] !== 'function')
        throw driverHostError('native_driver_method_unsupported');
      return sdk[method](...args);
    },
    async open({ id, options, hasPermission, tools, scopedTask }) {
      const { sdk } = await load();
      if (!id || queries.has(id) || !sdk) throw driverHostError('native_driver_query_unavailable');
      const servers = [];
      try {
        if (hasPermission) options.canUseTool = (name, input, native) => {
          const fields = Object.fromEntries(permissionFields.filter(key => native[key] !== undefined).map(key => [key, native[key]]));
          return channel.request('permission', { id, name, input, fields }, native.signal);
        };
        for (const [key, metadata] of Object.entries(tools)) {
          const config = sdkToolServer(metadata, (params, signal) => channel.request('tool', { id, key, params }, signal));
          (options.mcpServers ??= {})[key] = config;
          servers.push(config);
        }
        const query = nativeClaudeQuery(sdk, { prompt: readInput(id), options, scopedTask });
        queries.set(id, { query, iterator: query[Symbol.asyncIterator](), servers });
        return queryMethods.filter(method => typeof query[method] === 'function');
      } catch (error) {
        for (const server of servers) void server.instance.close().catch(() => {});
        throw error;
      }
    },
    async next({ id }) {
      const entry = getQuery(id);
      entry.iterated = true;
      try {
        const item = await entry.iterator.next();
        if (item.done) {
          queries.delete(id);
          closeQuery(entry);
        }
        return item;
      } catch (error) {
        queries.delete(id);
        closeQuery(entry);
        throw error;
      }
    },
    control({ id, method, args }) {
      const { query } = getQuery(id);
      if (!queryMethods.includes(method) || typeof query[method] !== 'function')
        throw driverHostError('native_driver_method_unsupported');
      return query[method](...args);
    },
    close({ id }) {
      const entry = queries.get(id);
      if (!entry) return false;
      if (!entry.iterated) queries.delete(id);
      return closeQuery(entry);
    },
  };

  const channel = driverHostChannel(link, handlers, {
    onDisconnect() {
      for (const entry of queries.values()) closeQuery(entry);
      queries.clear();
      process.exitCode = 1;
      // A protected native process can ignore a close during a broken pipe.
      setTimeout(() => process.exit(1), 2000).unref();
    },
  });
  return channel;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runClaudeSdkHost(createSdkLoader());
