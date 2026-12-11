import { spawnSync } from 'node:child_process';
import { findBin } from './platform.mjs';

export function dependencyInstallCommand(name, platform = process.platform) {
  if (platform === 'darwin') return 'brew install ' + name;
  if (platform === 'win32') return 'winget install --id ' + (name === 'gh' ? 'GitHub.cli' : 'Cloudflare.cloudflared') + ' -e';
  return name === 'gh' ? 'sudo apt update && sudo apt install gh（Debian / Ubuntu）'
    : '按 https://pkg.cloudflare.com/ 添加 Cloudflare 软件源后执行 sudo apt install cloudflared（Debian / Ubuntu）';
}

export function executableReady(name, args = ['--version'], { env, execute = spawnSync } = {}) {
  try {
    return execute(findBin(name), args, { env, stdio: 'ignore', timeout: 5000, windowsHide: true }).status === 0;
  } catch {
    return false;
  }
}

export const unsyncedAddressMessage = '最新地址未同步到 url.json，已登记入口可能暂时无法发现中继。';

export function requireGitHubPublishAuth(options) {
  if (!executableReady('gh', undefined, options))
    throw Error('缺少可用的 GitHub CLI（gh）。' + dependencyInstallCommand('gh') + '。' + unsyncedAddressMessage);
  if (!executableReady('gh', ['auth', 'status', '--hostname', 'github.com'], options))
    throw Error('GitHub CLI 登录检查失败。运行 gh auth login --hostname github.com 并确认登记仓库权限。' + unsyncedAddressMessage);
}
