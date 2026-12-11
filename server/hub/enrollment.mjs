import { createHash } from 'node:crypto';
// Node client-side PKCE only. The enrollment lifecycle is owned by ra-hub.
export const hubPkceChallenge = verifier => createHash('sha256').update(verifier).digest('base64url');
export const validPkceVerifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(value);
