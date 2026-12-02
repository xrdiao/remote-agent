import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export const CLAUDE_SDK_VERSION = '0.3.334';
const packageName = '@anthropic-ai/claude-agent-sdk';

export function createSdkLoader(resolve = () => import.meta.resolve(packageName)) {
  let pending;
  return () => pending ??= (async () => {
    let entry;
    try { entry = resolve(); }
    catch (error) {
      if (error.code === 'ERR_MODULE_NOT_FOUND') return { reason: 'claude_sdk_missing' };
      throw error;
    }
    const metadata = JSON.parse(await readFile(new URL('./package.json', entry), 'utf8'));
    if (metadata.name !== packageName || metadata.version !== CLAUDE_SDK_VERSION)
      return { version: metadata.version, reason: 'claude_sdk_version_unverified' };
    const sdk = await import(entry);
    if (!['query', 'listSessions', 'getSessionInfo', 'getSessionMessages'].every(name => typeof sdk[name] === 'function'))
      return { version: metadata.version, reason: 'claude_sdk_api_unavailable' };
    return { sdk, entry, version: metadata.version, bundledCliVersion: metadata.claudeCodeVersion };
  })().catch(() => ({ reason: 'claude_sdk_load_failed' }));
}

export async function cliOption({ entry }) {
  const executable = process.env.CLAUDE_BIN;
  if (executable) {
    if (!path.isAbsolute(executable)) return { reason: 'claude_cli_path_invalid' };
    try { await access(executable, constants.X_OK); }
    catch { return { reason: 'claude_cli_unavailable' }; }
    return { pathToClaudeCodeExecutable: executable };
  }
  const resolve = createRequire(entry).resolve;
  const platform = `${process.platform}-${process.arch}`;
  const variants = process.platform === 'linux' ? [platform, platform + '-musl'] : [platform];
  const binary = process.platform === 'win32' ? 'claude.exe' : 'claude';
  for (const variant of variants) {
    try {
      await access(resolve(`${packageName}-${variant}/${binary}`), constants.X_OK);
      return {};
    } catch { /* The pinned SDK tries its platform binary variants at query(). */ }
  }
  return { reason: 'claude_cli_unavailable' };
}

export const loadClaudeSdk = createSdkLoader();
