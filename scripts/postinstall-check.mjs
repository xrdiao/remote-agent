import { dependencyInstallCommand, executableReady } from '../lib/publish-dependencies.mjs';

for (const [name, impact] of [
  ['gh', '固定公网手机入口无法同步 url.json。安装后运行 gh auth login。'],
  ['cloudflared', 'RD 无法启动 Cloudflare 临时公网隧道。'],
]) {
  if (!executableReady(name))
    console.warn(`RD: 缺少可用的 ${name}。${impact} 安装命令：${dependencyInstallCommand(name)}`);
}
