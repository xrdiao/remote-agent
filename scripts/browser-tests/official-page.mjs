import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { browserDeadline, Unavailable } from './browser.mjs';

async function navigate(browser, url) {
  const { loaderId, errorText } = await browser.cdp.send('Page.navigate', { url });
  if (errorText || !loaderId) throw new Unavailable('专用 PWA 页面导航未启动');
  await browser.wait(async () => {
    const { frameTree: { frame } } = await browser.cdp.send('Page.getFrameTree');
    return frame.loaderId === loaderId && frame.url === url;
  }, '专用 PWA 页面导航');
}

export async function officialPageSource(root, expected) {
  const core = await fs.readFile(path.join(root, 'app/js/core.js'), 'utf8');
  const current = /const APP_VERSION = '(v\d+)'/.exec(core)?.[1];
  if (!current || current !== expected) throw new Unavailable('正式运行登记和工作区前端版本不一致');
  const files = ['index.html', 'js/core.js', 'js/notify.js', 'sw.js'];
  const version = Number(expected.slice(1));
  let pushWorkerAsset = null;
  if (version >= 536) {
    files.push('js/transfer.js', 'js/history.js', 'js/composer-operations.js', 'push-sw.js');
    const serviceWorker = await fs.readFile(path.join(root, 'app/sw.js'), 'utf8');
    const shell = /\bconst SHELL\s*=\s*\[([\s\S]*?)\]\s*;/.exec(serviceWorker)?.[1] || '';
    const keys = [...shell.matchAll(/(['"])(push-sw\.js\?v=\d+)\1/g)];
    const imports = [...serviceWorker.matchAll(/\bimportScripts\(\s*(['"])(push-sw\.js\?v=\d+)\1\s*\)/g)];
    if (keys.length !== 1 || imports.length !== 1 || keys[0][2] !== imports[0][2])
      throw new Unavailable('冻结 Service Worker 的推送脚本导入和预缓存键不一致');
    pushWorkerAsset = keys[0][2];
  }
  if (version >= 539) files.push('./', 'js/chat.js', 'js/markdown.js', 'js/overview.js');
  if (version >= 543) files.push('js/relay-events.js');
  if (version >= 586) {
    const index = await fs.readFile(path.join(root, 'app/index.html'), 'utf8');
    files.push(...Array.from(index.matchAll(/\b(?:src|href)="((?:js\/(?:sheet-[\w-]+|ui-(?:bridge|store)|overview-(?:views|graph))\.js|css\/[\w-]+\.css))\?v=\d+"/g), match => match[1]));
  } else if (version >= 543) files.push('js/sheets.js');
  const hashes = Object.fromEntries(await Promise.all(files.map(async file => [file,
    createHash('sha256').update(await fs.readFile(path.join(root, 'app', file === './' ? 'index.html' : file))).digest('hex')])));
  return { expected, files, hashes, pushWorkerAsset };
}

export async function verifyOfficialPage(browser, origin, diagnostic, { refresh, expectedDevice, page }) {
  const appUrl = origin + '/';
  const { expected, files, hashes, pushWorkerAsset } = page;
  Object.assign(diagnostic, { phase: 'source', expected, reopened: false });

  const readPage = async expression => {
    try { return await browser.read(expression); }
    catch (error) {
      if (/Execution context was destroyed|Cannot find (?:default )?execution context|Inspected target navigated or closed/i.test(error.message))
        return null;
      throw error;
    }
  };
  const hashResponse = `async response=>response?.ok?[...new Uint8Array(await crypto.subtle.digest('SHA-256',await response.arrayBuffer()))]
    .map(n=>n.toString(16).padStart(2,'0')).join(''):null`;
  const shell = `(async()=>{
    const appUrl=${JSON.stringify(appUrl)}, version=value=>/^v\\d+$/.test(value)?value:null;
    const service=navigator.serviceWorker;
    const registration=await service?.getRegistration(appUrl);
    const root=registration?.scope===appUrl?registration:null;
    const describe=worker=>{
      if(!worker)return null;
      const url=new URL(worker.scriptURL), v=version(url.searchParams.get('v'));
      const scriptMatches=!!v&&url.href===appUrl+'sw.js?v='+v;
      return {version:scriptMatches?v:null,state:worker.state};
    };
    const prefix='remote-agent:'+appUrl+':';
    return {pageMatches:location.href===appUrl,baseMatches:typeof base==='string'&&base===${JSON.stringify(origin)},
      version:typeof APP_VERSION==='string'?version(APP_VERSION):null,authed:typeof authed!=='undefined'&&authed===true,
      socket:typeof ws!=='undefined'?ws?.readyState??null:null,viewport:[innerWidth,innerHeight],touch:navigator.maxTouchPoints,
      controller:describe(service?.controller),active:describe(root?.active),waiting:describe(root?.waiting),
      installing:describe(root?.installing),cacheVersions:(await caches.keys()).filter(name=>name.startsWith(prefix))
        .map(name=>version(name.slice(prefix.length))).sort()};
  })()`;
  const identity = `(async()=>{
    const response=await api('/api/me'), me=response.ok?await response.json().catch(()=>null):null;
    const paired=me?.paired===true, computerMatches=typeof me?.device==='string'&&me.device===currentComputer()?.device;
    const hash=${hashResponse};
    return {signed:response.status,paired,computerMatches,computer:currentComputer()?.id,deviceHash:paired&&computerMatches?await hash(new Response(me.device)):null};
  })()`;
  const resources = `(async()=>{
    const appUrl=${JSON.stringify(appUrl)},expected=${JSON.stringify(expected)},files=${JSON.stringify(files)},pushWorkerAsset=${JSON.stringify(pushWorkerAsset)};
    const hash=${hashResponse}, cacheName='remote-agent:'+appUrl+':'+expected;
    const assets=[...document.querySelectorAll('script[src],link[rel="stylesheet"]')].map(node=>node.src||node.href);
    const hashes=await Promise.all(files.map(file=>{
      if(file==='sw.js')return fetch(appUrl+'sw.js?v='+expected,{cache:'no-store'}).then(hash);
      const url=file==='./'?appUrl:file==='index.html'?appUrl+file:file==='push-sw.js'?appUrl+pushWorkerAsset
        :assets.find(source=>{const url=new URL(source);return url.origin===location.origin&&url.pathname==='/'+file});
      return url?caches.match(url,{cacheName}).then(hash):null;
    }));
    const response=await api('/api/hub');
    const hub=response.ok?await response.json():null;
    return {hashes:Object.fromEntries(files.map((file,index)=>[file,hashes[index]])),hub:hub?.state||null,hubStatus:response.status};
  })()`;
  const waitingForExit = state => state?.pageMatches && state.waiting?.version === expected && state.waiting.state === 'installed'
    && state.controller?.state === 'activated' && state.active?.state === 'activated'
    && state.controller.version === state.active.version
    && state.active.version && Number(state.active.version.slice(1)) < Number(expected.slice(1));

  try {
    return await browserDeadline(browser.timeout, '正式手机版执行版本核验', async () => {
      diagnostic.phase = 'target';
      const { frameTree: { frame } } = await browser.cdp.send('Page.getFrameTree');
      if (frame.url !== appUrl) throw new Unavailable('专用标签未打开已登记的 PWA 入口');
      await browser.cdp.send('Page.bringToFront');
      await browser.phoneViewport();
      if (refresh) {
        diagnostic.phase = 'refresh';
        const before = await readPage(shell);
        if (before?.version && before.version !== expected && before.authed && before.socket === 1) {
          diagnostic.beforeRefresh = before;
          const signed = await readPage(identity).catch(() => null);
          diagnostic.beforeRefreshIdentity = {
            signed: signed?.signed, computer: signed?.computer,
            expectedDeviceMatches: !!expectedDevice && signed?.deviceHash === expectedDevice,
          };
        }
        await browser.cdp.send('Page.reload');
        await browser.wait(async () => {
          const { frameTree: { frame: current } } = await browser.cdp.send('Page.getFrameTree');
          return current.loaderId !== frame.loaderId && current.url === appUrl;
        }, '专用 PWA 页面刷新');
      }
      return browser.wait(async () => {
        const state = await readPage(shell);
        if (!state) return null;
        diagnostic.shell = state;
        diagnostic.phase = 'worker';
        const activated = value => value?.version === expected && value.state === 'activated';
        const ready = state.version === expected && activated(state.controller) && activated(state.active)
          && state.cacheVersions.length === 1 && state.cacheVersions[0] === expected;
        const waiting = refresh && expectedDevice && !diagnostic.reopened && waitingForExit(state);
        if ((!ready && !waiting) || !state.pageMatches || !state.baseMatches || !state.authed || state.socket !== 1
            || state.viewport[0] !== 390 || state.viewport[1] !== 844 || state.touch < 1) return null;

        diagnostic.phase = 'identity';
        const proof = await readPage(identity);
        if (!proof) return null;
        const { deviceHash, ...signed } = proof;
        diagnostic.identity = { ...signed, expectedDeviceMatches: expectedDevice ? deviceHash === expectedDevice : null };
        if (proof.signed !== 200 || !deviceHash || !proof.computer) return null;
        if (expectedDevice && deviceHash !== expectedDevice) throw new Unavailable('专用配对身份与本轮登记不一致');
        if (waiting) {
          const current = await readPage(shell);
          if (!waitingForExit(current)) return null;
          diagnostic.phase = 'reopen';
          diagnostic.beforeReopen = current;
          // Release the old document without replacing the registered Chrome tab.
          await navigate(browser, 'about:blank');
          await navigate(browser, appUrl);
          diagnostic.reopened = true;
          return null;
        }

        diagnostic.phase = 'resources';
        const proofResources = await readPage(resources);
        if (!proofResources) return null;
        diagnostic.resources = { ...proofResources, mismatches: files.filter(file => proofResources.hashes[file] !== hashes[file]) };
        if (diagnostic.resources.mismatches.length || proofResources.hubStatus !== 200 || !proofResources.hub) return null;
        diagnostic.phase = 'verified';
        browser.officialPageTransition = {
          before: diagnostic.beforeRefresh, beforeIdentity: diagnostic.beforeRefreshIdentity,
          after: state, afterIdentity: diagnostic.identity, resources: diagnostic.resources,
        };
        return { version: state.version, worker: state.controller.version, cacheMatches: true, signed: proof.signed,
          hub: proofResources.hub, computer: proof.computer, deviceHash, hashes: proofResources.hashes, viewport: state.viewport, touch: state.touch };
      }, '正式手机版执行版本核验');
    });
  } catch (error) {
    if (diagnostic.phase === 'reopen') {
      try {
        await browserDeadline(browser.timeout, '恢复专用 PWA 标签', async () => {
          const { frameTree: { frame } } = await browser.cdp.send('Page.getFrameTree');
          if (frame.url === 'about:blank') {
            await navigate(browser, appUrl);
            diagnostic.reopenRestored = true;
          }
        });
      } catch { diagnostic.reopenRestored = false; }
    }
    if (error instanceof Unavailable) throw error;
    const stages = { target: '专用标签或触控', refresh: '正常刷新', worker: '页面或 Service Worker 激活与缓存',
      identity: '签名配对', reopen: '正常退出与重开', resources: '资源字节或 Hub 状态' };
    const outcome = error.code === 'QA_DEADLINE' ? '超时' : error.code === 'CDP_TRANSPORT' ? '连接中断或未响应' : '检查失败';
    throw new Unavailable(`${stages[diagnostic.phase]}${outcome}，见 browserDiagnostic`);
  }
}
