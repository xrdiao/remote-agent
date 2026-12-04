import { UI_AGENT_REGISTRY, ADAPTERS } from '../agents/registry.mjs';
import { unsupportedCapability } from './adapter.mjs';

export { UI_AGENT_REGISTRY as AGENT_REGISTRY, ADAPTERS };

function selectedNative(context) {
  const entry = UI_AGENT_REGISTRY[context.app];
  return entry?.native[context.nativeTransport || (context.codexBackend ? 'backend' : entry.kind)];
}

export function runAdapterMethod(context, name, ...args) {
  const method = ADAPTERS[context.app]?.[name];
  if (typeof method !== 'function') throw unsupportedCapability(context.app, name);
  return method.call(context, ...args);
}

export function nativeCapability(context) {
  const capability = selectedNative(context);
  if (!capability) throw unsupportedCapability(context.app, 'native');
  return capability;
}

export function nativeRoute(context, type) {
  return selectedNative(context)?.routes[type];
}

export function runNativeAction(context, action, ...args) {
  const method = nativeCapability(context).actions[action];
  if (!method) throw unsupportedCapability(context.app, action);
  return method.call(context, ...args);
}

export function runNativeQueue(context, message) {
  const method = nativeCapability(context).queue[message.action];
  if (!method) throw unsupportedCapability(context.app, 'queue');
  return method.call(context, message);
}
