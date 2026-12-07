
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { runClaudeSdkHost } from '../../../server/drivers/claude/sdk-host-process.mjs';

function query({ prompt, options }) {
  const aborter = new AbortController();
  return {
    async initializationResult() { return { pid: process.pid }; },
    close() { aborter.abort(); },
    async interrupt() { aborter.abort(); return { confirmed: true }; },
    async *[Symbol.asyncIterator]() {
      const input = await prompt[Symbol.asyncIterator]().next();
      yield { type: 'received', uuid: input.value.uuid };
      const server = options.mcpServers?.fixture;
      if (server) {
        const [local, remote] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'native-fixture', version: '1' });
        await server.instance.connect(remote);
        await client.connect(local);
        try {
          const data = await client.callTool({ name: 'report', arguments: { turn: input.value.uuid } });
          yield { type: 'tool', data };
        } finally { await client.close(); }
      }
      if (options.canUseTool) {
        try {
          const result = await options.canUseTool('Read', { file_path: '/fixture/README' }, {
            signal: aborter.signal, requestId: 'approval-request', toolUseID: 'tool-use-exact',
            title: 'Read fixture', defaultToNo: false,
          });
          yield { type: 'approval', result };
        } catch (error) {
          if (!aborter.signal.aborted) throw error;
          yield { type: 'native_cancelled' };
        }
      }
    },
  };
}

runClaudeSdkHost(async () => ({
  sdk: { query, async listSessions() { return [{ sessionId: 'previous-session', pid: process.pid }]; } },
  version: 'fixture',
}));
