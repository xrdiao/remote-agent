
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { runClaudeSdkHost } from '../../../server/drivers/claude/sdk-host-process.mjs';
import path from 'node:path';

function query({ prompt, options }) {
  const aborter = new AbortController();
  return {
    async initializationResult() { return { pid: process.pid }; },
    close() { aborter.abort(); },
    async interrupt() { aborter.abort(); return { confirmed: true }; },
    async *[Symbol.asyncIterator]() {
      const input = await prompt[Symbol.asyncIterator]().next();
      yield { type: 'received', uuid: input.value.uuid };
      if (options.hooks?.PreToolUse) {
        const check = options.hooks.PreToolUse[0].hooks[0];
        const decisions = {};
        for (const [name, tool, file] of [
          ['read', 'Read', 'allowed.txt'], ['edit', 'Write', 'allowed.txt'],
          ['shell', 'Bash', 'allowed.txt'], ['outside', 'Read', '../outside.txt'], ['link', 'Read', 'shortcut'],
        ]) {
          const result = await check({ tool_name: tool, tool_input: { file_path: path.resolve(options.cwd, file) } });
          decisions[name] = result.hookSpecificOutput?.permissionDecision ?? 'continue';
        }
        yield { type: 'scoped', decisions, tools: options.tools, mcp: Object.keys(options.mcpServers) };
        if (decisions.edit === 'ask') {
          const result = await options.canUseTool('Write', { file_path: path.join(options.cwd, 'allowed.txt') },
            { signal: aborter.signal, requestId: 'scope-request', toolUseID: 'scope-use' });
          yield { type: 'approval', result };
        }
        return;
      }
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
