import fs from 'node:fs/promises';
import path from 'node:path';
import { attr } from '../context.mjs';
import { pause, Unavailable, Unsupported } from '../browser.mjs';

export async function notificationEvidence(browser, scope) {
  const protocols = ['pushMessaging', 'notifications'], observing = [], recording = [];
  const events = [], states = new Map();
  let registration;
  const cdp = browser.cdp;
  cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
    for (const row of registrations) {
      if (row.scopeURL === scope && !row.isDeleted) registration = row.registrationId;
    }
  });
  cdp.on('BackgroundService.recordingStateChanged', ({ service, isRecording }) => states.set(service, isRecording));
  cdp.on('BackgroundService.backgroundServiceEventReceived', ({ backgroundServiceEvent: event }) => {
    if (registration && event.serviceWorkerRegistrationId === registration && protocols.includes(event.service)) events.push(event);
  });
  await cdp.send('ServiceWorker.enable');
  const close = async () => {
    for (const service of recording) await cdp.send('BackgroundService.setRecording', { service, shouldRecord: false });
    for (const service of observing) await cdp.send('BackgroundService.stopObserving', { service });
    await cdp.send('ServiceWorker.disable');
    cdp.handlers.delete('ServiceWorker.workerRegistrationUpdated');
    cdp.handlers.delete('BackgroundService.recordingStateChanged');
    cdp.handlers.delete('BackgroundService.backgroundServiceEventReceived');
  };
  try {
    for (const service of protocols) {
      await cdp.send('BackgroundService.startObserving', { service });
      observing.push(service);
      if (states.get(service) !== true) {
        await cdp.send('BackgroundService.setRecording', { service, shouldRecord: true });
        recording.push(service);
      }
    }
  } catch (error) {
    await close();
    throw error;
  }
  return {
    close,
    registration: () => registration,
    envelope(start, notice, marker, computer, thread) {
      for (const row of events) {
        if (row.timestamp * 1000 < start || row.service !== 'pushMessaging') continue;
        for (const { value } of row.eventMetadata) {
          if (!value.includes(marker) || !value.includes(String(notice.sequence))) continue;
          let payload;
          try { payload = JSON.parse(value); } catch { continue; }
          if (payload?.kind === 'done' && payload.computer === computer && payload.threadId === thread
              && payload.seq === notice.sequence && payload.createdAt === notice.createdAt && payload.body?.includes(marker)) return payload;
        }
      }
      return null;
    },
    round(start, notice, marker, until = Date.now()) {
      const rows = events.filter(row => row.timestamp * 1000 >= start && row.timestamp * 1000 <= until);
      const matching = row => row.eventMetadata.some(({ value }) =>
        value === notice.tag || value.includes(marker) || value === String(notice.sequence));
      const key = row => `${row.service}|${row.instanceId}`;
      const ids = new Set(rows.filter(row => row.instanceId && matching(row)).map(key));
      return rows.map(row => ({
        time: Math.round(row.timestamp * 1000), service: row.service, name: row.eventName, instance: row.instanceId,
        metadataKeys: row.eventMetadata.map(entry => entry.key),
        matches: matching(row) || ids.has(key(row)),
      }));
    },
    click(start, clickStart, notice, marker) {
      const rows = events.filter(row => row.timestamp * 1000 >= start && row.service === 'notifications');
      const exact = row => row.eventMetadata.some(({ value }) => value === notice.tag || value.includes(marker));
      const displayed = new Set(rows.filter(row => row.eventName === 'Notification displayed' && row.instanceId && exact(row))
        .map(row => row.instanceId));
      const clicked = rows.find(row => row.timestamp * 1000 >= clickStart && row.eventName === 'Notification clicked'
        && (exact(row) || displayed.has(row.instanceId)));
      if (clicked) return { time: Math.round(clicked.timestamp * 1000), service: clicked.service,
        name: clicked.eventName, instance: clicked.instanceId, metadataKeys: clicked.eventMetadata.map(({ key }) => key) };
    },
  };
}

async function collectNotificationEvidence(c, target, notice, marker, start, receipt, observer, clickRequired) {
  const until = Date.now() + 10000;
  const transport = async () => {
    if (Date.now() < until) await pause(until - Date.now());
    const events = observer.round(start, notice, marker, until);
    const received = events.filter(row => row.service === 'pushMessaging' && row.name === 'Push message received');
    const matched = received.filter(row => row.matches);
    return {
      duplicateTransport: {
        status: matched.length > 1 ? 'FAIL' : 'BLOCKED',
        observation: matched.length > 1 ? 'DUPLICATE_MATCHING_TRANSPORT' :
          matched.length === 1 ? 'ONE_MATCHING_TRANSPORT' : 'MISSING_TRANSPORT_CORRELATION',
        sameSourceReplay: 'NOT_OBSERVED', since: start, until, receivedInScope: received.length, matchingReceived: matched.length, events,
      },
      envelope: observer.envelope(start, notice, marker, c.computer, target.thread),
    };
  };
  if (!clickRequired) return transport();
  const selection = await c.b.read("({overview:!document.body.classList.contains('conv'),hidden:document.hidden})");
  if (!selection.overview || !selection.hidden)
    return { ...await transport(), click: { status: 'BLOCKED', reason: '未取得点击前的后台概览现场' } };
  const clickStart = Date.now();
  const ready = { marker, app: target.app, computer: c.computer, thread: target.thread, notice,
    selection, at: clickStart, deadline: clickStart + 45000, nativeMessage: receipt.native.messageId };
  const readyFile = path.join(c.directory, 'system-notification-ready.json');
  await fs.writeFile(readyFile, JSON.stringify(ready, null, 2) + '\n', { mode: 0o600 });
  console.log(`请在 rong 桌面通知中心点击正文含 ${marker} 的通知，窗口 45 秒。证据 ${readyFile}`);
  let osClick;
  try {
    osClick = await c.b.wait(() => observer.click(start, clickStart, notice, marker), '实际桌面通知点击到达 Chrome', 45000);
  } catch (error) {
    return { ...await transport(), click: { status: 'BLOCKED', reason: error.message,
      events: observer.round(start, notice, marker).filter(row => row.time >= clickStart) } };
  }
  try {
    const routed = await c.b.wait(`!document.hidden&&authed&&ws?.readyState===1&&currentComputer()?.id===${attr(c.computer)}
      &&currentApp===${attr(target.app)}&&windowReady&&!selectedConversation.navigation
      &&document.body.classList.contains('conv')&&lastChat?.thread===${attr(target.thread)}
      ? {computer:currentComputer().id,app:currentApp,selection:viewSel,thread:lastChat.thread} : null`, '系统通知打开原电脑的原生会话');
    return { ...await transport(), click: { status: 'PASS', nativeEvent: osClick, routed } };
  } catch (error) {
    return { ...await transport(), click: { status: 'FAIL', nativeEvent: osClick, reason: error.message } };
  }
}

export default [
  { id: 'client.version', title: '执行版本、缓存及 PWA 清单', refs: ['F01', 'F15', 'F20'], mode: 'read', async run(c) {
    const value = await c.b.read(`(async()=>({version:APP_VERSION,core:window.__raCoreVersion||null,
      manifest:!!document.querySelector('link[rel=manifest]'),viewport:document.querySelector('meta[name=viewport]')?.content,
      worker:!!navigator.serviceWorker?.controller,caches:'caches'in window?await caches.keys():[]}))()`);
    c.check(/^v\d+$/.test(value.version), '页面具有执行版本标识');
    c.check(value.manifest && value.viewport, 'PWA 清单与视口声明存在'); return value;
  } },
  { id: 'client.preferences', title: '主题和语言切换后恢复', refs: ['F15'], mode: 'write', async run(c) {
    const b = c.b, original = await b.read("({theme:store.get('theme')||'dark',lang:I18N.lang})"), visited = [];
    try {
      for (let i = 0; i < 3; i++) { await b.menu('theme'); visited.push(await b.read("store.get('theme')||'dark'")); }
      c.equal(new Set(visited).size, 3, '深浅与跟随系统均能切换');
      await b.menu('lang');
      // Language selection reloads the PWA. Wait for the new page AND the
      // authenticated original relay, rather than racing the old DOM.
      await b.wait(`I18N.lang!==${JSON.stringify(original.lang)}&&authed&&ws?.readyState===1
        &&!document.querySelector('#sheet.open')`, '语言切换与配对重连', 20000);
      c.check(await b.read('I18N.lang') !== original.lang, '语言设置已改变');
      await b.menu('lang');
      await b.wait(`I18N.lang===${JSON.stringify(original.lang)}&&authed&&ws?.readyState===1
        &&!document.querySelector('#sheet.open')`, '语言恢复与配对重连', 20000);
      c.equal(await b.read('I18N.lang'), original.lang, '语言恢复');
    } finally {
      for (let i = 0; i < 3 && await b.read("store.get('theme')||'dark'") !== original.theme; i++) await b.menu('theme');
      if (await b.read('I18N.lang') !== original.lang) await b.menu('lang');
      await b.dismiss();
    }
    c.equal(await b.read("store.get('theme')||'dark'"), original.theme, '主题恢复'); return { visited, restored: true };
  } },
  { id: 'client.visual', title: '手机 PWA 读取真实共享窗口帧', refs: ['F14', 'S10'], mode: 'read', async run(c) {
    if (!c.options.mobile) throw new Unavailable('需要 --mobile 的独立候选环境');
    const title = c.options.targets?.client?.visualWindow;
    if (!title) throw new Unavailable('请登记隔离环境的可共享测试窗口标题');
    await c.b.menu('screen');
    try {
      await c.b.click('#visualChoose');
      const window = await c.b.wait(`visualWindows.find(row=>row.title===${attr(title)})||null`, '收到隔离测试窗口的真实目录');
      await c.b.click(`#sheet [data-visual-id=${attr(window.id)}]`);
      await c.b.wait(`visualState.state==='live'&&visualState.title===${attr(title)}&&document.getElementById('screen').naturalWidth>0`, '原生共享窗口帧');
      const frame = await c.b.read("({width:frame.w,height:frame.h})");
      c.check(frame.width > 0 && frame.height > 0, 'PWA 获取真实图像尺寸');
      return frame;
    } finally { await c.b.dismiss(); if (await c.b.has('#visualBack')) await c.b.click('#visualBack'); }
  } },
  { id: 'client.notifications', title: '手机 PWA 通知订阅与撤回', refs: ['F14', 'S10'], mode: 'write', async run(c) {
    if (!c.options.mobile) throw new Unavailable('需要 --mobile 的独立候选环境');
    const b = c.b;
    if (!await b.read('webPush()')) throw new Unsupported('浏览器未提供 Web Push');
    const origin = new URL(c.options.registryConfig.appUrl).origin;
    const original = await b.read('Notification.permission');
    const row = '#notifySwitchRow';
    let on = false;
    try {
      if (original !== 'granted') await b.cdp.send('Browser.setPermission', { permission: { name: 'notifications' }, setting: 'granted', origin });
      if (await b.read('Notification.permission') !== 'granted') throw new Unavailable('隔离浏览器未授予通知权限');
      await b.menu();
      const enabled = await b.read("document.getElementById('notifySwitchRow')?.getAttribute('aria-checked')");
      c.equal(enabled, 'false', '候选浏览器默认未订阅');
      await b.click(row);
      const outcome = await b.wait(`notifyOn&&notifySubscribed ? {subscribed:true} :
        document.getElementById('notifySwitchRow')?.getAttribute('aria-busy')!=='true' &&
        document.getElementById('msg')?.classList.contains('err')
          ? {error:document.getElementById('msg').textContent} : null`, '真实 Web Push 及中继订阅回执');
      if (/registration failed - push service (?:error|not available)|push service unavailable/i.test(outcome.error || ''))
        throw new Unavailable(outcome.error);
      if (!outcome.subscribed) throw new Error(outcome.error);
      on = true;
      c.check(await b.read('(async()=>!!(await (await pushRegistration()).pushManager.getSubscription()))()'), '浏览器有实际 PushSubscription');
    } finally {
      try {
        if (on || await b.read('notifyOn')) {
          if (!await b.has(row)) await b.menu();
          await b.click(row);
          await b.wait('!notifyOn', '关闭候选环境通知');
          const persisted = await b.read("(async()=>{const r=await api('/api/push/state');return r.ok?await r.json():null})()");
          c.equal(persisted?.enabled, false, '中继持久保存通知关闭状态');
        }
      } finally {
        if (original !== 'granted') await b.cdp.send('Browser.setPermission', { permission: { name: 'notifications' }, setting: original === 'default' ? 'prompt' : original, origin });
        await b.dismiss();
      }
    }
    return { subscribed: on, deliveredSystemNotification: 'NOT_TESTED' };
  } },
  { id: 'client.notifications-delivery', title: '原生回复在 PWA 后台实际送达', refs: ['F14', 'S10'], mode: 'generate',
    apps: ['codex', 'cursor', 'devin'], run: (c, app) => runNotificationDelivery(c, app) },
  { id: 'client.notifications-click', title: '桌面实际点击通知并打开对应原生会话', refs: ['F14', 'S10'], mode: 'generate',
    apps: ['codex', 'cursor', 'devin'], run: (c, app) => runNotificationDelivery(c, app, true) },
  { id: 'client.phone', title: '手机系统前后台、硬件权限与原生壳', refs: ['F14', 'F15', 'F20', 'R09', 'R12', 'S06', 'S10', 'W12', 'W13', 'W14'], mode: 'manual',
    reason: 'iOS/Android 原生壳、真实输入法、操作系统挂起和硬件权限不在配对浏览器的验证范围。' },
  { id: 'client.platform', title: '另一平台安装、启动和磁盘边界', refs: ['F20', 'W01', 'W02', 'W03', 'W04', 'W05', 'W06', 'W07', 'W08', 'W10', 'W11', 'W15', 'M04'], mode: 'manual',
    reason: '当前浏览器仅证明本次报告标明的平台；Windows 专属启动、盘符、UNC、PowerShell、Git Bash、PTY 恢复与多窗口需在 Windows 实机执行。' },
];

async function runNotificationDelivery(c, app, clickRequired = false) {
  const b = c.b;
  if (!c.options.mobile) throw new Unavailable('需要专用配对浏览器和手机视口');
  const collect = c.options.targets?.client?.systemNotificationEvidence === true;
  if (clickRequired && !collect) throw new Unavailable('需要显式启用 systemNotificationEvidence，且 rong 桌面现场有人可按标记点击');
  if (!await b.read('webPush()')) throw new Unsupported('浏览器未提供 Web Push');
  const pushState = `(async()=>{const r=await api('/api/push/state');const s=await r.json();
    return {ok:r.ok,enabled:s.enabled,subscribed:s.subscribed}})()`;
  const original = await b.read(pushState);
  if (!original.ok) throw new Unavailable('无法读取专用配对入口的通知状态');
  if (original.enabled || await b.read('notifyOn')) throw new Unavailable('专用配对入口已有启用的通知订阅');
  const origin = new URL(c.options.registryConfig.appUrl).origin;
  const permission = await b.read('Notification.permission');
  const target = await c.target(app, 'A', true);
  await c.open(target);
  const notifySwitch = '#sheet.open #notifySwitchRow';
  const openNotifyMenu = async () => {
    await b.wait('!document.hidden&&authed&&ws?.readyState===1', '配对 PWA 在前台且已连接');
    await b.menu();
    await b.wait(`!!document.querySelector(${attr(notifySwitch)})`, '通知设置菜单已打开');
    for (const group of ['general', 'settings']) {
      const details = `#sheet.open details[data-menu-group="${group}"]`;
      if (!await b.read(`document.querySelector(${attr(details)})?.open`)) await b.click(details + ' > summary');
    }
  };
  let background;
  let observer;
  const markers = app === 'devin' ? [c.marker + '-PUSH-1', c.marker + '-PUSH-2'] : [c.marker + '-PUSH'];
  try {
    if (permission !== 'granted') await b.cdp.send('Browser.setPermission', { permission: { name: 'notifications' }, setting: 'granted', origin });
    await openNotifyMenu();
    c.equal(await b.read('notifyOn'), false, '只启用独立测试入口的通知');
    await b.click(notifySwitch);
    await b.wait('notifyOn&&notifySubscribed', '真实浏览器与中继确认订阅');
    const status = await b.read(pushState);
    c.check(status.ok && status.enabled && status.subscribed, '中继持久化该专用入口的订阅');
    await b.dismiss();
    if (collect) {
      observer = await notificationEvidence(b, await b.read('pushScope()'));
      await b.wait(observer.registration, '专用通知 Worker 原生注册');
    }
    const rounds = [];
    for (const marker of markers) {
      const started = Date.now();
      const receipt = await c.sendGeneration(target, `不要使用工具或改动文件。首行输出 ${marker}，然后逐行输出 20 到 60。`, { complete: false });
      const model = await b.read('lastChat.model');
      const nativeWindow = receipt.native.selection.split('|')[1];
      if (clickRequired) await b.home();
      if (background) await b.cdp.send('Target.activateTarget', { targetId: background });
      else background = (await b.cdp.send('Target.createTarget', { url: 'about:blank', background: false })).targetId;
      await b.wait('document.hidden', '配对 PWA 确实进入后台');
      const expression = `(async()=>{const reg=(await navigator.serviceWorker.getRegistrations()).find(r=>r.scope===pushScope());
        const found=(await reg?.getNotifications()||[]).filter(n=>n.data?.kind==='done'&&n.data?.computer===${attr(c.computer)}
          &&n.data.windowId===${attr(nativeWindow)}&&n.data.threadId===${attr(target.thread)}&&n.data.createdAt>=${started});
        return found.map(n=>({sequence:n.data.seq,tag:n.tag,createdAt:n.data.createdAt,markerMatch:n.body.includes(${attr(marker)})}))})()`;
      let observed = [];
      let delivered, deliveryError;
      try {
        delivered = await b.wait(async () => {
          observed = await b.read(expression);
          const matching = observed.filter(notice => notice.markerMatch);
          return matching.length ? matching : null;
        }, '真实系统通知和原生会话同时匹配', c.options.generationTimeout);
      }
      catch (error) { deliveryError = error; }
      const proof = observer && delivered?.length === 1
        ? await collectNotificationEvidence(c, target, delivered[0], marker, started, receipt, observer, clickRequired) : null;
      const round = { marker, model, nativeWindow, nativeMessage: receipt.native.messageId, observed, delivered, ...proof };
      try {
        if (clickRequired && proof) {
          if (proof.click.status === 'BLOCKED') throw new Unavailable(proof.click.reason);
          c.equal(proof.click.status, 'PASS', `真实桌面点击打开原生会话${proof.click.reason ? '，' + proof.click.reason : ''}`);
        }
        await b.cdp.send('Page.bringToFront');
        if (clickRequired && proof?.click?.status !== 'PASS') await c.open(target);
        if (app === 'devin') {
          round.run = await b.wait(async () => {
            const directory = await c.overview();
            const row = directory.sessions.find(r => r.app === app && r.windowId === nativeWindow && r.threadId === target.thread);
            return directory.id === c.computer && row && !row.busy && !row.waiting
              && row.run?.status === 'completed' && row.run.startedAt >= started && row.run;
          }, '同一 Devin 原生轮次的完成终态');
        }
        round.terminal = await b.wait(`(()=>{
          if(currentComputer()?.id!==${attr(c.computer)}||currentApp!==${attr(app)}||viewSel!==${attr(receipt.native.selection)}
            ||!windowReady||selectedConversation.navigation||chatStale||lastChat?.thread!==${attr(target.thread)}||lastChat.busy)return null;
          const items=lastChat.items, human=items.findIndex(i=>i.k==='human'&&i.i===${attr(receipt.ids[0])});
          const reply=human<0?null:items.slice(human+1).find(i=>i.k==='assistant'&&i.t?.includes(${attr(marker)}));
          return reply&&{thread:lastChat.thread,replyId:reply.i,runId:lastChat.performance?.runId||lastChat.run?.id,app:currentApp,
            completedAt:lastChat.performance?.completedAt||lastChat.run?.completedAt};
        })()`, '原生运行完成及回复正文');
        if (deliveryError) throw deliveryError;
        c.equal(delivered.length, 1, '同一会话当前可见的一条真实通知');
      } catch (error) {
        if (deliveryError && /^(原生运行完成及回复正文|同一 Devin 原生轮次的完成终态)超时/.test(error.message))
          throw new Unavailable('已收到原生 ACK，未取得这一轮的原生完成标记，无法判断通知送达');
        throw error;
      } finally {
        rounds.push(round);
        b.steps.push({ action: 'notification-round', ...round });
        if (clickRequired) {
          await fs.writeFile(path.join(c.directory, 'system-notification-click.json'),
            JSON.stringify({ app, thread: target.thread, rounds }, null, 2) + '\n', { mode: 0o600 });
          if (proof && proof.click.status !== 'PASS') {
            const [{ tag, sequence, createdAt }] = delivered;
            await b.read(`(async () => {
              const reg = (await navigator.serviceWorker.getRegistrations()).find(r => r.scope === pushScope());
              for (const row of await reg?.getNotifications({ tag: ${attr(tag)} }) || []) {
                if (row.data?.seq === ${attr(sequence)} && row.data.createdAt === ${attr(createdAt)}
                    && row.data.threadId === ${attr(target.thread)}) row.close();
              }
            })()`);
          }
        }
      }
    }
    if (app === 'devin') {
      c.check(rounds[0].nativeMessage !== rounds[1].nativeMessage, '同一 Devin 会话确实完成两个不同的原生轮次');
      c.check(rounds[0].run.id !== rounds[1].run.id, 'Devin 原生目录记录了两个不同的完成轮次');
      c.check(rounds[1].delivered[0].sequence > rounds[0].delivered[0].sequence, '第二个原生轮次拥有独立的通知序号');
    }
    return { thread: target.thread, click: 'NOT_TESTED', duplicateTransport: 'NOT_TESTED', ...rounds.at(-1), rounds };
  } finally {
    try {
      if (background) await b.cdp.send('Target.closeTarget', { targetId: background });
      await b.cdp.send('Page.bringToFront');
      if (await b.read('notifyOn')) {
        await openNotifyMenu();
        await b.click(notifySwitch);
        await b.wait('!notifyOn', '关闭专用入口通知');
        const status = await b.read(pushState);
        c.check(status.ok && status.enabled === false, '中继确认专用入口通知已关闭');
      }
      if (permission !== 'granted') await b.cdp.send('Browser.setPermission', { permission: { name: 'notifications' }, setting: permission === 'default' ? 'prompt' : permission, origin });
      await b.dismiss();
    } finally {
      if (observer) await observer.close();
    }
  }
}
