import { nativeJson } from './native.mjs';

export function evaluateAccess(principal, target, required, source) {
  return nativeJson('policyJson', principal, target, required, source);
}

export function accessView(principal, target, source) {
  const blocked_reason = evaluateAccess(principal, target, 'control', source);
  return {
    effective_access: !blocked_reason ? 'control'
      : evaluateAccess(principal, target, 'read', source) ? 'none' : 'read',
    ...(blocked_reason && { blocked_reason }),
  };
}
