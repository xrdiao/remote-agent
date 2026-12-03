import { fusionProviders, UI_AGENT_REGISTRY } from '../agents/registry.mjs';

export { NativeAgentProvider } from './providers/window.mjs';
export { backgroundCodex } from '../drivers/codex/fusion/app-server.mjs';

export const registerNativeAgentProvider = (provider, kind) => fusionProviders.register(provider, kind);
export const nativeAgentProvider = app => fusionProviders.requireProvider(app);
export const nativeAgentProviders = () => fusionProviders.list();

export function fusionProviderFor(context, adapterRegistry, providers = fusionProviders) {
  const provider = providers.forContext(context);
  if (adapterRegistry && adapterRegistry !== UI_AGENT_REGISTRY
      && !adapterRegistry[provider.app]?.native?.[provider.kind])
    throw new Error('未登记 Fusion 原生传输');
  return provider;
}
