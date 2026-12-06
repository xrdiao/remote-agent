import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG } from '../config.mjs';
import { IS_WIN, insidePath } from '../../lib/platform.mjs';

const testRoot = process.env.RA_MCP_TEST_ROOT;
// Existing Windows task-workspace setting. Caller-specific OAuth and pairing restrictions still apply.
const configuredRoot = IS_WIN ? CONFIG.mcp?.workspaceRoot : undefined;
export const workspaceRestricted = Boolean(testRoot) || configuredRoot !== undefined;

export function workspaceRoot(errorCode = 'root_unavailable') {
  if (!testRoot && configuredRoot !== undefined &&
      (typeof configuredRoot !== 'string' || !path.isAbsolute(configuredRoot))) throw Error(errorCode);
  const root = fs.realpathSync(testRoot || configuredRoot || os.homedir());
  if (!fs.statSync(root).isDirectory()) throw Error(errorCode);
  return root;
}

export function workspaceAllowsSession(row) {
  if (!workspaceRestricted) return true;
  try { return Boolean(row.workspace) && insidePath(workspaceRoot(), fs.realpathSync(row.workspace)); }
  catch { return false; }
}
