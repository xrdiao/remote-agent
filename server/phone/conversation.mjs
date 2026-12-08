export async function createPhoneConversation(scope, ctx) {
  const { AGENT_REGISTRY } = await import('../agents/registry.mjs');
  const create = Object.values(AGENT_REGISTRY).find(agent => agent.phoneConversation)?.phoneConversation;
  if (!create) throw Error('native_adapter_not_connected');
  return create(scope, ctx);
}
