import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export function runContractChild(args, { env = process.env, ...options } = {}) {
  // Windows may retain native SQLite statement handles until the test
  // process exits, even after the JS store has been closed.
  const root = process.platform === 'win32' ? mkdtempSync(path.join(tmpdir(), 'ra-contract-run-')) : undefined;
  try {
    const child = spawnSync(process.execPath, args, { ...options,
      env: root ? { ...env, RA_CONTRACT_PARENT_TEMP: root } : env });
    if (child.error) throw child.error;
    return child;
  } finally {
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}
