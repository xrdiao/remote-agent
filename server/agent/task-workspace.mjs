import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import path from 'node:path';
import { CONFIG } from '../config.mjs';
import { insidePath } from '../../lib/platform.mjs';

const testRoot = process.env.RA_MCP_TEST_ROOT;
// Caller-specific OAuth and pairing restrictions still apply.
const configuredRoot = CONFIG.mcp?.workspaceRoot;
export const workspaceRestricted = Boolean(testRoot) || configuredRoot !== undefined;
const requestWorkspace = new AsyncLocalStorage();
export const peerWorkspaceScope = () => requestWorkspace.getStore();
export const workspaceIsRestricted = () => workspaceRestricted || Boolean(requestWorkspace.getStore());

export function configuredWorkspace(errorCode = 'root_unavailable') {
  if (!testRoot && configuredRoot !== undefined &&
      (typeof configuredRoot !== 'string' || !path.isAbsolute(configuredRoot))) throw Error(errorCode);
  const root = fs.realpathSync(testRoot || configuredRoot || os.homedir());
  if (!fs.statSync(root).isDirectory()) throw Error(errorCode);
  return root;
}

export function workspaceRoot(errorCode = 'root_unavailable') {
  return requestWorkspace.getStore() || configuredWorkspace(errorCode);
}

export function peerWorkspaceRoot(value) {
  if (value === undefined && workspaceRestricted) return configuredWorkspace();
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw Error('root_unavailable');
  const root = fs.realpathSync(value);
  if (!fs.statSync(root).isDirectory() || workspaceRestricted && !insidePath(configuredWorkspace(), root))
    throw Error('workspace_escape');
  return root;
}

export const withPeerWorkspace = (root, operation) => requestWorkspace.run(root, operation);

export function workspaceAllowsSession(row) {
  if (!workspaceIsRestricted()) return true;
  try { return Boolean(row.workspace) && insidePath(workspaceRoot(), fs.realpathSync(row.workspace)); }
  catch { return false; }
}
