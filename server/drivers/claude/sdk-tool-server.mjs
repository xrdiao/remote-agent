import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const descriptors = new WeakMap();

export function sdkToolServer({ name, tools, instructions }, call) {
  const instance = new McpServer({ name, version: '1' }, { capabilities: { tools: {} }, instructions });
  instance.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  instance.server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    if (!tools.some(tool => tool.name === params.name)) throw Error('Native tool is outside the registered catalog');
    return call(params, signal);
  });
  const config = { type: 'sdk', name, instance };
  descriptors.set(config, { name, tools, instructions, call });
  return config;
}

export function sdkToolDescriptor(config) {
  return descriptors.get(config);
}
