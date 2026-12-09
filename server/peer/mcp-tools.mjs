import { forwardedToolDefinitions } from '../integrations/ra-mcp/compact.mjs';

export const peerComputerProperty = { type: 'string', pattern: '^[a-f0-9]{16}$',
  description: 'Authorized remote computer ID from list_peer_computers.' };
export const listPeerComputersTool = {
  name: 'list_peer_computers', description: 'List authorized paired computers, their routes and access.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};
export const peerAgentTools = forwardedToolDefinitions.map(tool => ({ ...tool, inputSchema: {
  ...tool.inputSchema, properties: { ...tool.inputSchema.properties, computer_id: peerComputerProperty },
  required: [...tool.inputSchema.required, 'computer_id'],
} }));
