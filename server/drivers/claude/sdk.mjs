import { closeClaudeQuery, nativeClaudeQuery } from './sdk-query.mjs';
import { createHostedClaudeSdk } from './sdk-host-client.mjs';
import { timing } from '../../task-timing.mjs';
import { access, lstat, readFile, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { nativeVersion } from '../compatibility.mjs';
import { authenticationMessage } from './protocol.mjs';
import { fileURLToPath } from 'node:url';

const packageName = '@anthropic-ai/claude-agent-sdk';
const sessionApis = ['query', 'listSessions', 'getSessionInfo', 'getSessionMessages'];

export function createSdkLoader(resolve = () => import.meta.resolve(packageName)) {
  let pending;
  return () => pending ??= (async () => {
    let entry;
    try { entry = resolve(); }
    catch (error) {
      if (error.code === 'ERR_MODULE_NOT_FOUND') return { reason: 'claude_sdk_missing' };
      throw error;
    }
    let directory = path.dirname(fileURLToPath(entry));
    let metadata;
    while (true) {
      metadata = await readFile(path.join(directory, 'package.json'), 'utf8').then(JSON.parse).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (metadata?.name) break;
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    if (metadata?.name !== packageName) return { reason: 'claude_sdk_version_unverified' };
    const sdk = await import(entry);
    const missingApis = sessionApis.filter(name => typeof sdk[name] !== 'function');
    if (missingApis.length)
      return { version: metadata.version, bundledCliVersion: metadata.claudeCodeVersion,
        missingApis, reason: 'claude_sdk_api_unavailable' };
    return { sdk, entry, version: metadata.version, bundledCliVersion: metadata.claudeCodeVersion };
  })().catch(() => ({ reason: 'claude_sdk_load_failed' }));
}

export function openClaudeMetadataQuery({ sdk, executable }, options) {
  const idle = Promise.withResolvers();
  const query = nativeClaudeQuery(sdk, { prompt: (async function* () { await idle.promise; })(), options: {
    pathToClaudeCodeExecutable: executable.pathToClaudeCodeExecutable, persistSession: false, strictMcpConfig: true,
    settings: { disableAllHooks: true }, permissionMode: 'default',
    canUseTool: async () => ({ behavior: 'deny', message: 'Metadata only' }), ...options,
  } });
  return { query, close() {
    idle.resolve();
    closeClaudeQuery(query);
  } };
}

async function executable(file) {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, constants.X_OK);
    return true;
  } catch { return false; }
}

export async function cliOption({ entry }, { env = process.env, home = homedir(), platform = process.platform,
  arch = process.arch, resolve = createRequire(entry).resolve } = {}) {
  const selected = env.RA_CLAUDE_BIN ?? env.CLAUDE_BIN;
  if (selected !== undefined) {
    if (!path.isAbsolute(selected) || platform === 'win32' && /\.(cmd|bat)$/i.test(selected))
      return { protected: true, reason: 'claude_cli_path_invalid' };
    return await executable(selected) ? { pathToClaudeCodeExecutable: selected, protected: true }
      : { protected: true, reason: 'claude_cli_unavailable' };
  }
  // This native policy wraps Claude's children, not the initial process.
  // Require the caller's protected entry before starting that process.
  if (env.CLAUDE_CODE_PROCESS_WRAPPER !== undefined)
    return { protected: true, reason: 'claude_cli_path_invalid' };

  const binary = platform === 'win32' ? 'claude.exe' : 'claude';
  const directories = new Set([...(env.PATH || '').split(path.delimiter), path.join(home, '.local', 'bin')]);
  if (platform === 'win32' && env.LOCALAPPDATA && path.isAbsolute(env.LOCALAPPDATA))
    directories.add(path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
  for (const directory of directories) {
    if (!path.isAbsolute(directory)) continue;
    const file = path.join(directory, binary);
    try { await lstat(file); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      return { reason: 'claude_cli_unavailable' };
    }
    // A discovered launcher may enforce policy. Do not skip an unusable one.
    return await executable(file) ? { pathToClaudeCodeExecutable: file } : { reason: 'claude_cli_unavailable' };
  }

  const variant = `${platform}-${arch}`;
  for (const target of platform === 'linux' ? [variant, variant + '-musl'] : [variant]) {
    let file;
    try { file = resolve(`${packageName}-${target}/${binary}`); }
    catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') return { reason: 'claude_cli_unavailable' };
      continue;
    }
    if (await executable(file)) return { pathToClaudeCodeExecutable: file };
  }
  return { reason: 'claude_cli_unavailable' };
}

export function readClaudeAgents(executable, cwd) {
  if (!executable) return Promise.resolve({ state: 'unknown' });
  return new Promise(resolve => {
    const child = execFile(executable, ['agents', '--json'], {
      cwd, timeout: timing('claude_cli_probe'), maxBuffer: 1024 * 1024, windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        // A launcher or policy failure does not authorize a different route.
        const unsupported = Number.isInteger(error.code) && !error.killed
          && /^(?:error:\s*)?(?:unknown|unrecognized) (?:command|option)[ :]+['"]?(?:agents|--json)['"]?$/i.test(stderr.trim());
        resolve({ state: unsupported ? 'unsupported' : 'unknown' });
        return;
      }
      try {
        const rows = JSON.parse(stdout);
        if (Array.isArray(rows) && rows.every(row => typeof row?.cwd === 'string' && path.isAbsolute(row.cwd)
            && (row.kind === 'interactive' || row.kind === 'background'))) {
          resolve({ state: 'ready', rows });
          return;
        }
      } catch { /* An incomplete native response is not an empty runtime. */ }
      resolve({ state: 'unknown' });
    });
    child.stdin?.end();
  });
}

export function readClaudeCliVersion(executable) {
  return new Promise(resolve => {
    const child = execFile(executable, ['--version'], {
      timeout: timing('claude_cli_probe'), maxBuffer: 64 * 1024, windowsHide: true,
    }, (error, stdout) => resolve(error ? null : nativeVersion(stdout.trim().split(/\s+/, 1)[0])));
    child.stdin?.end();
  });
}

export function readClaudeAuthStatus(executable) {
  if (!executable) return Promise.resolve({ state: 'unknown' });
  return new Promise(resolve => {
    const child = execFile(executable, ['auth', 'status'], {
      timeout: timing('claude_cli_probe'), maxBuffer: 256 * 1024, windowsHide: true,
    }, (error, stdout, stderr) => {
      try {
        const status = JSON.parse(stdout);
        if ((!error || error.code === 1) && typeof status?.loggedIn === 'boolean') {
          resolve(status.loggedIn ? { state: 'ready' }
            : { state: 'unavailable', error: authenticationMessage({ message: stderr }) || 'Not logged in · Please run /login' });
          return;
        }
      } catch { /* Only an explicit native status or error establishes unavailability. */ }
      const auth = authenticationMessage({ message: stderr });
      resolve(auth ? { state: 'unavailable', error: auth } : { state: 'unknown' });
    });
    child.stdin?.end();
  });
}

export async function claudeProfileReason() {
  const root = process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude');
  if (!path.isAbsolute(root)) return 'claude_profile_path_invalid';
  // The SDK and native owner probe enumerate the child directories.
  // The profile root only needs to allow traversal to those known paths.
  for (const directory of [root, path.join(root, 'projects'), path.join(root, 'sessions')]) {
    let info;
    try {
      info = await stat(directory);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      return 'claude_profile_unavailable';
    }
    if (!info.isDirectory()) return 'claude_profile_unavailable';
    try { await access(directory, directory === root ? constants.X_OK : constants.R_OK | constants.X_OK); }
    catch { return 'claude_profile_unavailable'; }
  }
}

export const loadClaudeSdk = createHostedClaudeSdk();
