import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserDevTools } from '../browser-protocol.mjs';
import { Browser, Unavailable } from './browser.mjs';

const deviceState = `(async () => {
  const response = await api('/api/me'), { paired, device, id, totp, needTotp } = await response.json();
  return { http: response.status, paired, device, computer: id, totp, needTotp,
    connected: authed && ws?.readyState === WebSocket.OPEN, version: APP_VERSION };
})()`;

function ownerBatch(c, action, credential = '') {
  const { appUrl, relay } = c.options.registryConfig;
  const auth = new URL('../../lib/auth.mjs', import.meta.url).href;
  const script = `import fs from 'node:fs';
    import path from 'node:path';
    import { createPairing, consumePairing, DATA_DIR } from ${JSON.stringify(auth)};
    if (process.argv[1] === 'close') {
      process.stdout.write(JSON.stringify(consumePairing(fs.readFileSync(0, 'utf8'))));
    } else {
      const file = path.join(DATA_DIR, 'pairing.json');
      if (fs.existsSync(file)) {
        const batch = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (batch.expires > Date.now()) process.exit(2);
      }
      process.stdout.write(JSON.stringify(createPairing(process.argv[2])));
    }`;
  try {
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, action, appUrl],
      { env: { ...process.env, HOME: path.dirname(relay.dataDir) }, input: credential, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }));
  } catch (error) {
    if (action === 'create' && error.status === 2) throw new Unavailable('已有机主配对窗口，本轮等待原批次结束');
    throw new Error('本轮机主配对批次操作失败');
  }
}

async function openPage(chrome, c, browserContextId) {
  const { targetId } = await chrome.send('Target.createTarget', { url: 'about:blank', browserContextId });
  try {
    return { targetId, browser: await Browser.connect(c.options.registryConfig.browser.port, targetId, c.directory, c.options.timeout) };
  } catch (error) {
    await chrome.send('Target.closeTarget', { targetId });
    throw error;
  }
}

function watchStatuses(browser, evidence, origin, paths, source) {
  const event = 'Network.responseReceived';
  const previous = browser.cdp.handlers.get(event);
  browser.cdp.on(event, params => {
    previous?.(params);
    const { response } = params;
    const url = new URL(response.url);
    if (url.origin === origin && paths.includes(url.pathname))
      evidence.http.push({ at: new Date().toISOString(), path: url.pathname, status: response.status, ...(source && { source }) });
  });
  return () => previous ? browser.cdp.on(event, previous) : browser.cdp.handlers.delete(event);
}

const httpStatuses = (evidence, route, source) => evidence.http
  .filter(row => row.path === route && (!source || row.source === source)).map(row => row.status);

async function pendingGuest(guest, ownership) {
  const request = await guest.wait(`(() => {
    const code = document.getElementById('gateCode');
    return code && !code.hidden && pending?.requestId && { id: pending.requestId, code: code.textContent };
  })()`, '新设备收到机主确认验证码');
  ownership.keyHash = await guest.read(`(async () => {
    const { publicKey } = await entryKeyPromise;
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(publicKey));
    return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  })()`);
  return request;
}

async function waitPaired(guest) {
  return guest.wait(async () => {
    if (!await guest.read('ws?.readyState === 1 && authed')) return null;
    const state = await guest.read(deviceState);
    return state.connected && state.paired && state.device ? state : null;
  }, '机主允许后临时设备签名认证和 WebSocket 建立');
}

async function captureOwnerStatus(browser, directory) {
  const clip = await browser.read(`(() => {
    const { x, y, width, height } = document.querySelector('#status').getBoundingClientRect();
    return { x, y, width, height, scale: 1 };
  })()`);
  const { data } = await browser.cdp.send('Page.captureScreenshot', { format: 'png', clip });
  const name = 'owner-pairing-status.png';
  await fs.writeFile(path.join(directory, name), Buffer.from(data, 'base64'), { mode: 0o600 });
  return name;
}

async function pairBrowser(c, chrome, guest, evidence, record, ownership, secondFactor) {
  const appUrl = c.options.registryConfig.appUrl, origin = new URL(appUrl).origin;
  const batch = ownerBatch(c, 'create');
  let approval;
  try {
    approval = await openPage(chrome, c);
    const owner = approval.browser;
    watchStatuses(owner, evidence, origin, ['/api/approval/decide', '/api/approval/close']);
    const ownerUrl = new URL('approve.html', appUrl);
    ownerUrl.hash = batch.approval;
    try { await owner.cdp.send('Page.navigate', { url: ownerUrl.href }); }
    catch { throw new Error('机主配对页面导航失败'); }
    const code = await owner.wait("document.getElementById('pairingCode')?.value", '机主窗口显示配对码');
    c.check(code === batch.pairingCode, '机主页面显示本轮配对码');
    await guest.cdp.send('Page.bringToFront');
    await guest.cdp.send('Page.navigate', { url: appUrl });
    await guest.wait("document.getElementById('gateInput')?.placeholder && !document.getElementById('gateEntry').hidden", '新浏览器显示配对入口');
    await guest.phoneViewport();
    await guest.fill('#gateInput', code);
    await guest.click('#gateBtn', { settle: false });

    if (secondFactor) {
      await guest.wait(() => httpStatuses(evidence, '/api/pair').length, '收到首次未附验证码的配对回执');
      c.equal(httpStatuses(evidence, '/api/pair').join(','), '401', '已启用的 2FA 拒绝未附验证码的申请');
      await guest.wait(`document.querySelector('#gate.open #gateInput.code:not([hidden])')?.placeholder === '000000'
        && !authed && !pending?.requestId`, '真实 Authenticator 验证界面');
      c.check(await owner.read("!document.querySelector('#requests .allow')"), '通过 2FA 前机主窗口没有本轮待批准申请');
      await record('second-factor-challenge', { http: 401, guestUnpaired: true, approvalPending: false });
      console.log('请在当前临时配对页面输入 Authenticator 当前有效的 6 位码并提交一次，窗口 90 秒。');
      await guest.wait(() => httpStatuses(evidence, '/api/pair').length > 1, '机主现场提交 2FA 验证码', 90000,
        () => Date.now() >= batch.expires ? new Unavailable('本轮机主配对窗口过期') : null).catch(error => {
        if (error.message.startsWith('机主现场提交 2FA 验证码超时')) throw new Unavailable('未收到机主现场提交的 2FA 验证码');
        throw error;
      });
      c.equal(httpStatuses(evidence, '/api/pair').join(','), '401,202', '真实 2FA 验证成功后中继才建立待批准申请');
      await record('second-factor-accepted', { http: 202 });
    }
    const request = await pendingGuest(guest, ownership);
    const selector = `#requests .allow[data-request=${JSON.stringify(request.id)}]`;
    const shown = await owner.wait(`document.querySelector(${JSON.stringify(selector)})?.closest('article')?.querySelector('.code').textContent`,
      '机主页面收到同一配对申请');
    c.check(/^[0-9]{6}$/.test(shown) && shown === request.code, '机主核对同一请求的六位验证码');
    c.check(await guest.read('!authed && loadComputers().length === 0'), '批准前临时上下文保持未配对');
    await owner.cdp.send('Page.bringToFront');
    await record('owner-pending', { request: request.id, matchingCode: true, screenshot: await captureOwnerStatus(owner, c.directory) });
    await owner.click(selector);
    await guest.cdp.send('Page.bringToFront');
    const paired = await waitPaired(guest);
    await record('paired', paired);
    if (!secondFactor) c.equal(httpStatuses(evidence, '/api/pair').join(','), '202', '配对码只提交一次且获得机主待批准回执');
    c.equal(httpStatuses(evidence, '/api/approval/decide').join(','), '200', '机主批准请求实际成功');
    return paired;
  } finally {
    try {
      if (approval && await approval.browser.read("!!document.querySelector('#close:enabled')")) {
        await approval.browser.cdp.send('Page.bringToFront');
        await approval.browser.click('#close');
        await approval.browser.wait("document.querySelector('#close')?.disabled && !sessionStorage.getItem('ra-approval')", '机主关闭本轮配对批次');
        c.equal(httpStatuses(evidence, '/api/approval/close').join(','), '200', '本轮机主配对批次关闭成功');
      }
    } finally {
      // Also dispose of this exact batch if the owner tab closed or could not be loaded.
      let closedByOwnerCleanup;
      try { closedByOwnerCleanup = ownerBatch(c, 'close', batch.approval); }
      finally {
        if (approval) {
          approval.browser.close();
          await chrome.send('Target.closeTarget', { targetId: approval.targetId });
        }
        await record('approval-closed', { ownerTabClosed: Boolean(approval), closedByOwnerCleanup });
      }
    }
  }
}

async function openInvitation(browser, link) {
  try { await browser.cdp.send('Page.navigate', { url: link }); }
  catch { throw new Error('临时页面打开在线邀请失败'); }
}

async function checkInvitationConsumed(c, chrome, link, evidence, origin) {
  const { browserContextId } = await chrome.send('Target.createBrowserContext');
  let replay;
  try {
    ({ browser: replay } = await openPage(chrome, c, browserContextId));
    watchStatuses(replay, evidence, origin, ['/api/entries/join'], 'replay');
    await openInvitation(replay, link);
    await replay.wait(() => httpStatuses(evidence, '/api/entries/join', 'replay').length, '另一临时上下文收到邀请再次消费回执');
    c.equal(httpStatuses(evidence, '/api/entries/join', 'replay').join(','), '401', '已消费的同一链接在另一临时上下文被拒绝');
    await replay.wait(`document.querySelector('#gate.open #gateMsg.err')?.textContent
      && !pending && !authed && loadComputers().length === 0`, '再次消费的上下文仍处于未配对状态');
  } finally {
    replay?.close();
    await chrome.send('Target.disposeBrowserContext', { browserContextId });
  }
}

async function pairOnline(c, chrome, guest, evidence, record, ownership) {
  const owner = c.b, appUrl = c.options.registryConfig.appUrl, origin = new URL(appUrl).origin;
  const ownerStatuses = watchStatuses(owner, evidence, origin, ['/api/entries/invite', '/api/entries/decide'], 'owner');
  try {
    await owner.cdp.send('Page.bringToFront');
    await owner.menu('devices');
    const group = await owner.wait("pairedDevices.find(row => row.current)?.groupId", '当前签名入口实际所在设备组');
    const priorExpiry = await owner.read('deviceInvitation?.expires || 0');
    await owner.click(`#sheet [data-entry-invite=${JSON.stringify(group)}]`);
    await owner.wait(() => httpStatuses(evidence, '/api/entries/invite', 'owner').length, '已配对入口生成在线邀请回执');
    c.equal(httpStatuses(evidence, '/api/entries/invite', 'owner').join(','), '200', '已配对入口生成在线邀请成功');
    const invitation = await owner.wait(`deviceInvitation?.expires > ${priorExpiry}
      && document.getElementById('entryInviteLink')?.value`, '设备管理显示新生成的在线邀请链接');
    const link = new URL(invitation, appUrl);
    c.check(link.origin === origin && link.pathname === new URL(appUrl).pathname
      && /^#entry=[\w-]{43}\.[\w-]{43}$/.test(link.hash), '邀请指向本轮中继页面和一次性入口');
    await record('online-invited', { group });

    await guest.cdp.send('Page.bringToFront');
    await openInvitation(guest, link.href);
    await guest.wait(() => httpStatuses(evidence, '/api/entries/join', 'guest').length, '独立临时上下文消费邀请回执');
    c.equal(httpStatuses(evidence, '/api/entries/join', 'guest').join(','), '200', '独立临时上下文实际消费一次在线邀请');
    const request = await pendingGuest(guest, ownership);
    await guest.phoneViewport();
    c.check(await guest.read('!authed && loadComputers().length === 0'), '机主批准前临时上下文保持未配对');
    await record('online-consumed', { request: request.id, group });
    await checkInvitationConsumed(c, chrome, link.href, evidence, origin);
    await record('online-reuse-rejected', { request: request.id, http: 401, replayContextDisposed: true });

    await owner.cdp.send('Page.bringToFront');
    const selector = `#sheet [data-entry-decide=${JSON.stringify(request.id)}][data-approve="true"]`;
    const shown = await owner.wait(`document.querySelector(${JSON.stringify(selector)})?.dataset.code`, '在线机主窗口收到同一请求');
    c.check(/^[0-9]{6}$/.test(shown) && shown === request.code, '在线机主核对同一申请的六位确认码');
    await owner.click(selector);
    await owner.wait(() => httpStatuses(evidence, '/api/entries/decide', 'owner').length, '在线机主批准回执');
    c.equal(httpStatuses(evidence, '/api/entries/decide', 'owner').join(','), '200', '在线机主批准本轮申请实际成功');
    await owner.wait(`!pendingEntries.some(row => row.id === ${JSON.stringify(request.id)})`, '本轮在线申请从机主待批准列表消失');
    await guest.cdp.send('Page.bringToFront');
    const paired = await waitPaired(guest);
    ownership.group = group;
    await record('online-paired', { ...paired, group, matchingCode: true });
    return paired;
  } finally {
    ownerStatuses();
    try {
      if (await guest.read("typeof pending !== 'undefined' && pending?.requestId && !document.getElementById('gateRetry')?.hidden")) {
        await guest.cdp.send('Page.bringToFront');
        await guest.click('#gateRetry');
        await guest.wait(() => httpStatuses(evidence, '/api/entries/cancel', 'guest').length, '本轮未结束的在线申请已取消');
        c.equal(httpStatuses(evidence, '/api/entries/cancel', 'guest').join(','), '200', '在线未结束申请取消成功');
        await record('online-cancelled', { http: 200 });
      }
    } finally {
      await owner.cdp.send('Page.bringToFront');
      await owner.dismiss();
    }
  }
}

async function storedDevices(dataDir) {
  const rows = JSON.parse(await fs.readFile(path.join(dataDir, 'devices.json'), 'utf8'));
  return rows.map(({ lastSeen, ...device }) => device).sort((a, b) => a.id.localeCompare(b.id));
}

const browserDevices = browser => browser.read(`(async () => {
  const response = await api('/api/devices');
  return { http: response.status, devices: (await response.json()).devices?.map(({ id, current }) => ({ id, current })) };
})()`);

async function removeGuest(c, device) {
  await c.b.cdp.send('Page.bringToFront');
  await c.b.menu('devices');
  await c.b.click(`#sheet [data-remove=${JSON.stringify(device)}]`);
  await c.b.wait(`deviceRemoval.length === 1 && deviceRemoval[0] === ${JSON.stringify(device)}`, '撤销确认仅选中本轮临时身份');
  await c.b.click('#sheet [data-device-remove-confirm]');
  await c.b.wait(`!removingDevices && !pairedDevices.some(row => row.id === ${JSON.stringify(device)})`, '临时身份从设备列表消失');
  await c.b.dismiss();
}

export async function runPairingDevice(c, flow = 'pairingDevice') {
  const registry = c.options.registryConfig;
  const official = registry.appUrl === 'http://127.0.0.1:3939/'
    && registry.relay.dataDir === path.join(os.homedir(), '.agent-remote');
  if (!c.options.mobile || c.options.targets?.connection?.[flow] !== true || (!official && registry.isolated !== true))
    throw new Unavailable(`需要已核验的专用配对 Worker 和显式 connection.${flow} 目标`);
  const secondFactor = flow === 'secondFactor', online = flow === 'onlineInvitation';
  const origin = new URL(registry.appUrl).origin;
  const primary = await c.b.read(deviceState);
  if (primary.needTotp) throw new Unavailable('已配对 QA 机主入口需要先完成现有 2FA 验证');
  c.check(primary.http === 200 && primary.paired && primary.connected && primary.computer === c.computer,
    '专用 QA Worker 已签名连接到同一电脑');
  const evidence = { computer: primary.computer, version: primary.version, flow, phases: [], http: [],
    secondFactor: { enabled: primary.totp, status: 'not-run' },
    onlineInvitation: { status: online ? 'in-progress' : 'not-run' } };
  if (secondFactor) evidence.secondFactor.status = primary.totp ? 'in-progress' : 'blocked';
  const file = path.join(c.directory, 'pairing-device.json');
  const record = async (phase, value) => {
    evidence.phases.push({ phase, at: new Date().toISOString(), ...value });
    await fs.writeFile(file, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
  };
  await record('preflight', { secondFactorEnabled: primary.totp });
  if (secondFactor && !primary.totp) throw new Unavailable('目标中继的 2FA 未启用');
  if (!secondFactor && !online && primary.totp) throw new Unavailable('目标中继已启用 2FA，请选择独立的 2FA 用例');
  const before = await storedDevices(registry.relay.dataDir);
  const beforeView = await browserDevices(c.b);
  const viewIdentity = view => view.devices?.map(row => [row.id, row.current]).sort();
  const beforeIds = new Set(before.map(row => row.id));
  const ownership = {};
  const tempDevice = rows => rows.find(row => !beforeIds.has(row.id) && row.publicKey
    && createHash('sha256').update(row.publicKey).digest('hex') === ownership.keyHash)?.id;
  c.check(beforeView.http === 200 && beforeView.devices?.some(row => row.current && row.id === primary.device)
    && beforeView.devices.every(row => beforeIds.has(row.id)), '签名设备清单与本机落盘身份一致');
  const browserPort = registry.browser.port;
  const response = await fetch(`http://127.0.0.1:${browserPort}/json/version`, { signal: AbortSignal.timeout(2000) });
  const chrome = new BrowserDevTools((await response.json()).webSocketDebuggerUrl);
  await chrome.connect();
  let browserContextId, guest, device, revoked = false, browserContextDisposed = false, completed = false;
  try {
    ({ browserContextId } = await chrome.send('Target.createBrowserContext'));
    ({ browser: guest } = await openPage(chrome, c, browserContextId));
    watchStatuses(guest, evidence, origin, ['/api/pair', '/api/entries/join', '/api/entries/status', '/api/entries/cancel',
      '/api/me', '/api/devices'], online ? 'guest' : undefined);
    const paired = online ? await pairOnline(c, chrome, guest, evidence, record, ownership)
      : await pairBrowser(c, chrome, guest, evidence, record, ownership, secondFactor);
    const afterPairing = await storedDevices(registry.relay.dataDir);
    device = tempDevice(afterPairing);
    c.check(device && device === paired.device, '签名回读确认临时上下文的公钥和新增设备 ID 对应');
    c.equal(paired.computer, primary.computer, '临时设备连接到同一电脑');
    c.equal(paired.version, primary.version, '临时设备连接到同一版本');
    if (online) c.equal(afterPairing.find(row => row.id === device)?.groupId, ownership.group, '在线邀请只将临时入口加入机主选定设备组');
    const onlyGuestAdded = afterPairing.length === before.length + 1 && afterPairing.some(row => row.id === device);
    const existingUnchanged = JSON.stringify(afterPairing.filter(row => row.id !== device)) === JSON.stringify(before);
    await record('device-listed', { device, existingCount: before.length, onlyGuestAdded, existingUnchanged });
    c.check(onlyGuestAdded && existingUnchanged, '配对仅增加本轮设备，既有设备记录剔除 lastSeen 后逐字段一致');

    // Keep the disposable credential and proof inside its own Chrome context.
    const handle = await guest.cdp.send('Runtime.evaluate', { expression: 'currentComputer()', objectGroup: 'pairing-qa' });
    const signedRead = async repeat => {
      const result = await guest.cdp.send('Runtime.callFunctionOn', {
        objectId: handle.result.objectId, returnByValue: true, awaitPromise: true,
        arguments: [{ value: device }, { value: repeat }],
        functionDeclaration: `async function(device, repeat) {
          if (this.device !== device || !this.token) throw new Error('临时签名身份不一致');
          const path = '/api/devices', headers = await entryHeaders(this, 'GET', path);
          const get = async () => (await fetch(location.origin + path, { headers, cache: 'no-store' })).status;
          const first = await get();
          return repeat ? [first, await get()] : first;
        }`,
      });
      if (result.exceptionDetails) throw new Error('本轮临时身份只读签名核验失败');
      return result.result.value;
    };
    const replay = flow === 'pairingDevice' ? await signedRead(true) : null;
    const freshHttp = await signedRead(false);
    await record(replay ? 'replay' : 'signed-read', { device, endpoint: 'GET /api/devices',
      ...(replay && { firstHttp: replay[0], sameProofHttp: replay[1] }), freshProofHttp: freshHttp });
    if (replay) c.equal(replay.join(','), '200,401', '同一临时身份原始只读签名成功，重复一次被拒绝');
    c.equal(freshHttp, 200, '本轮临时身份在撤销前使用新签名仍能读取');

    const revokeStarted = await guest.read('Date.now()');
    await removeGuest(c, device);
    revoked = true;
    const close = await guest.wait(`(() => {
      const event = linkForComputerKey(currentComputer()?.key)?.lastClose?.closed;
      return event?.at >= ${revokeStarted} && event.current && event.authed && !authed
        && ws?.readyState !== WebSocket.OPEN && { code: event.code, at: event.at };
    })()`, '撤销后临时设备原已认证 WebSocket 断开');
    const revokedHttp = await signedRead(false);
    await record('revoked', { device, close, freshProofHttp: revokedHttp });
    c.equal(close.code, 4001, '撤销使该临时身份原 WebSocket 以 4001 关闭');
    c.equal(revokedHttp, 401, '撤销后同一临时设备的新签名被拒绝');
    completed = true;
  } finally {
    try {
      if (!device && ownership.keyHash) device = tempDevice(await storedDevices(registry.relay.dataDir));
      if (device && !revoked) {
        await removeGuest(c, device);
        revoked = true;
      }
    } finally {
      try {
        guest?.close();
        if (browserContextId) {
          await chrome.send('Target.disposeBrowserContext', { browserContextId });
          browserContextDisposed = true;
        }
        await c.b.cdp.send('Page.bringToFront');
      } finally {
        chrome.close();
        const after = await storedDevices(registry.relay.dataDir);
        const afterView = await browserDevices(c.b);
        const recordsMatch = JSON.stringify(after) === JSON.stringify(before);
        const signedViewMatches = afterView.http === 200 && JSON.stringify(viewIdentity(afterView)) === JSON.stringify(viewIdentity(beforeView));
        const status = completed && browserContextDisposed && recordsMatch && signedViewMatches ? 'passed' : 'not-completed';
        if (secondFactor) evidence.secondFactor.status = status;
        if (online) evidence.onlineInvitation.status = status;
        await record('cleanup', { device, revoked, browserContextDisposed, existingCount: before.length,
          recordsMatch, signedViewMatches });
        c.check(recordsMatch && signedViewMatches, '本轮设备清理完成，既有签名清单与剔除 lastSeen 的完整落盘记录均恢复');
      }
    }
  }
  return { ...evidence, file: path.basename(file) };
}
