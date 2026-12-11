import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BrowserDevTools } from '../../browser-protocol.mjs';
import { Browser, Unavailable, Unsupported } from '../browser.mjs';
import { attr, by } from '../context.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const withoutLastSeen = rows => rows.map(({ lastSeen, ...row }) => row).sort((a, b) => a.id.localeCompare(b.id));

function statuses(browser, origin) {
  const rows = [], previous = browser.cdp.handlers.get('Network.responseReceived');
  browser.cdp.on('Network.responseReceived', event => {
    previous?.(event);
    const url = new URL(event.response.url);
    if (url.origin === origin && /^\/api\/(approval\/|enrollment\/(?:request|status)$)/.test(url.pathname))
      rows.push({ route: url.pathname, status: event.response.status, at: Date.now() });
  });
  return rows;
}

async function open(chrome, c, context) {
  const { targetId } = await chrome.send('Target.createTarget', { url: 'about:blank', browserContextId: context });
  return Browser.connect(c.options.registryConfig.browser.port, targetId, c.directory, c.options.timeout);
}

export default [
  { id: 'connection.pairing-qr-denial-expiry', title: '真实机主二维码相册识别、精确拒绝和自然过期',
    refs: ['F02', 'F21'], mode: 'write', async run(c) {
      const { b, options } = c;
      const { DATA_DIR, createPairing, consumePairing, readState } = await import('../../../lib/auth.mjs');
      if (!b.mobile || options.appUrl !== 'http://127.0.0.1:3939/' || options.registryConfig.relay.dataDir !== DATA_DIR
          || options.targets?.connection?.pairingNegative !== true)
        throw new Unavailable('需要正式专用配对 Worker、明确 connection.pairingNegative 授权和可独立使用的机主配对窗口');
      const state = await b.read("(async()=>{const r=await api('/api/me');const me=await r.json();return {http:r.status,paired:me.paired,totp:me.totp,computer:me.id}})()");
      c.check(state.http === 200 && state.paired && state.computer === c.computer, '专用机主浏览器保留原签名身份');
      if (state.totp) throw new Unavailable('现有中继要求 2FA，请使用独立 2FA 流程');
      const batchFile = path.join(DATA_DIR, 'pairing.json');
      const existing = await fs.readFile(batchFile, 'utf8').then(JSON.parse, error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (existing?.expires > Date.now()) throw new Unavailable('已有未过期的机主配对窗口');
      const list = async () => withoutLastSeen(JSON.parse(await fs.readFile(path.join(DATA_DIR, 'devices.json'), 'utf8')));
      const initial = digest(JSON.stringify(await list()));
      const port = options.registryConfig.browser.port, origin = new URL(options.appUrl).origin;
      const browser = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) })).json();
      const chrome = new BrowserDevTools(browser.webSocketDebuggerUrl);
      await chrome.connect();
      let batch, owner, guest, qr, expiredTab;
      const contexts = [];
      const isolated = async () => {
        const { browserContextId } = await chrome.send('Target.createBrowserContext');
        contexts.push(browserContextId);
        return open(chrome, c, browserContextId);
      };
      try {
        owner = await isolated(); guest = await isolated();
        const active = await fs.readFile(batchFile, 'utf8').then(value => JSON.parse(value).expires > Date.now(), error => {
          if (error.code === 'ENOENT') return false;
          throw error;
        });
        if (active) throw new Unavailable('打开临时页期间已有其他机主创建配对窗口');
        batch = createPairing(options.appUrl);
        const localPort = process.env.PORT || new URL(readState().localUrl).port;
        const ownerPage = new URL('approve.html', 'http://127.0.0.1:' + localPort);
        const ownerHttp = statuses(owner, ownerPage.origin), guestHttp = statuses(guest, origin);
        ownerPage.hash = batch.approval;
        try { await owner.cdp.send('Page.navigate', { url: ownerPage.href }); }
        catch { throw Error('机主授权窗口导航失败'); }
        await owner.wait("document.querySelector('#qr')?.width===document.querySelector('#qr')?.height&&document.querySelector('#enrollmentLink')?.value", '真实机主授权页生成二维码');
        c.equal(await owner.read("document.querySelector('#enrollmentLink').value"), batch.link, '二维码页面显示本轮登记链接');
        c.check(ownerHttp.some(r => r.route === '/api/approval/info' && r.status === 200), '得到同一机主窗口的真实授权信息');
        const bytes = await owner.read("document.querySelector('#qr').toDataURL('image/png').split(',')[1]");
        qr = path.join(c.directory, 'pairing-qr-private.png');
        await fs.writeFile(qr, Buffer.from(bytes, 'base64'), { mode: 0o600, flag: 'wx' });
        await guest.cdp.send('Page.bringToFront');
        await guest.cdp.send('Page.navigate', { url: options.appUrl });
        await guest.phoneViewport();
        await guest.wait("document.querySelector('#gate.open #gateScan:not([hidden])')", '临时浏览器原生扫码入口');
        if (!await guest.has('#gateScan')) throw new Unsupported('浏览器入口没有二维码识别');
        await guest.click('#gateScan', { settle: false });
        await guest.wait("!document.querySelector('#scanner').hidden", '扫码面板提供相册识别');
        // Select the real rendered QR through the native file input. The QR locates the relay. The applicant still needs owner approval.
        await guest.files('#scannerFile', [qr]);
        const request = await guest.wait("pending?.requestId&&document.querySelector('#gateCode:not([hidden])')?{id:pending.requestId,code:document.querySelector('#gateCode').textContent}:null", '相册解码发起真实配对请求');
        await fs.unlink(qr); qr = null;
        c.check(guestHttp.some(r => r.route === '/api/enrollment/request' && r.status === 202), '同一二维码对应待机主核对的真实配对回执');
        const denial = `#requests .deny${by('data-request', request.id)}`;
        await owner.cdp.send('Page.bringToFront');
        const code = await owner.wait(`document.querySelector(${attr(denial)})?.closest('article')?.querySelector('.code').textContent`, '机主精确选中本轮请求');
        c.equal(code, request.code, '机主拒绝的仅为相册提交的本轮请求');
        await owner.click(denial);
        await guest.cdp.send('Page.bringToFront');
        await guest.wait("!pending&&!authed&&loadComputers().length===0&&/拒绝|denied/i.test(document.querySelector('#gateMsg').textContent)", '临时页实际收到拒绝且未配对');
        c.check(ownerHttp.some(r => r.route === '/api/approval/decide' && r.status === 200), '真实机主拒绝回执成功');
        await owner.wait(`Date.now()>=${batch.expires}&&document.querySelector('#close').disabled&&!sessionStorage.getItem('ra-approval')`,
          '真实机主三分钟期限结束', Math.max(c.options.timeout, batch.expires - Date.now() + 12000));
        c.check(Date.now() >= batch.expires, '服务器原配对期限自然到达');
        expiredTab = await isolated();
        const expiredHttp = statuses(expiredTab, origin);
        await expiredTab.cdp.send('Page.bringToFront');
        await expiredTab.cdp.send('Page.navigate', { url: options.appUrl });
        await expiredTab.wait("!document.querySelector('#gateEntry').hidden&&document.querySelector('#gateInput').placeholder", '过期验证临时页打开');
        await expiredTab.fill('#gateInput', batch.link);
        await expiredTab.click('#gateBtn', { settle: false });
        const reply = await expiredTab.wait(() => expiredHttp.find(row => row.route === '/api/enrollment/request'), '只提交一次旧登记链接的真实响应');
        c.equal(reply.status, 401, '过期登记链接无法开始新的配对');
        await expiredTab.wait("!pending&&!authed&&loadComputers().length===0", '过期上下文仍无配对身份');
        return { requestId: request.id, qrSource: 'actual-owner-canvas-to-album', deniedHttp: 200,
          expiresAt: batch.expires, expiredHttp: reply.status, attemptsAfterExpiry: expiredHttp.filter(r => r.route === '/api/enrollment/request').length };
      } finally {
        try {
          if (qr) await fs.rm(qr, { force: true });
          if (batch) consumePairing(batch.approval);
          for (const target of [expiredTab, guest, owner]) target?.close();
          for (const context of contexts.reverse()) await chrome.send('Target.disposeBrowserContext', { browserContextId: context });
          await b.cdp.send('Page.bringToFront');
        } finally {
          chrome.close();
          c.equal(digest(JSON.stringify(await list())), initial, '真实拒绝与过期没有改变任何配对记录（不含 lastSeen）');
        }
      }
    } },
];
