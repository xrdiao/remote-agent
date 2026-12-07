// npm run pair            → open a managed pairing window (3 minutes, desktop approval)
// npm run pair -- --headless [--once-auto] → approve at the terminal
// npm run pair -- --trust-key <P-256 SPKI> --name <name> → issue an entry import code
// npm run pair -- --lan   → requires an HTTPS LAN entry (ordinary HTTP cannot use device keys)
// npm run devices         → list paired devices
// npm run devices remove <id>
import qrcode from 'qrcode-terminal';
import { spawnSync } from 'node:child_process';
import { createPairing, createTrustedEntry, computerId, appBase, listDevices, removeDevice, totpConfig, readState } from '../lib/auth.mjs';
import { publishUrl } from '../server/publish/pages.mjs';
import { DISCOVERY_REPO, PUBLISH_REPO } from '../server/config.mjs';
import { unsyncedAddressMessage } from '../lib/publish-dependencies.mjs';
import { runPairingWindow } from '../lib/pairing-window.mjs';
import { runPairingTerminal } from '../lib/pairing-terminal.mjs';

const [cmd = 'list', arg] = process.argv.slice(2);
const fmt = t => t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '-';

async function pairCommand(args) {
  const temporary = args.includes('--temporary'), lan = args.includes('--lan');
  const once = args.includes('--once-auto');
  const headless = once || args.includes('--headless') || process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  const state = readState();
  const base = lan ? state.localUrl?.replace(/\/?$/, '/') : temporary ? state.relayUrl?.replace(/\/?$/, '/') : appBase();
  if (!base) throw Error('还不知道手机 App 的地址：请先配置固定地址或启动 HTTPS 中继。');
  if (lan && new URL(base).protocol !== 'https:')
    throw Error('普通 HTTP 局域网入口无法完成密钥认证。请使用已配置的 HTTPS 固定入口，或 npm run pair -- --temporary。');
  const value = flag => {
    const next = args[args.indexOf(flag) + 1];
    if (!next || next.startsWith('--')) throw Error(`${flag} 缺少参数`);
    return next;
  };
  if (args.includes('--trust-key')) {
    const publicKey = value('--trust-key');
    const name = args.includes('--name') ? value('--name') : '预置公钥入口';
    const entry = new URL(base);
    const relay = new URL((lan ? state.localUrl : state.relayUrl) || base);
    if ([entry, relay].some(url => url.protocol !== 'https:' || url.username || url.password)
        || relay.pathname !== '/' || relay.search || relay.hash) throw Error('公钥导入需要可访问的 HTTPS 中继地址');
    const id = computerId();
    const { id: device, code } = createTrustedEntry(name, publicKey, entry.origin);
    const encoded = Buffer.from(JSON.stringify({ id, relay: relay.origin, entry: entry.href, code })).toString('base64url');
    console.log(`已登记设备 ${device}（电脑 ${id}）。请在 ${entry.href} 的同一浏览器入口粘贴下方导入码，3 分钟内可兑换一次。`);
    console.log('RA-IMPORT.' + encoded);
    if (totpConfig()) console.log('此电脑已启用二次验证，导入时需要 Authenticator 验证码。');
    return;
  }
  const usesRegistry = !lan && !temporary && Boolean(DISCOVERY_REPO || PUBLISH_REPO);
  if (usesRegistry && (!state.relayUrl || !await publishUrl(state.relayUrl, { syncAppFiles: false, offerPairing: false })))
    throw Error(unsyncedAddressMessage + ' 请先完成地址登记，或使用可访问的 HTTPS 直连入口。');
  const pairing = createPairing(base, { headless, once });
  const { link, pairingCode, minutes, replacing } = pairing;
  const port = process.env.PORT || (state.localUrl && new URL(state.localUrl).port) || 3939;
  const printPairing = () => {
    if (replacing) console.log('\n刚才那条还没过期的配对链接已经作废，只用下面这一条。');
    console.log(`\n用手机扫码或打开下面的链接（${minutes} 分钟内有效）：\n`);
    qrcode.generate(link, { small: true });
    console.log(`\n${link}\n\n手动配对码：${pairingCode}\n${lan ? '局域网入口' : temporary ? '临时入口' : '固定入口'}：${base}\n`);
    if (totpConfig()) console.log('已开启二次验证：配对时还要输入 Authenticator 里的 6 位验证码。\n');
  };
  if (headless) {
    printPairing();
    console.log(once ? '本批次会自动批准第一个入口，然后立即结束。'
      : '请在终端核对手机验证码后批准。按 Ctrl+C 可结束本次配对。');
    const relay = lan ? base : state.relayUrl;
    console.log(`手动配对码可在中继 HTTPS 页面${relay ? ' ' + relay + ' ' : ''}输入。`);
    if (usesRegistry) console.log('也可在固定入口输入完整配对码，地址记录约 1 分钟后生效。');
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
    else if (usesRegistry) console.log('在固定入口输入上面的完整配对码；地址记录约 1 分钟后生效。');
    else console.log('手动配对码可在电脑服务页面输入；固定入口的手动配对需要成功发布地址记录。');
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
