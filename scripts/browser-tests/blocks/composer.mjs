import fs from 'node:fs/promises';
import path from 'node:path';
import { renameSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';
import { Cdp } from '../../../server/cdp.mjs';
import { codexWindows } from '../../../server/drivers/codex/window/index.mjs';
import { CODEX_CDP_URL } from '../../../server/config.mjs';
import { helpersCall } from '../../../server/page/build.mjs';
import { CodexClient, codexBinary } from '../../../server/drivers/codex/app-server/client.mjs';
import { OpenCodeClient } from '../../../server/drivers/opencode/client.mjs';

const photos = [
  ['qa-red.png', 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGN4YW5PEmIY1TCqYfhqAAC7eF4QkaqmZAAAAABJRU5ErkJggg=='],
  ['qa-green.png', 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGPQbAkhCTGMahjVMHw1AAB3FwEQkDgZ6gAAAABJRU5ErkJggg=='],
  ['qa-blue.png', 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGMwD79DEmIY1TCqYfhqAADOd2oQF21GngAAAABJRU5ErkJggg=='],
];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const composerAttachments = 'desktopAttachments.map(({id,name})=>({id,name}))';
const composerReferences = 'mentionsFor(text.value).mentions || []';
const pendingPhotos = `[...imageUploads.values()].filter(f=>f.scope===imageUploadScope())
  .map(({id,name,cancelled})=>({id,name,cancelled:!!cancelled}))`;

function projectPhotos(root) {
  return photos.map(([name, data]) => {
    const bytes = Buffer.from(data, 'base64');
    return { name, file: path.join(root, name), bytes, sha256: digest(bytes) };
  });
}

function observeNativePhotoUploads(b, receipts) {
  const method = 'Network.webSocketFrameReceived';
  const original = b.cdp.handlers.get(method);
  b.cdp.on(method, event => {
    original?.(event);
    if (event.response.opcode !== 1) return;
    let message;
    try { message = JSON.parse(event.response.payloadData); } catch { return; }
    const rows = message.t === 'operation' ? message.events.map(row => row.message) : [message];
    for (const row of rows) {
      if (row.t !== 'imageDone' || !receipts.has(row.clientImageId)) continue;
      const { ok, cancelled, attachmentId } = row;
      receipts.get(row.clientImageId).push({ ok, cancelled: cancelled === true, attachmentId });
    }
  });
  return () => original ? b.cdp.on(method, original) : b.cdp.handlers.delete(method);
}

async function checkNativePhotoIdentity(c, queued, attached, receipts) {
  const { b } = c;
  c.equal(receipts.get(queued[1].id).length, 0, '取消的绿色图片没有原生 imageDone');
  const images = [queued[0], queued[2]].map((photo, index) => {
    const done = receipts.get(photo.id);
    const attachmentId = done[0]?.attachmentId;
    c.check(attachmentId && done.every(row => row.ok && !row.cancelled && row.attachmentId === attachmentId),
      '保留照片的 imageDone 对应同一个成功的原生附件 ID');
    return { clientImageId: photo.id, attachmentId, name: photo.name,
      expected: index === 0 ? [232, 55, 63] : [55, 87, 220] };
  });
  c.equal(JSON.stringify(images.map(row => row.attachmentId).sort()), JSON.stringify(attached.map(row => row.id).sort()),
    '页面恰好保留两张由本轮 imageDone 确认的原生附件');
  const pixels = await b.wait(`(()=>{
    const wanted=${JSON.stringify(images)};
    const rendered=wanted.map(({attachmentId})=>{
      const native=desktopAttachments.find(row=>row.id===attachmentId);
      const button=[...document.querySelectorAll('#attachments [data-remove-attachment]')]
        .find(row=>row.dataset.removeAttachment===attachmentId);
      const img=button?.closest('.attachment')?.querySelector('img');
      if(!native?.preview||img?.getAttribute('src')!==native.preview||!img.complete||!img.naturalWidth||!img.naturalHeight)return null;
      const canvas=document.createElement('canvas'); canvas.width=img.naturalWidth; canvas.height=img.naturalHeight;
      const ctx=canvas.getContext('2d'); ctx.drawImage(img,0,0);
      const rgb=[...ctx.getImageData(Math.floor(canvas.width/2),Math.floor(canvas.height/2),1,1).data].slice(0,3);
      return {attachmentId,width:canvas.width,height:canvas.height,rgb};
    });
    return rendered.every(Boolean)?rendered:null;
  })()`, '同一原生 ID 的桌面附件 JPEG 缩略图可解码');
  for (const [index, image] of images.entries()) {
    const p = pixels[index];
    c.equal(p.attachmentId, image.attachmentId, '像素取自对应原生附件 ID');
    c.equal(p.width, p.height, '原方形图片保留缩略图比例');
    c.check(p.rgb.every((channel, i) => Math.abs(channel - image.expected[i]) <= 12),
      `${image.name} 原生缩略图中心像素与样本颜色一致`);
  }
  return images.map((image, index) => ({ ...image, ...pixels[index] }));
}

async function checkMultiPhotoCancellation(c, selection, samples, draft, nativeReceipts) {
  const { b } = c, [first, cancelled, last] = samples;
  const posts = [];
  let held, interceptionError;
  b.cdp.on('Fetch.requestPaused', event => {
    const url = new URL(event.request.url), name = url.searchParams.get('name');
    if (event.request.method === 'POST' && url.searchParams.get('sel') === selection && samples.some(file => file.name === name)) {
      posts.push({ name, networkId: event.networkId });
      if (name === first.name && !held) { held = event.requestId; return; }
    }
    void b.cdp.send('Fetch.continueRequest', { requestId: event.requestId }).catch(error => { interceptionError = error; });
  });
  try {
    await b.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/upload?*' }] });
    await b.files('#imgFile', samples.map(file => file.file));
    await b.wait(() => held, '第一张图片的真实上传请求已发出', undefined, () => interceptionError);
    const queued = await b.wait(`(()=>{const rows=${pendingPhotos};return rows.length===3 ? rows : null})()`, '同一次选择的三张图片已排队');
    c.equal(queued.map(file => file.name).join(','), samples.map(file => file.name).join(','), '三张图片按选择顺序排队');
    c.equal(new Set(queued.map(file => file.id)).size, 3, '三张图片各有独立上传 ID');
    if (nativeReceipts) for (const { id } of queued) nativeReceipts.set(id, []);
    const cancelledId = queued[1].id, discard = `#attachments ${by('data-discard-image', cancelledId)}`;
    await b.click(discard);
    c.check(!await b.has(discard), '点击取消后中间图片的上传行消失');
    const after = await b.read(pendingPhotos);
    c.equal(after.filter(file => file.cancelled).map(file => file.id).join(','), cancelledId, '只取消选中的中间图片');
    c.equal(after.filter(file => !file.cancelled).map(file => file.id).join(','), [queued[0].id, queued[2].id].join(','), '首尾两张仍在同一上传批次');
    c.equal(await b.read('text.value'), draft, '取消图片时正文草稿逐字保留');
    await b.cdp.send('Fetch.continueRequest', { requestId: held });
    const attached = await b.wait(`!pendingImageUploads() ? ${composerAttachments} : null`, '同一批次的图片上传结束', undefined, () => interceptionError);
    c.equal(posts.map(file => file.name).join(','), [first.name, last.name].join(','), '首尾两张实际上传，中间图片未发出上传请求');
    c.equal(attached.length, 2, '取消后只保留两张实际附件');
    c.equal(new Set(attached.map(file => file.id)).size, 2, '保留的两张照片拥有不同附件 ID');
    let native;
    if (nativeReceipts) native = await checkNativePhotoIdentity(c, queued, attached, nativeReceipts);
    else {
      c.equal(attached.map(file => file.name).sort().join(','), [first.name, last.name].sort().join(','), '中继返回两张实际附件的正确身份');
      await b.wait(`(()=>{const images=[...document.querySelectorAll('#attachments img')];
        return images.length===2&&images.every(img=>img.complete&&img.naturalWidth===16&&img.naturalHeight===16)})()`, '保留两张可解码的缩略图');
    }
    c.equal(await b.read('text.value'), draft, '其余附件完成后草稿逐字保留');
    const evidence = { queued, cancelled: { name: cancelled.name, id: cancelledId }, posts, attached, ...(native && { native }) };
    b.steps.push({ action: 'composer-photo-cancellation', ...evidence });
    return evidence;
  } finally {
    try { await b.cdp.send('Fetch.disable'); }
    finally { b.cdp.handlers.delete('Fetch.requestPaused'); }
  }
}

async function checkProjectReference(c, file, draft) {
  const { b } = c, name = path.basename(file);
  const query = name.slice(0, -4);
  await c.input(`${draft} @${query}`);
  const index = await b.wait(`(()=>{
    const box=document.getElementById('mentionBox');
    if (box.hidden||box._request?.value!==${attr(`${draft} @${query}`)}) return null;
    const index=box._rows?.findIndex(row=>row.section==='files'&&row.label===${attr(name)}&&row.key===${attr(file)});
    return index>=0 ? {index} : null;
  })()`, 'Codex @ 补全返回同一真实项目文件');
  await b.click(`#mentionBox ${by('data-mi', index.index)}`);
  const refs = await b.read(composerReferences);
  c.equal(refs.length, 1, '实际选择后草稿含一条结构化文件引用');
  c.equal(refs[0].key, file, '文件引用指向本轮项目的真实绝对路径');
  c.equal(refs[0].section, 'files', '引用来自原生文件补全');
  c.equal(refs[0].trigger, '@', '草稿保留 @ 引用类型');
  c.equal(await b.read('text.value'), `${draft} @${name} `, '选择后正文和完整文件名同时保留');
  b.steps.push({ action: 'composer-project-reference', file, reference: refs[0] });
  return refs;
}

async function nativeComposerMessages(probe, target) {
  let thread;
  try {
    ({ thread } = await probe.request('thread/read', { threadId: target.thread, includeTurns: true }));
  } catch (error) {
    if (!error.message.includes(`thread ${target.thread} is not materialized yet`)
        || !error.message.includes('includeTurns is unavailable before first user message')) throw error;
    ({ thread } = await probe.request('thread/read', { threadId: target.thread, includeTurns: false }));
    thread.turns = [];
  }
  return { thread: thread.id, root: thread.cwd, turns: thread.turns.map(turn => turn.id),
    users: thread.turns.flatMap(turn => turn.items.filter(item => item.type === 'userMessage').map(item => item.id)) };
}

async function observeSend(c, target, attempt) {
  const { b } = c, { events, selection } = attempt;
  c.phaseDispatches.set(target, attempt);
  await b.click('#send');
  const sent = attempt.sent = await b.wait(() => b.events.slice(events).find(row => row.type === 'send'
    && row.sel === selection && row.requestId && row.operationId), '同一会话的真实发送请求');
  attempt.terminal = await b.wait(() => b.events.slice(events).find(row => row.sel === selection
    && row.requestId === sent.requestId && row.operationId === sent.operationId
    && (row.type === 'native-send-ack' || row.type === 'native-send-failed' && !row.unknown)),
  '同 requestId、operationId 和 selection 的终态回执');
  attempt.confirmed = true;
}

async function checkRejectedSend(c, { events, selection, sent, terminal }, expected) {
  const { b } = c;
  c.equal(terminal.type, 'native-send-failed', '中继明确拒绝本次发送');
  c.equal(terminal.message, expected, '中继报告本轮试验预期的确切失败原因');
  await b.wait(`!pendingSends.has(${attr(sent.requestId)})&&!pendingEchoes.some(e=>e.requestId===${attr(sent.requestId)})
    &&!document.getElementById('send').disabled`, '明确失败后清理本次待发状态并恢复发送按钮');
  const notice = await b.read("({error:document.getElementById('msg').classList.contains('err'),text:document.getElementById('msg').textContent})");
  c.check(notice.error && notice.text === expected, '页面显示这次实际发送失败');
  c.equal(b.events.slice(events).filter(row => row.type === 'send' && row.sel === selection).length, 1, '同一会话只发起一次发送');
  c.check(!b.events.slice(events).some(row => row.type === 'native-send-ack' && row.sel === selection
    && row.operationId === sent.operationId && row.requestId === sent.requestId), '失败操作没有对应的原生接受回执');
  return { sent, rejected: terminal, notice };
}

async function interruptSend(c, target, selection, photo) {
  const { b } = c, parked = photo.file + '.qa-' + randomUUID();
  const attempt = { events: b.events.length, selection };
  c.equal((await c.nativeSelection(target)).sel, selection, '发送前仍在本轮专用会话');
  const expected = `ENOENT: no such file or directory, open '${photo.file}'`;
  // Codex reads the staged image before issuing a native submit. Restore it as soon as the relay settles the attempt.
  renameSync(photo.file, parked);
  const movedAt = Date.now();
  let restoredAt;
  try {
    await observeSend(c, target, attempt);
  } finally {
    renameSync(parked, photo.file);
    restoredAt = Date.now();
    b.steps.push({ action: 'composer-send-photo-restored', attachmentId: photo.id, movedAt, restoredAt,
      sent: attempt.sent, terminal: attempt.terminal });
  }
  return { ...await checkRejectedSend(c, attempt, expected), attachmentId: photo.id, movedAt, restoredAt };
}

async function readRelayPhotos(c, selection, attached, samples) {
  const { dataDir } = c.options.registryConfig.relay;
  const device = await c.b.read('currentComputer()?.device');
  return Promise.all(attached.map(async ({ id, name }) => {
    c.check(/^[0-9a-f-]{36}$/.test(id), '照片具有本轮附件的 UUID');
    const dir = path.join(dataDir, 'uploads', id), file = path.join(dir, name);
    const record = JSON.parse(await fs.readFile(dir + '.json', 'utf8'));
    c.check(record.sel === selection && record.deviceId === device && record.name === name && record.path === file
      && record.complete && record.image && record.pending, '中继落盘照片属于本轮 QA 配对和原生会话');
    c.check(await fs.realpath(file) === file && (await fs.lstat(file)).isFile(), '只使用本轮上传的普通文件');
    const sha256 = digest(await fs.readFile(file));
    c.equal(sha256, samples.find(row => row.name === name).sha256, `中继照片字节与所选文件相同 ${name}`);
    return { id, name, file, sha256 };
  }));
}

async function checkRetainedPhotos(c, attached, photosOnRelay) {
  const identities = rows => rows.map(({ id, name }) => id + ':' + name).sort().join(',');
  c.equal(identities(await c.b.read(composerAttachments)), identities(attached), '发送失败后两张照片的 ID 和文件名均保留');
  for (const { file, name, sha256 } of photosOnRelay)
    c.equal(digest(await fs.readFile(file)), sha256, `失败后中继仍可读出同一张照片的原字节 ${name}`);
}

async function cleanupComposerPhotos(c, target, selection, samples, actionError, nativeReceipts) {
  const { b } = c, names = samples.map(file => file.name);
  try {
    await c.ensureCurrent(target);
    c.equal((await c.nativeSelection(target)).sel, selection, '只清理本轮会话的图片和草稿');
    for (const { id, name, cancelled } of await b.read(pendingPhotos)) {
      if (names.includes(name) && !cancelled) await b.click(`#attachments ${by('data-discard-image', id)}`);
    }
    if (nativeReceipts) await b.wait('!pendingImageUploads()', '本轮尚在上传的图片已结算或取消');
    const nativeIds = nativeReceipts && new Set([...nativeReceipts.values()].flat().map(row => row.attachmentId).filter(Boolean));
    const attached = nativeIds
      ? (await b.read('desktopAttachments')).filter(file => nativeIds.has(file.id))
      : (await b.read(composerAttachments)).filter(file => names.includes(file.name));
    const removedIds = [];
    for (const photo of attached) {
      let id = photo.id;
      if (nativeIds) {
        const current = await b.read('desktopAttachments');
        const exact = current.find(file => file.id === id && file.preview === photo.preview);
        // Cursor can replace the surviving attachment element after a removal.
        const matches = current.filter(file => file.preview && file.preview === photo.preview);
        c.check(exact || matches.length === 1, '只删除本轮同一张具有唯一预览的附件');
        id = (exact || matches[0]).id;
        if (id !== photo.id) b.steps.push({ action: 'composer-attachment-rekey', thread: target.thread,
          from: photo.id, to: id, previewSha256: digest(photo.preview) });
        await b.click(`#attachments ${by('data-remove-attachment', id)}`);
        await b.wait(`desktopAttachments.length===${current.length - 1}&&!desktopAttachments.some(file=>file.id===${attr(id)}
          ||${attr(photo.preview || '')}&&file.preview===${attr(photo.preview || '')})`, '本轮指定附件移除回执');
      } else await b.click(`#attachments ${by('data-remove-attachment', id)}`);
      removedIds.push(id);
    }
    await b.wait(nativeIds ? '!pendingImageUploads()&&!desktopAttachments.length'
      : `!pendingImageUploads()&&!desktopAttachments.some(file=>${JSON.stringify(names)}.includes(file.name))`, '本轮附件已从会话移除');
    await c.draft('');
    c.equal((await b.read(composerReferences)).length, 0, '本轮正文与引用已清空');
    b.steps.push({ action: 'composer-attachments-cleanup', thread: target.thread, attachments: removedIds });
  } catch (error) {
    if (!actionError) throw error;
    c.cleanup.errors.push({ thread: target.thread, composer: error.message });
  }
}

async function checkAttachmentsAndErrors(c, app) {
  const { b } = c, registry = c.options.registryConfig;
  if (!c.options.mobile || registry?.isolated === true || registry?.appUrl !== 'http://127.0.0.1:3939/' || process.platform !== 'linux')
    throw new Unavailable('请通过 official.mjs 使用已登记正式单机 QA 配对运行此场景');
  const target = await c.target(app, 'attachments-and-errors', true);
  await c.open(target);
  const { sel: selection, window } = await c.nativeSelection(target);
  if (window !== 'backend') throw new Unavailable('发送失败用例需要 Codex 后台原生会话');
  const { env } = registry.relay;
  const draft = c.marker + '-ATTACHMENTS';
  const reference = path.join(target.root, 'qa-compose-' + digest(draft).slice(0, 12) + '.txt');
  const samples = projectPhotos(target.root);
  const probe = new CodexClient({
    ...(env.CODEX_BIN !== undefined && { binary: () => codexBinary({ env }) }),
    spawnProcess: (bin, args, options) => spawn(bin, args, { ...options,
      env: { ...options.env, HOME: env.HOME, CODEX_HOME: env.CODEX_HOME } }),
  });
  let actionError;
  try {
    await probe.connect();
    const before = await nativeComposerMessages(probe, target);
    c.equal(before.thread, target.thread, '独立 Codex 原生回读确认本轮会话 ID');
    c.equal(before.root, target.root, '独立 Codex 原生回读确认本轮项目路径');
    c.equal(before.users.length, 0, '发送失败试验从新建原生会话开始');
    c.equal(await b.read('desktopAttachments.length'), 0, '新会话没有已有照片');
    c.equal(await b.read('text.value'), '', '新会话没有已有草稿');
    await Promise.all([fs.writeFile(reference, draft + '\n'), ...samples.map(file => fs.writeFile(file.file, file.bytes))]);
    await c.draft(draft);
    const upload = await checkMultiPhotoCancellation(c, selection, samples, draft);
    const refs = await checkProjectReference(c, reference, draft);
    const text = await b.read('text.value');
    const photosOnRelay = await readRelayPhotos(c, selection, upload.attached, samples);
    const failure = await interruptSend(c, target, selection, photosOnRelay[0]);
    c.equal(await b.read('text.value'), text, '真实发送失败后正文逐字保留');
    c.equal(JSON.stringify(await b.read(composerReferences)), JSON.stringify(refs), '发送失败后保留同一真实文件引用');
    const retained = await b.read('draftMentions.get(activeDraft)?.map(({key,section})=>({key,section}))');
    c.equal(JSON.stringify(retained), JSON.stringify(refs.map(({ key, section }) => ({ key, section }))), '当前会话的草稿登记仍保留同一文件引用');
    await checkRetainedPhotos(c, upload.attached, photosOnRelay);
    const after = await nativeComposerMessages(probe, target);
    c.equal(JSON.stringify(after), JSON.stringify(before), '独立 Codex 原生回读确认没有新增轮次、用户消息或重复投递');
    const screenshot = await b.screenshot('composer-attachments-after-send-error');
    return { project: target.projectRead, selection, upload, refs, failure, screenshot,
      draft: { length: text.length, sha256: digest(text) }, native: { method: 'thread/read', before, after },
      photos: photosOnRelay.map(({ id, name, sha256 }) => ({ id, name, sha256 })) };
  } catch (error) {
    actionError = error;
    throw error;
  } finally {
    probe.close();
    await cleanupComposerPhotos(c, target, selection, samples, actionError);
  }
}

async function checkCrossAgentAttachmentsAndErrors(c, app) {
  if (app === 'cursor')
    throw new Unavailable('Cursor 图片已进入原生输入框。发送前的活动会话检查缺少可重复控制的原生拒绝样本');
  if (app === 'devin')
    throw new Unavailable('Devin 原生输入框就绪及图片计数变化缺少可重复的发送前拒绝样本');
  const { b } = c, registry = c.options.registryConfig;
  if (!c.options.mobile || registry?.isolated === true || registry?.appUrl !== 'http://127.0.0.1:3939/' || process.platform !== 'linux')
    throw new Unavailable('请通过 official.mjs 使用已登记正式单机 QA 配对运行此场景');

  const client = new OpenCodeClient(registry.relay.env.OPENCODE_URL);
  const nativeGet = async (route, directory) => {
    try { return await client.request(route, { directory, signal: AbortSignal.timeout(c.options.timeout) }); }
    catch (error) { throw new Unavailable(`OpenCode 原生读取 ${route} 失败：${error.message}`); }
  };
  const { providers } = await nativeGet('/config/providers');
  const models = providers.flatMap(provider => Object.values(provider.models).map(model => ({
    id: `${provider.id}/${model.id}`, label: `${provider.name} / ${model.name}`,
    name: model.name, image: model.capabilities?.input?.image,
  })));
  const textModels = models.filter(model => model.image === false
    && models.filter(row => row.label === model.label).length === 1);
  if (!textModels.length) throw new Unavailable('OpenCode 原生目录没有可唯一定位且明确关闭图片输入的模型');

  const target = await c.target(app, 'attachments-and-errors', true);
  await c.open(target);
  await c.registerNativeSelection(target);
  const selection = c.nativeScopes.get(target);
  const choices = await c.menu('model');
  const available = choices.filter(row => !row.disabled && choices.filter(option => option.label === row.label).length === 1
    && textModels.some(model => model.label === row.label));
  const choice = available.find(row => row.checked) || available[0];
  if (!choice) throw new Unavailable('配对页模型菜单缺少可与 OpenCode 原生目录唯一对应的文本模型');
  if (!choice.checked) {
    await b.click(`#sheet [data-kind="model"]${by('data-label', choice.label)}`);
    await b.wait('!modelSwitchRequest', '选定 OpenCode 文本模型回执');
    c.check((await c.menu('model')).some(row => row.label === choice.label && row.checked && !row.disabled),
      'OpenCode 会话模型已回读为原生目录确认的文本模型');
  }
  await b.dismiss();
  const model = textModels.find(row => row.label === choice.label);
  const readMessages = async () => {
    const rows = await nativeGet(`/session/${target.thread}/message`, target.root);
    c.check(Array.isArray(rows) && rows.every(row => row.info.sessionID === target.thread), '原生消息列表属于本轮会话');
    return rows.map(({ info }) => ({ id: info.id, role: info.role }));
  };
  const thread = await nativeGet(`/session/${target.thread}`, target.root);
  c.equal(thread.id, target.thread, '独立 OpenCode 原生回读确认本轮会话 ID');
  c.equal(thread.directory, target.root, '独立 OpenCode 原生回读确认本轮项目路径');
  const before = await readMessages();
  c.equal(before.length, 0, '发送失败试验从新建 OpenCode 原生会话开始');
  c.equal(await b.read('desktopAttachments.length'), 0, '新会话没有已有照片');
  c.equal(await b.read('text.value'), '', '新会话没有已有草稿');

  const draft = `只回复 ${c.marker}-ATTACHMENTS，不要使用工具。`, samples = projectPhotos(target.root);
  let actionError, attempt;
  try {
    await Promise.all(samples.map(file => fs.writeFile(file.file, file.bytes)));
    await c.draft(draft);
    const upload = await checkMultiPhotoCancellation(c, selection, samples, draft);
    const photosOnRelay = await readRelayPhotos(c, selection, upload.attached, samples);
    await c.verifyNativeSelection(target);
    attempt = { events: b.events.length, selection };
    try { await observeSend(c, target, attempt); }
    catch (error) {
      if (!attempt.sent) throw error;
      throw new Unavailable(`OpenCode 原发送操作 ${attempt.sent.operationId} 缺少明确终态：${error.message}`);
    }
    const failure = await checkRejectedSend(c, attempt, `${model.name} 不支持图片，请更换模型或移除图片`);
    await c.verifyNativeSelection(target);
    c.equal(await b.read('text.value'), draft, '真实发送失败后正文逐字保留');
    await checkRetainedPhotos(c, upload.attached, photosOnRelay);
    const after = await readMessages();
    c.equal(JSON.stringify(after), JSON.stringify(before), '独立 OpenCode 原生回读确认没有新增消息或重复投递');
    return { project: target.projectRead, selection, model, upload, failure,
      screenshot: await b.screenshot('composer-attachments-after-send-error'),
      draft: { length: draft.length, sha256: digest(draft) }, native: { method: 'GET /session/{id}/message', before, after },
      photos: photosOnRelay.map(({ id, name, sha256 }) => ({ id, name, sha256 })) };
  } catch (error) {
    actionError = error;
    throw error;
  } finally {
    // For an uncertain dispatch, Context.cleanupSession looks up the original operation.
    if (!attempt || attempt.confirmed) await cleanupComposerPhotos(c, target, selection, samples, actionError);
  }
}

async function checkNativePhotoCancellation(c, app) {
  const target = await c.target(app, 'attachments-cancel', true);
  await c.open(target);
  const { sel: selection } = await c.nativeSelection(target);
  c.equal(await c.b.read('desktopAttachments.length'), 0, '专用会话没有旧附件');
  c.equal(await c.b.read('text.value'), '', '专用会话没有旧草稿');
  const samples = projectPhotos(target.root), draft = c.marker + '-ATTACHMENTS-CANCEL';
  const nativeReceipts = new Map();
  const stopObserving = observeNativePhotoUploads(c.b, nativeReceipts);
  let actionError;
  try {
    await Promise.all(samples.map(file => fs.writeFile(file.file, file.bytes)));
    await c.draft(draft);
    const upload = await checkMultiPhotoCancellation(c, selection, samples, draft, nativeReceipts);
    return { thread: target.thread, selection, upload };
  } catch (error) {
    actionError = error;
    throw error;
  } finally {
    try { await cleanupComposerPhotos(c, target, selection, samples, actionError, nativeReceipts); }
    finally { stopObserving(); }
  }
}

export default [
  { id: 'composer.codex-writer', title: '桌面进程持有会话时手机使用同一写入者发送', refs: ['F06', 'F16', 'F17'], mode: 'generate', apps: ['codex'], async run(c, app) {
    const { writerWindow, writerThread, writerRoot } = c.options.targets?.codex || {};
    const qaRoot = path.resolve('_shots/browser-tests') + path.sep;
    if (!writerWindow || !writerThread || typeof writerRoot !== 'string' || !writerRoot.startsWith(qaRoot)
        || !writerRoot.endsWith(path.join('projects', 'codex', 'writer'))
        || await fs.realpath(writerRoot).catch(() => '') !== writerRoot)
      throw new Unavailable('此场景需要明确指定由 Codex 桌面原生创建的本轮 QA 窗口、线程和测试目录');
    const page = (await codexWindows(CODEX_CDP_URL)).find(page => page.chatWs && page.pageId === writerWindow);
    if (!page) throw new Unavailable('指定的 Codex 桌面 QA 窗口未打开侧边栏');
    const native = new Cdp(page.chatWs);
    const probe = new CodexClient();
    try {
      await native.connect();
      if (await native.evaluate(helpersCall('codexThread()')) !== writerThread)
        throw new Unavailable('指定窗口未显示测试线程');
      const connection = helpersCall(`nativeSessionInfo('codex',${attr(writerThread)},'connection')`);
      const owner = await native.evaluate(connection);
      if (!owner?.loaded || !owner.visible || owner.cwd !== writerRoot)
        throw new Unavailable('未取得测试线程的原生桌面连接回执');
      await probe.connect();
      const readThread = async () => (await probe.request('thread/read', { threadId: writerThread, includeTurns: false })).thread;
      const thread = await readThread();
      if (thread.id !== writerThread || thread.cwd !== writerRoot || thread.originator !== 'codex_vscode')
        throw new Unavailable('原生线程记录未确认由桌面在指定 QA 目录创建');
      let resumed, writerLocked = false;
      try {
        resumed = await probe.request('thread/resume', { threadId: writerThread });
      } catch (error) {
        if (!/already has an active writer/.test(error.message)) throw error;
        writerLocked = true;
      }
      if (!writerLocked) {
        if (resumed?.thread?.id === writerThread) await probe.request('thread/unsubscribe', { threadId: writerThread });
        throw new Unavailable('独立原生进程未收到预期的桌面写入冲突回执');
      }
      c.check(writerLocked, '独立原生进程确认桌面测试线程已有写入锁');
      const target = c.owned.find(row => row.app === app && row.thread === writerThread)
        || { app, comp: c.computer, thread: writerThread, root: writerRoot, slot: 'writer', owned: true };
      if (!c.owned.includes(target)) {
        await fs.mkdir(path.join(c.workspaceDirectory, 'projects'), { recursive: true });
        c.owned.push(target);
        await c.persistResources();
      }
      await c.b.home();
      await c.open(target);
      c.check(await c.b.read(`viewSel.split('|')[1]===${attr(page.pageId)}`), '配对页绑定到实际桌面写入窗口');
      const marker = c.marker + '-WRITER', receipt = await c.send(target, `只回复 ${marker}，不要读写文件或运行工具。`);
      c.equal(receipt.pending, 0, '桌面持有时手机收到确定发送回执');
      c.equal(receipt.draftLength, 0, '发送成功清空手机草稿');
      c.check(await c.b.read(`lastChat.items.some(item=>item.k==='assistant'&&item.t?.includes(${attr(marker)}))`), '同一原生会话返回真实回复');
      const permissions = await c.menu('permission'), originalPermission = permissions.find(row => row.checked);
      c.check(!!originalPermission, '桌面原生权限菜单有当前选项');
      for (const label of ['Ask for approval', 'Approve for me', 'Full access', originalPermission.label]) {
        await c.b.click(`#sheet [data-kind="permission"]${by('data-label', label)}`);
        await c.b.wait('!menuPending', '桌面权限变更回执');
        if (label === 'Full access') {
          const request = await c.b.wait("lastChat.questions?.requests?.find(request=>request.id.startsWith('dialog:')&&/Full Access|完全访问/.test(request.text))", '原生完全访问确认卡片');
          const confirm = request.buttons.findIndex(button => /^(Confirm|确认)$/.test(button.label));
          c.check(confirm >= 0, '原生完全访问确认操作可见');
          await c.b.click(`#qnBar [data-request=${attr(request.id)}][data-action="${confirm}"]`);
          await c.b.wait(`!questionSubmissions.size&&!lastChat.questions?.requests?.some(row=>row.id===${attr(request.id)})`, '完全访问原生确认回执');
        }
        const actual = await c.menu('permission');
        c.check(actual.some(row => row.label === label && row.checked), '桌面写入者权限可切换：' + label);
      }
      await c.b.dismiss();
      const title = (c.marker + '-DESKTOP-WRITER').padEnd(60, '-'), card = await c.reveal(target);
      await c.b.hold(`${card} .ov-title`);
      await c.b.dialog(title, () => c.b.click('#sheet [data-agent-action="rename"]'));
      await c.b.wait(`ovRecs().some(row=>row.app==='codex'&&row.threadId===${attr(target.thread)}&&row.title===${attr(title)})`, '桌面写入者重命名回执');
      c.check((await c.overview()).sessions.some(row => row.threadId === target.thread && row.title === title), '重命名到达实际桌面写入者');
      c.equal((await readThread()).name, title, '原生线程持久记录保留完整 60 字符标题');
      const finalOwner = await native.evaluate(connection);
      c.check(finalOwner?.loaded && finalOwner.cwd === writerRoot, '原生桌面在发送和重命名后仍持有会话');
      return { thread: target.thread, window: page.pageId, nativeLoaded: owner.loaded, independentWriteLock: true };
    } finally {
      probe.close();
      native.close();
    }
  } },
  { id: 'composer.codex-release', title: '父子会话完成后释放写入权，退出 RA 后可被另一原生进程接管', refs: ['F06', 'F08', 'F17', 'S06'], mode: 'generate', apps: ['codex'], async run(c, app) {
    const target = await c.target(app, 'release', true); await c.open(target);
    await c.send(target, '这是会话释放验收。请用 spawn_agent 创建一个子 Agent，让它只回复 CHILD_DONE，不运行命令或修改文件；用 wait 等待它完成，不调用 close_agent；你最后只回复 PARENT_DONE。');
    const probe = new CodexClient();
    let owned, timer;
    try {
      await probe.connect();
      const { thread } = await probe.request('thread/read', { threadId: target.thread, includeTurns: true });
      const children = [...new Set(thread.turns.flatMap(turn => turn.items).filter(item => item.type === 'collabAgentToolCall').flatMap(item => item.receiverThreadIds))];
      c.check(children.length > 0, '实际生成了原生子 Agent');
      c.check(!thread.turns.some(turn => turn.status === 'inProgress'), '父会话已完成');
      await c.b.home();
      const releasedAfterMs = {};
      for (const id of [...children, target.thread]) {
        const started = Date.now(), deadline = started + c.options.timeout;
        let resumed;
        while (!resumed) {
          try { resumed = await probe.request('thread/resume', { threadId: id }); }
          catch (error) {
            if (!/already has an active writer/.test(error.message) || Date.now() >= deadline) throw error;
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        }
        owned = id; releasedAfterMs[id] = Date.now() - started;
        c.equal(resumed.thread.id, id, '另一原生进程实际取得写入权：' + id);
        const closed = new Promise((resolve, reject) => {
          const changed = packet => { if (packet.method === 'thread/closed' && packet.params.threadId === id) { probe.off('notification', changed); resolve(); } };
          probe.on('notification', changed);
          timer = setTimeout(() => { probe.off('notification', changed); reject(new Error('接管验收进程未收到原生关闭确认')); }, c.options.timeout);
        });
        await probe.request('thread/unsubscribe', { threadId: id }); await closed; clearTimeout(timer); owned = null;
      }
      await c.open(target);
      const choices = await c.menu('permission');
      c.check(choices.length === 3, '接管并释放后，RA 权限菜单仍完整'); await c.b.dismiss();
      return { thread: target.thread, children, writerReleased: true, releasedAfterMs };
    } finally {
      clearTimeout(timer);
      if (owned) await probe.request('thread/unsubscribe', { threadId: owned });
      probe.close();
    }
  } },
  { id: 'composer.drafts', title: '正文和卡片草稿、A/B 隔离', refs: ['F06'], mode: 'write', apps: true, async run(c, app) {
    const a = await c.target(app, 'A', true), b = await c.target(app, 'B', true);
    const av = c.marker + '-A', bv = c.marker + '-B';
    await c.open(a); await c.draft(av); await c.open(b); await c.draft(bv); await c.open(a);
    c.equal(await c.b.read('text.value'), av, '返回 A 保留 A 草稿');
    const card = await c.expand(a); c.equal(await c.b.read(`document.querySelector(${attr(card + ' [data-ov-input]')}).value`), av, '卡片与正文共享同一草稿');
    const edited = av + '-card'; await c.draft(edited, `${card} [data-ov-input]`); await c.open(a);
    c.equal(await c.b.read('text.value'), edited, '卡片编辑同步正文'); await c.draft('');
    await c.open(b); c.equal(await c.b.read('text.value'), bv, '卡片编辑未覆盖 B'); await c.draft('');
    return { a: a.thread, b: b.thread, mirrored: true };
  } },
  { id: 'composer.send', title: '真实发送、回执、草稿清空与重进', refs: ['F06', 'F16', 'F17'], mode: 'generate', apps: true, async run(c, app) {
    const target = await c.target(app, 'A', true); await c.open(target);
    const marker = c.marker + '-SEND-' + app, prompt = `只回复 ${marker}，不读写文件、不运行命令。`;
    const result = await c.send(target, prompt);
    c.equal(result.pending, 0, '发送有确定回执'); c.equal(result.draftLength, 0, '发送成功清空本轮草稿');
    const reply = await c.b.wait(`lastChat.items.some(i=>i.k==='assistant'&&i.t?.includes(${attr(marker)}))`, '收到原生回复正文', c.options.generationTimeout);
    c.check(reply, '收到原生回复正文');
    await c.open(target); c.equal(await c.b.read('text.value'), '', '重进没有已发送草稿残留');
    if (await c.b.read("document.getElementById('composerFold').getAttribute('aria-expanded')==='false'")) await c.b.click('#composerFold');
    await c.b.click('#inputPrev'); c.equal(await c.b.read('text.value'), prompt, '输入历史逐字保留已发送原文');
    await c.draft(marker + '-NEXT');
    c.equal(await c.b.read('draftAckRevision'), await c.b.read('draftRevision'), '发送后的下一条草稿获得原生回执');
    await c.draft(''); return result;
  } },
  { id: 'composer.fold', title: '横竖屏输入框折叠保留未发草稿', refs: ['F06', 'F15', 'R03'], mode: 'write', apps: true, async run(c, app) {
    const target = await c.target(app, 'fold', true); await c.open(target);
    const value = c.marker + '-FOLD', sizes = [];
    try { for (const [width, height] of [[402, 874], [874, 402]]) {
      await c.b.viewport(width, height);
      if (await c.b.read("document.getElementById('composerFold').getAttribute('aria-expanded')==='false'")) await c.b.click('#composerFold');
      await c.draft(value); await c.b.click('#composerFold');
      c.equal(await c.b.read("document.getElementById('composerFold').getAttribute('aria-expanded')"), 'false', '手动收起输入框');
      await c.b.click('#composerFold'); c.equal(await c.b.read('text.value'), value, '展开后草稿逐字保留');
      sizes.push({ width, height });
    } } finally {
      if (await c.b.read("document.getElementById('composerFold').getAttribute('aria-expanded')==='false'")) await c.b.click('#composerFold');
      await c.draft(''); await c.b.viewport(c.original.width, c.original.height);
    }
    return { sizes };
  } },
  { id: 'composer.card-send', title: '卡片发送使用同一回执并进入正文', refs: ['F03', 'F06'], mode: 'generate', apps: true, async run(c, app) {
    const target = await c.target(app, 'A', true);
    if (c.options.targets?.[app]?.model) { await c.open(target); await c.selectSendModel(target); }
    const card = await c.expand(target), events = c.b.events.length;
    const marker = c.marker + '-CARD-' + app;
    await c.draft(`只回复 ${marker}，不要运行工具。`, `${card} [data-ov-input]`);
    await c.b.click(`${card} [data-ov="send"]`);
    const send = await c.b.wait(() => c.b.events.slice(events).find(event => event.type === 'send'), '卡片发送请求');
    await c.b.wait(`!pendingSends.has(${attr(send.requestId)})&&lastChat?.thread===${attr(target.thread)}&&lastChat.items.some(i=>i.k==='human'&&i.t?.includes(${attr(marker)}))`, '卡片原生接受', c.options.timeout);
    c.equal(await c.b.read(`document.querySelector(${attr(card + ' [data-ov-input]')}).value`), '', '卡片发送清空自己的草稿');
    await c.open(target); c.check(await c.b.read(`lastChat.items.some(i=>i.k==='human'&&i.t?.includes(${attr(marker)}))`), '正文出现同一条原生消息');
    await c.b.wait('!lastChat.busy', '卡片生成结束', c.options.generationTimeout); return { thread: target.thread };
  } },
  { id: 'composer.long-history', title: '长文本发送与输入历史不增加斜杠', refs: ['F06', 'F07'], mode: 'generate', apps: ['codex'], async run(c, app) {
    const target = await c.target(app, 'A', true); await c.open(target);
    const value = c.marker + '\n' + '这是用于核对长文本的测试数据，不需要执行。\n'.repeat(150) + '只回复 RECEIVED';
    await c.send(target, value);
    if (await c.b.read("document.getElementById('composerFold').getAttribute('aria-expanded')==='false'")) await c.b.click('#composerFold');
    await c.b.wait('!document.getElementById("inputPrev").hidden', '原生输入历史已出现');
    await c.b.click('#inputPrev');
    c.equal(await c.b.read('text.value'), value, '取回的长文本和原输入逐字相同');
    c.check(await c.b.read(`lastChat.items.some(i=>i.k==='human'&&i.t?.trim()===${attr(value.trim())})`), '原生正文未追加斜杠或换行转义');
    await c.draft(''); return { characters: value.length };
  } },
  { id: 'composer.image-only', title: '纯图片发送有缩略图和确定回执', refs: ['F06', 'F11', 'R10'], mode: 'generate', apps: true, async run(c, app) {
    const target = await c.target(app, 'image-only', true);
    await c.open(target);
    const ready = c.marker + '-IMAGE-READY', done = c.marker + '-IMAGE-DONE';
    // Keep the attachment under test a genuinely text-free native message.
    // Condition the dedicated thread so the next image does not start tools.
    await c.send(target, `Image transport test. Do not use any tools or access files or the web. Reply only ${ready} now. For the next message, if you receive one image with no text, reply only ${done} and do nothing else.`);
    await c.b.wait(`lastChat?.thread===${attr(target.thread)}&&lastChat.items.some(i=>i.k==='assistant'&&i.t?.trim()===${attr(ready)})`,
      '模型已确认纯图片验收指令');
    await c.draft('');
    const image = path.resolve(c.directory, 'pixel.png');
    await fs.writeFile(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFElEQVR4nGPYQiJgGNUwqmH4agAAE4UcH7xKE4UAAAAASUVORK5CYII=', 'base64'));
    await c.b.files('#imgFile', [image]);
    await c.b.wait('!pendingImageUploads()&&desktopAttachments.length>0&&desktopAttachments.every(f=>!f.pending)', '原生图片附加及上传回执');
    c.check(await c.b.read("document.querySelectorAll('#attachments img').length>0"), '发送前显示真实图片缩略图');
    const result = await c.send(target, '', { complete: false });
    c.equal(result.draftLength, 0, '纯图完成后无草稿残留');
    const id = result.ids[0];
    await c.b.wait(`(()=>{
      if(lastChat?.thread!==${attr(target.thread)})return null;
      const rows=lastChat.items, at=rows.findIndex(i=>i.i===${attr(id)}&&i.k==='human'&&!i.t?.trim()&&i.images?.length===1);
      if(at<0||lastChat.busy)return null;
      const end=rows.findIndex((i,n)=>n>at&&i.k==='human');
      return rows.slice(at+1,end<0?rows.length:end).some(i=>i.k==='assistant'&&i.t?.trim()===${attr(done)});
    })()`, '同一条原生纯图消息收到指定回复且页面空闲', c.options.generationTimeout);
    return result;
  } },
  { id: 'composer.attachments-and-errors', title: '多图排队与单图取消、项目文件补全、发送失败保留草稿',
    refs: ['F06', 'F11', 'R10'], mode: 'write', apps: ['codex'], run: checkAttachmentsAndErrors },
  { id: 'composer.attachments-and-errors-cross-agent', title: '多图取消及明确发送拒绝后保留正文与附件',
    refs: ['F06', 'F11', 'R10'], mode: 'write', apps: ['cursor', 'devin', 'opencode'], run: checkCrossAgentAttachmentsAndErrors },
  { id: 'composer.attachments-cancel', title: '三图实际上传时取消一张并保留草稿',
    refs: ['F06', 'F11', 'R10'], mode: 'write', apps: ['cursor', 'devin'], run: checkNativePhotoCancellation },
  { id: 'composer.queue', title: '排队、编辑和删除', refs: ['F06'], mode: 'generate', apps: ['codex', 'cursor', 'devin'], async run(c, app) {
    const target = await c.target(app, 'queue', true); await c.open(target);
    if (app === 'devin') {
      const capability = await c.b.read('lastChat.devinActions?.queue || null');
      if (!capability?.available) throw new Unavailable(capability?.reason || '未得到 Devin 该会话的原生队列能力');
    }
    await c.send(target, `不要使用工具、执行命令或修改文件。先写出 ${c.marker}，然后逐行输出数字 1 到 120，每个数字单独一行。`, { complete: false });
    if (!await c.b.read("lastChat.busy&&document.getElementById('send').getAttribute('aria-label')===I18N.tr('排队')"))
      throw new Unavailable('原生生成已结束或当前不提供排队窗口；没有制造假排队');
    const marker = c.marker + '-QUEUED', beforeQueue = c.b.events.length, sel = await c.b.read('viewSel');
    await c.draft(`只回复 ${marker}`);
    await c.b.click('#send');
    const queued = await c.b.wait(`lastChat.queued?.find(q=>q.t?.includes(${attr(marker)}))||null`, '原生队列接受', undefined, () => {
      const events = c.b.events.slice(beforeQueue);
      const sent = events.find(row => row.type === 'send' && row.sel === sel && row.when === 'queue');
      const failure = sent && events.find(row => row.type === 'native-send-failed' && row.sel === sel
        && row.requestId === sent.requestId && row.operationId === sent.operationId && !row.unknown);
      return failure && Object.assign(new Error(failure.message), { kind: 'native-rejection' });
    });
    const draft = app === 'codex' ? c.marker + '-UNSENT-DRAFT' : '';
    if (draft) await c.draft(draft);
    if (!await c.b.has(`#queueBar ${by('data-q', queued.id)}[data-a="edit"]`)) await c.b.click('#queueBar [data-qfold]');
    await c.b.click(`#queueBar ${by('data-q', queued.id)}[data-a="edit"]`);
    if (app === 'devin') {
      await c.b.wait(`text.value.includes(${attr(marker)})&&!lastChat.queued?.some(q=>q.id===${attr(queued.id)})`, 'Devin 原生取回');
      c.check(await c.b.read("document.getElementById('msg').textContent.includes('取回')"), 'Devin 提示取回而非仍已排队');
      c.check(await c.b.read(`text.value.includes(${attr(marker)})`), '取回输入框后明确需要重新发送'); await c.draft('');
    } else {
      await c.b.wait("!document.getElementById('qEdit').disabled", '完整队列内容');
      await c.b.fill('#qEdit', `只回复 ${marker}-EDIT`); await c.b.click('#qSave');
      await c.b.wait(`lastChat.queued?.some(q=>q.id===${attr(queued.id)}&&q.t?.includes('-EDIT'))`, '原生队列修改');
      c.check(await c.b.read(`lastChat.queued.some(q=>q.id===${attr(queued.id)})`), '修改保持原队列身份');
      if (draft) c.equal(await c.b.read('text.value'), draft, '原位修改队列不覆盖正文草稿');
      await c.b.dismiss(); await c.b.click(`#queueBar ${by('data-q', queued.id)}[data-a="remove"]`);
      if (await c.b.has('#askOk')) await c.b.click('#askOk');
      await c.b.wait(`!lastChat.queued?.some(q=>q.id===${attr(queued.id)})`, '队列删除确认');
    }
    if (draft) await c.draft('');
    await c.b.dismiss(); await c.finishGeneration(target, '原执行结束');
    c.check(await c.b.read(`!lastChat.items.some(i=>i.k==='human'&&i.t?.includes(${attr(marker)}))`), '删除或取回的队列未误执行');
    return { queue: queued.id, action: app === 'devin' ? 'take-out' : 'edit-remove' };
  } },
  { id: 'composer.ime', title: '真实手机组合输入与软键盘', refs: ['F06', 'F15'], mode: 'manual',
    reason: 'Chrome 自动输入不能替代手机中文输入法、回车和系统软键盘。' },
];
