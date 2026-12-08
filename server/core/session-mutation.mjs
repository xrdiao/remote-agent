import { AsyncLocalStorage } from 'node:async_hooks';
import { nativeWriterKey } from '../session/identity.mjs';

const claims = new Map();
const context = new AsyncLocalStorage();

export function isCurrentMcpMutation(binding) {
  const claim = context.getStore();
  return claim?.source === 'mcp' && claim.key === nativeWriterKey(binding) && claims.get(claim.key) === claim;
}

// The claim covers native preflight and the single write, including its initial
// acknowledgement. Independent conversations and read-only observers remain
// independent. Queued intents acquire at promotion, after choosing a session.
export async function withSessionMutation(binding, source, action) {
  const key = nativeWriterKey(binding);
  if (!key) return action();
  if (claims.has(key)) throw Object.assign(new Error('native_session_claimed'), {
    code: 'native_session_claimed', outcomeUnknown: false,
  });
  const claim = { key, source };
  claims.set(key, claim);
  try { return await context.run(claim, action); }
  finally { claims.delete(key); }
}

export function isSessionMutationMessage(message) {
  if (message.t === 'send') return message.submit !== false;
  if (message.t === 'queue') return message.action !== 'read';
  return ['stop', 'click', 'question', 'codexRequest', 'opencodeQuestion'].includes(message.t);
}
