// Shared platform facade; OS rules live in their own implementations.
import os from 'node:os';
import path from 'node:path';
import { platformDriver } from '../server/agents/platform-catalog.mjs';
import * as windowsPlatform from './platform/windows.mjs';
import * as posixPlatform from './platform/posix.mjs';

export const IS_WIN = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';
export const plat = () => IS_MAC ? 'darwin' : IS_WIN ? 'win32' : 'linux';

// The chat's main modifier: Cmd on macOS, Ctrl elsewhere.
export const mod = key => `${IS_MAC ? 'Meta' : 'Ctrl'}+${key}`;

export const normPath = p => String(p ?? '').replace(/\\/g, '/');
const platform = IS_WIN ? windowsPlatform : posixPlatform;
export const windowsFilePath = windowsPlatform.windowsFilePath;
export const posixFilePath = posixPlatform.posixFilePath;
export function localFilePath(value, windows = IS_WIN) {
  return windows ? windowsFilePath(value) : posixFilePath(value);
}
export const pathKey = (p, local = true) => { const n = local ? localFilePath(p) : posixFilePath(p); return local && IS_WIN ? n.toLowerCase() : n; };
export const samePath = (a, b, local = true) => pathKey(a, local) === pathKey(b, local);
export const localFileUri = platform.localFileUri;
export const uriFilePath = platform.uriFilePath;
export const validLocalName = platform.validLocalName;
export const copyAfterReservedRename = platform.copyAfterReservedRename;
export const copyAfterLinkFailure = platform.copyAfterLinkFailure;
export const localDrives = platform.localDrives;
export const winInstallDirs = windowsPlatform.winInstallDirs;
export const launchCommand = platform.launchCommand;
export const pidByPort = platform.pidByPort;
export const projectPathAllowed = platform.projectPathAllowed;
export const projectDrives = platform.projectDrives;
export const projectParent = platform.projectParent;
export const nativeLauncher = platform.nativeLauncher;

export function appUserDir(app) {
  const name = platformDriver(app)?.userDir;
  if (!name) return '';
  if (IS_WIN) return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), name, 'User');
  const prefix = IS_MAC ? 'Library/Application Support' : '.config';
  return path.join(os.homedir(), prefix, name, 'User');
}

export function installDirs(app) {
  return (platformDriver(app)?.installDirs?.[plat()] || [])
    .map(directory => directory.replaceAll('<LOCALAPPDATA>', process.env.LOCALAPPDATA || ''));
}

export function findBin(app, port) { return platform.findBin(app, port, installDirs); }

export function insidePath(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
