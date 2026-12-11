// npm run pair            → open a managed pairing window (3 minutes, desktop approval)
// npm run pair -- --headless [--once] → approve at the terminal
// npm run pair -- --trust-key <P-256 SPKI> → limit the request to that entry key
// npm run pair -- --lan   → requires an HTTPS LAN entry (ordinary HTTP cannot use device keys)
// npm run devices         → list paired devices
// npm run devices remove <id>
import qrcode from 'qrcode-terminal';
import { spawnSync } from 'node:child_process';
import { createPairing, appBase, listDevices, removeDevice, totpConfig, readState } from '../lib/auth.mjs';
import { runPairingWindow } from '../lib/pairing-window.mjs';
import { runPairingTerminal } from '../lib/pairing-terminal.mjs';

const [cmd = 'list', arg] = process.argv.slice(2);
const fmt = t => t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '-';

async function pairCommand(args) {
  const temporary = args.includes('--temporary'), lan = args.includes('--lan');
  if (args.includes('--once-auto')) throw Error('请使用 --headless --once 并核对申请后批准');
  const once = args.includes('--once');
  const headless = once || args.includes('--headless') || process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  const state = readState();
  const port = process.env.PORT || (state.localUrl && new URL(state.localUrl).port) || 3939;
  const base = lan ? state.localUrl?.replace(/\/?$/, '/') : temporary ? state.relayUrl?.replace(/\/?$/, '/')
    : state.relayUrl ? appBase() : `http://127.0.0.1:${port}/`;
  if (!base) throw Error('请先启动可访问的登记入口。');
  if (lan && new URL(base).protocol !== 'https:')
    throw Error('普通 HTTP 局域网入口无法完成密钥认证。请使用已配置的 HTTPS 固定入口，或 npm run pair -- --temporary。');
  const value = flag => {
    const next = args[args.indexOf(flag) + 1];
    if (!next || next.startsWith('--')) throw Error(`${flag} 缺少参数`);
    return next;
  };
  const publicKey = args.includes('--trust-key') ? value('--trust-key') : undefined;
  const pairing = createPairing(base, { headless, once, publicKey, relay: lan ? base : state.relayUrl });
  const { link, minutes, replacing } = pairing;
  const printPairing = () => {
    if (replacing) console.log('\n上一个登记窗口的待批准申请已失效。');
    console.log(`\n扫码或打开下面的入口，请在 ${minutes} 分钟内申请：\n`);
    qrcode.generate(link, { small: true });
    console.log(`\n${link}\n${lan ? '局域网入口' : temporary ? '临时入口' : '固定入口'}：${base}\n`);
    if (totpConfig()) console.log('已开启二次验证：配对时还要输入 Authenticator 里的 6 位验证码。\n');
  };
  if (headless) {
    printPairing();
    console.log('请在终端核对手机或 OAuth 请求的核对码后批准。按 Ctrl+C 可结束本次配对。');
    await runPairingTerminal(pairing, port, { once });
    console.log('本次配对已结束，已批准的入口仍可连接。');
    return;
  }
  const windowDone = runPairingWindow(pairing, port).catch(error => { console.error(error.message); process.exitCode = 1; });
  {
    printPairing();
    console.log('电脑配对窗口已启动：核对手机验证码后点「允许连接」。Ctrl+C、关闭窗口或倒计时结束，仅停止本次配对。\n');
    if (process.platform === 'win32' && args.includes('--copy-link')) {
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -Value $input'],
        { input: link, encoding: 'utf8', windowsHide: true });
      if (result.status === 0) console.log('配对链接已复制到剪贴板。');
    }
    if (temporary) console.log('本次使用临时隧道地址，不发布固定入口记录；隧道地址变化后请重新获取配对链接。');
    console.log('安卓 App：在 App 里点「扫码配对」，也可以粘贴配对链接，或用浏览器打开链接后点「在 App 中打开」。');
  }
  await windowDone;
  console.log('本次配对已结束，已批准的入口仍可连接。');
}

if (cmd === 'pair') {
  try { await pairCommand(process.argv.slice(3)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
} else if (cmd === 'remove') {
  if (!arg) { console.log('用法：npm run devices remove <设备ID>'); process.exit(1); }
  console.log(removeDevice(arg) ? `已移除设备 ${arg}，它会立即断开` : `没有找到设备 ${arg}`);
} else {
  const list = listDevices();
  if (!list.length) console.log('还没有配对的设备。运行 npm run pair 添加。');
  for (const d of list) console.log(`${d.id}  ${d.name.padEnd(24)}  配对于 ${fmt(d.created)}  最近使用 ${fmt(d.lastSeen)}`);
  if (list.length) console.log('\n移除设备：npm run devices remove <设备ID>');
}
