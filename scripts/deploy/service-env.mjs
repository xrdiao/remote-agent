#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const session = ['XDG_RUNTIME_DIR', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS'];
const common = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', ...session,
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];
const allowed = {
  relay: new Set([...common, 'HOST', 'PORT', 'CDP_URL', 'CURSOR_CDP_URL', 'CODEX_CDP_URL', 'DEVIN_CDP_URL',
    'OPENCODE_URL', 'CR_PUBLISH_REPO', 'CR_PAGES_BRANCH', 'CR_ALLOWED_ORIGINS', 'CR_TUNNEL_ADDRESS_ONLY',
    'RA_MCP_PUBLIC_URL', 'RA_MCP_TASKS_DIR', 'RA_HUB_ADAPTER_URL', 'RA_CHATGPT_CONFIG',
    'RA_KERNEL_B2', 'RA_KERNEL_SOCKET', 'RA_KERNEL_SHADOW_DIFF_INTERVAL_MS',
    'CODE_BIN', 'CODEX_BIN', 'CURSOR_BIN', 'DEVIN_BIN', 'CODEX_HOME', 'CODEX_APP_SERVER_PROXY', 'VSCODE_EXTENSIONS',
    'RA_CLAUDE_BIN', 'CLAUDE_BIN', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_PROCESS_WRAPPER', 'RA_AGY_BIN', 'RA_AGY_DESKTOP_BIN', 'RA_AGY_DESKTOP_SOCKET', 'RA_CURSOR_BIN', 'RA_DEVIN_BIN',
    'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']),
  opencode: new Set([...common, 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
    'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_SERVER_USERNAME', 'OPENCODE_SERVER_PASSWORD']),
};

export function serviceLaunch(kind, config, args = [], parent = process.env) {
  if (!Object.hasOwn(allowed, kind) || !config || typeof config !== 'object' || Array.isArray(config))
    throw Error('invalid service configuration');
  const { username, homedir, shell } = os.userInfo();
  const env = { HOME: homedir, USER: username, LOGNAME: username, SHELL: shell,
    LANG: 'C.UTF-8', PATH: [path.dirname(process.execPath), path.join(homedir, '.local/bin'), '/usr/local/bin', '/usr/bin', '/bin'].join(':') };
  for (const key of session) if (parent[key]) env[key] = parent[key];
  const values = config.environment ?? {};
  if (typeof values !== 'object' || Array.isArray(values)) throw Error('invalid environment object');
  for (const [key, value] of Object.entries(values)) {
    if (!allowed[kind].has(key) || typeof value !== 'string' || value.includes('\0'))
      throw Error('disallowed service environment name or value: ' + key);
    env[key] = value;
  }
  if (kind === 'relay') {
    if (args.some(arg => arg !== '--tunnel') || args.length > 1 || Object.hasOwn(config, 'executable') || Object.hasOwn(config, 'port'))
      throw Error('invalid relay launch configuration');
    return { executable: process.execPath, argv: [process.execPath, 'server/index.mjs', ...args],
      env: { HOST: '127.0.0.1', PORT: '3939', ...env } };
  }
  const { executable, port = 4096 } = config;
  if (typeof executable !== 'string' || !path.isAbsolute(executable) || executable.includes('\0') || args.length
      || !Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw Error('OpenCode requires an absolute executable and a valid port');
  return { executable, argv: [executable, 'serve', '--hostname', '127.0.0.1', '--port', String(port)], env };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [, , kind, file, ...args] = process.argv;
    const { executable, argv, env } = serviceLaunch(kind, JSON.parse(fs.readFileSync(file, 'utf8')), args);
    process.execve(executable, argv, env);
  } catch (error) {
    console.error('remote-agent service startup failed:', error.code || error.message);
    process.exitCode = 1;
  }
}
