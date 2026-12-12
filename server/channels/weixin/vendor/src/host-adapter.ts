import path from 'node:path';
export function normalizeAccountId(id?: string) { return (id || 'default').trim().toLowerCase().replace(/[^a-z0-9_-]+/g,'-'); }
export async function mutateConfigFile() { throw new Error('No OpenClaw gateway in standalone POC'); }
export function resolvePreferredOpenClawTmpDir() { return path.join(process.env.OPENCLAW_STATE_DIR!, 'logs'); }
