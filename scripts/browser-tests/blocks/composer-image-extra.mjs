import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { Unavailable } from '../browser.mjs';
import { attr, by } from '../context.mjs';

const editor = '#imageEditor';
const button = action => `${editor} ${by('data-edit', action)}`;
const canvas = editor + ' canvas';
const attachments = 'desktopAttachments.map(({id,name,size})=>({id,name,size}))';
const references = 'mentionsFor(text.value).mentions || []';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

function pngFixture(width, height, colors) {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4), sum = Buffer.alloc(4);
    const body = Buffer.concat([Buffer.from(type), data]);
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = 1 + width * 3, pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const color = colors[2 * Number(y >= height / 2) + Number(x >= width / 2)];
    pixels.set(color, y * stride + 1 + x * 3);
  }
  return Buffer.concat([pngSignature, chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

// Observe the existing signed socket and preserve Browser's own event collectors.
function wire(b, select) {
  const rows = [];
  const restore = ['Sent', 'Received'].map(direction => {
    const event = 'Network.webSocketFrame' + direction, previous = b.cdp.handlers.get(event);
    b.cdp.on(event, frame => {
      previous?.(frame);
      if (frame.response.opcode !== 1) return;
      const raw = frame.response.payloadData;
      let message;
      try { message = JSON.parse(direction === 'Sent' ? raw.slice(raw.indexOf('\n') + 1) : raw); }
      catch { return; }
      const result = select(direction, message);
      if (result) rows.push({ direction, socket: frame.requestId, at: Date.now(), ...result });
    });
    return () => previous ? b.cdp.on(event, previous) : b.cdp.handlers.delete(event);
  });
  return { rows, close: () => restore.forEach(fn => fn()) };
}

async function ownedBackend(c, app, slot) {
  const parking = await c.target(app);
  const target = await c.target(app, slot, true);
  c.cleanupParking.set(target, parking);
  await c.ensureCurrent(target);
  const { sel, window } = await c.nativeSelection(target);
  if (window !== 'backend') throw new Unavailable('此场景需要本轮新建的 Codex 后台原生会话');
  return { target, sel };
}

async function chooseImages(b, files) {
  const event = 'Page.fileChooserOpened';
  let opened;
  b.cdp.on(event, row => { opened = row; });
  try {
    await b.cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
    await b.click('#img');
    await b.click('#sheet.open [data-image-choice="edit"]');
    const { backendNodeId } = await b.wait(() => opened?.mode === 'selectMultiple' && opened.backendNodeId && opened, '已触发真实多图选择器');
    const { node } = await b.cdp.send('DOM.describeNode', { backendNodeId });
    if (!node.attributes.some((value, index) => index % 2 === 0 && value === 'id' && node.attributes[index + 1] === 'imgFile'))
      throw new Error('图片选择器未绑定到输入框的真实文件控件');
    await b.files('#imgFile', files);
  } finally {
    try { await b.cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }); }
    finally { b.cdp.handlers.delete(event); }
  }
}

function raster(source, points) {
  const width = source.naturalWidth || source.width, height = source.naturalHeight || source.height;
  const surface = source instanceof HTMLCanvasElement ? source : document.createElement('canvas');
  if (surface !== source) {
    surface.width = width;
    surface.height = height;
    surface.getContext('2d').drawImage(source, 0, 0);
  }
  const ctx = surface.getContext('2d');
  const pixels = points.map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data]);
  return crypto.subtle.digest('SHA-256', ctx.getImageData(0, 0, width, height).data).then(hash => ({
    width, height, pixels, hash: [...new Uint8Array(hash)].map(n => n.toString(16).padStart(2, '0')).join(''),
  }));
}

const readCanvas = (b, points = []) => b.read(`(${raster})(document.querySelector(${attr(canvas)}),${JSON.stringify(points)})`);
const canvasSize = (width, height) => `document.querySelector(${attr(canvas + ':not([hidden])')})?.width===${width}
  &&document.querySelector(${attr(canvas)})?.height===${height}`;
const imageTurn = (b, index, width, height) => b.wait(`document.querySelector('#imageEditor [data-count]')?.textContent===${attr(index + ' / 2')}&&${canvasSize(width, height)}`, '编辑器显示指定图片和像素尺寸');
const dimensions = image => `${image.width}×${image.height}`;

async function dragCanvas(b, from, to) {
  await b.position(canvas);
  const { left, top, scaleX, scaleY } = await b.read(`(()=>{
    const c=document.querySelector(${attr(canvas)}),r=c.getBoundingClientRect();
    return {left:r.left,top:r.top,scaleX:r.width/c.width,scaleY:r.height/c.height};
  })()`);
  const point = ([x, y]) => ({ x: left + x * scaleX, y: top + y * scaleY });
  b.steps.push({ action: 'image-editor-touch-drag', from, to });
  await b.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(from)] });
  try {
    for (const fraction of [.5, 1]) {
      const position = from.map((start, axis) => start + (to[axis] - start) * fraction);
      await b.cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(position)] });
    }
    // Release a stationary finger so Chrome does not treat the following tap as a fling cancellation.
    await new Promise(resolve => setTimeout(resolve, 130));
  } finally {
    await b.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
}

function imageWire(b, sel) {
  return wire(b, (direction, m) => {
    if (direction === 'Sent' && m.sel === sel && m.t === 'image')
      return { type: m.t, id: m.uploadId, client: m.clientImageId, replace: m.replace };
    if (direction === 'Sent' && m.sel === sel && m.t === 'removeAttachment') return { type: m.t, id: m.id };
    if (direction === 'Received' && m.t === 'imageDone')
      return { type: m.t, id: m.attachmentId, client: m.clientImageId, ok: m.ok, cancelled: m.cancelled };
    if (direction === 'Received' && m.sel === sel && m.t === 'attachments')
      return { type: m.t, ids: m.list.map(row => row.id) };
  });
}

async function savedImage(c, rows, sample, expected, storage, replace = '') {
  const { b } = c;
  const attachment = await b.wait(`(${attachments}).find(f=>f.name===${attr(sample.name)}&&f.id!==${attr(replace)})`, '附件栏收到指定图片');
  const request = await b.wait(() => rows.find(row => row.type === 'image' && row.id === attachment.id), '找到该附件的实际图片上传指令');
  c.equal(request.replace, replace, '保存指令对应正确的原附件 ID');
  c.check(/^[a-f0-9-]{36}$/i.test(request.id) && /^[a-f0-9-]{36}$/i.test(request.client), '上传与本地图片拥有各自的 UUID');
  const receipt = await b.wait(() => rows.find(row => row.type === 'imageDone' && row.socket === request.socket && row.client === request.client), '同连接和客户端图片 ID 的上传回执');
  c.check(receipt.ok && !receipt.cancelled && receipt.id === attachment.id, '图片上传回执确认附件栏的同一 ID');
  const file = path.join(storage.root, attachment.id, sample.name);
  const meta = JSON.parse(await fs.readFile(path.dirname(file) + '.json', 'utf8'));
  c.check(meta.deviceId === storage.device && meta.sel === storage.sel && meta.path === file && meta.clientImageId === request.client
    && meta.name === sample.name && meta.type === 'image/png' && meta.image && meta.complete && meta.pending, '落盘图片属于本轮设备、会话和上传指令');
  const bytes = await fs.readFile(file), hash = sha256(bytes);
  c.check(bytes.subarray(0, 8).equals(pngSignature), '实际落盘附件是 PNG');
  c.equal(bytes.length, attachment.size, '附件栏大小与实际落盘字节一致');
  const preview = await b.wait(`(async()=>{
    const img=document.querySelector(${attr('#attachments ' + by('data-edit-attachment', attachment.id))})?.parentElement.querySelector('img');
    if(!img?.complete||!img.naturalWidth)return null;
    const data=await (await fetch(img.currentSrc)).arrayBuffer();
    const digest=await crypto.subtle.digest('SHA-256',data);
    return {hash:[...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,'0')).join(''),raster:await (${raster})(img,[])};
  })()`, '附件栏真实图片已解码');
  c.equal(preview.hash, hash, '附件缩略图与实际落盘 PNG 字节完全一致');
  c.equal(dimensions(preview.raster), dimensions(expected), '保存后的实际图片具有预期尺寸');
  if (expected.hash) {
    c.equal(preview.raster.hash, expected.hash, '已保存 PNG 的所有像素与编辑器一致');
    c.check(hash !== sample.hash, '编辑后的 PNG 字节发生变化');
  } else c.equal(hash, sample.hash, '未编辑图片保留所选原图的精确字节');
  return { ...attachment, request, receipt, sha256: hash, raster: preview.raster };
}

async function closeEditor(b) {
  if (await b.has(editor + '[open]')) {
    const event = 'Page.javascriptDialogOpening';
    let confirmation;
    b.cdp.on(event, () => {
      confirmation = b.cdp.send('Page.handleJavaScriptDialog', { accept: true }).then(() => null, error => error);
    });
    try {
      await b.click(button('cancel'));
      const error = await confirmation;
      if (error) throw error;
    } finally { b.cdp.handlers.delete(event); }
  }
  await b.wait(`!document.querySelector(${attr(editor)})`, '图片编辑器已关闭');
}

async function imageEditing(c, app) {
  const { b } = c, dataDir = c.options.registryConfig?.relay?.dataDir;
  if (!b.mobile || !dataDir) throw new Unavailable('图片字节核对需要已登记的本机触控浏览器和中继数据目录');
  const { target, sel } = await ownedBackend(c, app, 'image-editor');
  c.equal(await b.read('desktopAttachments.length'), 0, '本轮新会话的附件栏起始为空');
  const storage = { root: path.join(dataDir, 'uploads'), device: await b.read('currentComputer()?.device'), sel };
  const colors = [[20, 120, 200], [21, 170, 90], [82, 35, 172], [220, 172, 32]];
  const draft = c.marker + '-IMAGE-EDITOR';
  const directory = await fs.mkdtemp(path.resolve(c.directory, 'image-editor-'));
  const samples = [[160, 96, colors], [112, 72, colors.toReversed()]].map(([width, height, palette], index) => {
    const name = `qa-editor-${index + 1}-${sha256(draft).slice(0, 10)}.png`;
    const bytes = pngFixture(width, height, palette);
    return { width, height, name, file: path.join(directory, name), bytes, hash: sha256(bytes) };
  });
  const [first, second] = samples, files = samples.map(sample => sample.file);
  const trace = imageWire(b, sel);
  let failure;
  try {
    await Promise.all(samples.map(sample => fs.writeFile(sample.file, sample.bytes)));
    await c.draft(draft);
    await chooseImages(b, files);
    await imageTurn(b, 1, first.width, first.height);
    await dragCanvas(b, [158, 94], [126, 78]);
    c.check(await b.has(button('undo') + ':enabled'), '拖动裁剪框以后可撤销');
    const draw = editor + ' [data-tool="draw"]';
    await b.click(draw);
    await b.wait(`document.querySelector(${attr(draw)})?.getAttribute('aria-pressed')==='true'`, '裁剪后实际切换至画笔模式');
    const cropped = await readCanvas(b, [[39, 20], [120, 72]]);
    c.equal(dimensions(cropped), '128×80', '裁剪保留拖动后框内的尺寸');
    c.equal(JSON.stringify(cropped.pixels), JSON.stringify([[...colors[0], 255], [...colors[3], 255]]), '裁剪保留框内的原图像素');
    await dragCanvas(b, [24, 20], [56, 20]);
    await b.click(button('undo'));
    await b.wait(`document.querySelector(${attr(button('redo'))})?.disabled===false`, '实际撤销画笔后可重做');
    c.equal((await readCanvas(b)).hash, cropped.hash, '撤销画笔后逐像素恢复裁剪图');
    await b.click(button('redo'));
    c.equal((await readCanvas(b, [[39, 20]])).pixels[0].join(','), '255,51,51,255', '重做恢复实际红色笔迹像素');
    await b.click(button('more'));
    await b.click(button('rotate'));
    const edited = await readCanvas(b, [[59, 39], [7, 120]]);
    c.equal(dimensions(edited), '80×128', '旋转交换裁剪图宽高');
    c.equal(edited.pixels[0].join(','), '255,51,51,255', '笔迹随图片顺时针旋转到对应坐标');
    c.equal(edited.pixels[1].join(','), [...colors[3], 255].join(','), '原图像素随图片旋转到对应坐标');
    await b.click(button('next'));
    await imageTurn(b, 2, second.width, second.height);
    c.check(await b.has(button('undo') + ':disabled'), '第二张图有独立的撤销栈');
    c.equal((await readCanvas(b, [[12, 12]])).pixels[0].join(','), [...colors[3], 255].join(','), '第二张保持自己的像素内容');
    await b.click(button('prev'));
    await imageTurn(b, 1, edited.width, edited.height);
    c.equal((await readCanvas(b)).hash, edited.hash, '切回第一张保留全部编辑像素');
    const screenshot = await b.screenshot('composer-image-before-save');
    await b.click(button('save'));
    await b.wait(`!document.querySelector('#imageEditor')&&!pendingImageUploads()`, '批量保存完成并收到图片上传回执');
    const [saved, original] = await Promise.all([
      savedImage(c, trace.rows, first, edited, storage), savedImage(c, trace.rows, second, { width: second.width, height: second.height }, storage),
    ]);
    c.check(saved.id !== original.id && saved.request.client !== original.request.client, '两张图的附件和上传身份各自独立');

    const editSaved = '#attachments ' + by('data-edit-attachment', saved.id);
    const beforeCancel = trace.rows.length;
    await b.click(editSaved);
    await b.wait(canvasSize(80, 128), '已附加图片可再次编辑');
    await b.click(button('more'));
    await b.click(button('rotate'));
    await b.wait(canvasSize(128, 80), '再次编辑已产生不同尺寸');
    await b.click(button('original'));
    await b.wait(`!document.querySelector('#imageEditor')`, '取消已附加图片的编辑');
    const kept = await savedImage(c, trace.rows, first, edited, storage);
    c.equal(kept.id, saved.id, '取消编辑保留原附件 ID');
    c.check(!trace.rows.slice(beforeCancel).some(row => row.type === 'image'), '取消编辑没有另发上传指令');

    await b.click(editSaved);
    await b.wait(canvasSize(80, 128), '重开后仍是先前保存尺寸');
    await b.click(editor + ' [data-tool="draw"]');
    await b.click(button('more'));
    await b.click(button('rotate'));
    const rotatedAgain = await readCanvas(b, [[88, 59]]);
    c.equal(rotatedAgain.pixels[0].join(','), '255,51,51,255', '再次保存前，笔迹仍随图片旋转');
    await b.click(button('save'));
    await b.wait(`!document.querySelector('#imageEditor')&&!pendingImageUploads()`, '替换上传已经完成');
    const replacement = await savedImage(c, trace.rows, first, rotatedAgain, storage, saved.id);
    c.equal((await b.read(attachments)).map(row => row.id).sort().join(','), [original.id, replacement.id].sort().join(','), '保存只替换编辑的图片并保留另一张');
    c.equal(await fs.stat(path.join(storage.root, saved.id + '.json')).then(() => '存在', error => error.code), 'ENOENT', '被替换的中继附件已删除');

    const beforeBatchCancel = trace.rows.length;
    await chooseImages(b, files);
    await imageTurn(b, 1, first.width, first.height);
    await b.click(button('more'));
    await b.click(button('rotate'));
    await b.dialog(false, () => b.click(button('cancel')));
    await b.wait(canvasSize(first.height, first.width), '拒绝取消确认后保留此批编辑');
    await b.dialog(true, () => b.click(button('cancel')));
    await b.wait(`!document.querySelector('#imageEditor')&&!pendingImageUploads()`, '同意取消后退出本轮图片暂存');
    c.check(!trace.rows.slice(beforeBatchCancel).some(row => row.type === 'image'), '编辑器取消整批图片后没有上传指令');
    c.equal((await b.read(attachments)).map(row => row.id).sort().join(','), [original.id, replacement.id].sort().join(','), '取消整批编辑保留已经保存的两张图片');
    c.equal(await b.read('text.value'), draft, '整个图片编辑流程保留正文草稿');
    return { selection: sel, cropped, edited, saved, original, replacement, screenshot };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await closeEditor(b);
      c.equal((await c.nativeSelection(target)).sel, sel, '在本轮原生会话清理图片');
      const names = samples.map(row => row.name);
      for (const id of await b.read(`[...imageUploads].filter(([,f])=>f.sel===${attr(sel)}&&!f.cancelled&&${JSON.stringify(names)}.includes(f.name)).map(([id])=>id)`))
        await b.click('#attachments ' + by('data-discard-image', id));
      await b.wait('!pendingImageUploads()', '本轮图片上传已结算或取消');
      const owned = (await b.read(attachments)).filter(row => names.includes(row.name));
      for (const { id } of owned) {
        const start = trace.rows.length;
        await b.click('#attachments ' + by('data-remove-attachment', id));
        await b.wait(() => {
          const rows = trace.rows.slice(start);
          const request = rows.find(row => row.type === 'removeAttachment' && row.id === id);
          return request && rows.find(row => row.type === 'attachments' && row.socket === request.socket && !row.ids.includes(id));
        }, '同连接原生附件列表确认删除本轮图片');
        c.equal(await fs.stat(path.join(storage.root, id + '.json')).then(() => '存在', error => error.code), 'ENOENT', '清理后中继图片索引已移除');
      }
      await c.draft('');
    } catch (error) {
      if (!failure) throw error;
      c.cleanup.errors.push({ thread: target.thread, composer: error.message });
    } finally {
      trace.close();
      await fs.rm(directory, { recursive: true, force: true });
    }
  }
}

// Delay delivery to the page only. CDP still observes the original WebSocket
// frames and the relay receives each real command normally.
function deferSendReceipt(selection, original, key) {
  const socket = ws, handler = socket.onmessage;
  if (!authed || socket.readyState !== WebSocket.OPEN || viewSel !== selection || !handler) throw Error('回执拦截前的配对会话已变化');
  const events = [];
  globalThis[key] = {
    held: (requestId, operationId) => events.some(({ message }) => message.id === operationId && message.done
      && message.events.some(({ message: row }) => row.t === 'sent' && !row.pending && row.messageId && row.requestId === requestId)),
    release() {
      socket.onmessage = handler;
      delete globalThis[key];
      for (const { event } of events) handler.call(socket, event);
    },
  };
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.sel === selection && ['operation', 'sent', 'sendFailed'].includes(message.t)
        && (message.t !== 'operation' || message.kind === 'send')
        && pendingSends.get(message.requestId)?.text === original) {
      events.push({ event, message });
    } else handler.call(socket, event);
  };
  return true;
}

async function draftDuringSend(c, app) {
  const { b } = c, { target, sel } = await ownedBackend(c, app, 'draft-inflight');
  await c.registerNativeSelection(target);
  await c.selectSendModel(target);
  const marker = c.marker + '-INFLIGHT-OLD';
  const first = '只回复 ' + marker + '。不要调用工具或读写文件。';
  const next = c.marker + '-INFLIGHT-NEW\n这是留在输入框里的下一条草稿。';
  await c.draft(first);
  c.equal(await b.read("lastChat.items.filter(row=>row.k==='human').length"), 0, '本轮会话没有旧用户消息');
  c.check(await b.read('!lastChat.busy&&!pendingComposerSend()'), '从空闲会话发起一次真实发送');
  const trace = wire(b, (direction, m) => {
    if (m.sel !== sel) return;
    if (direction === 'Sent' && m.t === 'send' && m.submit !== false)
      return { type: m.t, requestId: m.requestId, operationId: m.operationId, sha256: sha256(m.text) };
    if (direction === 'Received' && m.t === 'operation' && m.kind === 'send') {
      const row = m.events.find(({ message }) => ['sent', 'sendFailed'].includes(message.t)
        && message.sel === sel && message.requestId === m.requestId);
      if (row) {
        const ack = row.message;
        return { type: ack.t, requestId: ack.requestId, operationId: m.id, done: m.done, messageId: ack.messageId, queueId: ack.queueId,
          pending: ack.pending, unknown: ack.unknown, error: ack.t === 'sendFailed' ? ack.message : undefined };
      }
    }
    if (direction === 'Received' && m.t === 'draftAck' && m.text === next)
      return { type: m.t, epoch: m.draftEpoch, revision: m.revision, ok: m.ok, read: m.read, sha256: sha256(m.text) };
  });
  const key = attr('__qaReceipt_' + sha256(first).slice(0, 16));
  const release = `globalThis[${key}]?.release()`;
  const dispatch = { events: b.events.length, selection: sel };
  let request, failure;
  try {
    await b.read(`(${deferSendReceipt})(${attr(sel)},${attr(first)},${key})`);
    c.phaseDispatches.set(target, dispatch);
    await b.click('#send');
    request = await b.wait(() => trace.rows.find(row => row.type === 'send'), '观察实际 WebSocket 发送帧');
    c.check(request.requestId && request.operationId, '发送帧包含真实请求和操作 ID');
    c.equal(request.sha256, sha256(first), '原发送帧是旧草稿的逐字内容');
    c.check(await b.read(`pendingSends.has(${attr(request.requestId)})`), '旧消息已经派发，页面仍在等待其回执');
    await c.input(next);
    const matched = row => row.socket === request.socket && row.requestId === request.requestId && row.operationId === request.operationId;
    const receipt = await b.wait(() => trace.rows.find(row => matched(row) && row.done
      && (row.type === 'sent' && !row.pending && row.messageId && !row.queueId || row.type === 'sendFailed' && !row.unknown)),
    '同连接、同请求和同操作 ID 的原生终态发送回执');
    dispatch.confirmed = true;
    if (receipt.type === 'sendFailed' && /\baccount\/read\b|^workspace routing discovery timed out$/.test(receipt.error || ''))
      throw new Unavailable(receipt.error);
    c.equal(receipt.type, 'sent', '旧消息收到实际原生接受回执');
    const during = await b.wait(`globalThis[${key}]?.held(${attr(request.requestId)},${attr(request.operationId)})&&
      pendingSends.has(${attr(request.requestId)})&&({value:text.value,saved:drafts.get(activeDraft),revision:draftRevision,
      version:draftVersions.get(activeDraft),before:pendingSends.get(${attr(request.requestId)}).version})`, '旧回执已到达浏览器并暂缓交付页面');
    c.equal(during.value, next, '旧请求等待回执期间输入了新草稿');
    c.equal(during.saved, next, '新输入已进入该会话的草稿状态');
    c.check(during.version > during.before, '新草稿具有晚于旧发送快照的版本');
    const beforeRelease = trace.rows.length;
    await b.read(release);
    const after = await b.wait(`!pendingSends.has(${attr(request.requestId)})&&
      ({value:text.value,saved:drafts.get(activeDraft),revision:draftRevision,epoch:draftEpoch,
        enabled:!document.getElementById('send').disabled})`, '页面应用旧回执并完成原请求');
    c.equal(after.value, next, '旧发送回执后新草稿逐字保留');
    c.equal(after.saved, next, '会话草稿状态保留新输入');
    c.check(after.enabled && after.revision > during.revision, '接受旧回执后，新草稿仍可发送并产生后续同步版本');
    c.equal(after.epoch, request.requestId, '新草稿同步仍属于这次发送建立的 epoch');
    const draftAck = await b.wait(() => trace.rows.slice(beforeRelease).find(row => row.type === 'draftAck'
      && row.socket === request.socket && row.epoch === after.epoch && row.revision === after.revision && row.ok && !row.read),
    '新草稿收到同一连接和版本的真实写入回执');
    await b.wait(`draftAckRevision===${after.revision}&&lastChat.items.some(row=>row.k==='human'&&row.i===${attr(receipt.messageId)})`, '页面应用新草稿回执及指定原生用户消息');
    await c.finishGeneration(target, '旧发送触发的原生生成结束');
    const reply = await b.wait(`!lastChat.busy&&lastChat.items.find(row=>row.k==='assistant'&&row.t?.includes(${attr(marker)}))`, '同会话的原生回复标记及结束状态', c.options.generationTimeout);
    const messages = await b.read("lastChat.items.filter(row=>row.k==='human').map(({i,t})=>({id:i,text:t}))");
    c.equal(JSON.stringify(messages), JSON.stringify([{ id: receipt.messageId, text: first }]), '同一原生会话只生成旧消息一次');
    const human = '#items .human' + by('data-i', receipt.messageId);
    c.equal(await b.wait(`document.querySelector(${attr(human)})?.copyText`, '原生用户消息出现在实际正文'), first, '原生正文显示旧消息的原始文本');
    c.equal(await b.read('text.value'), next, '原生生成结束后新草稿仍留在输入框');
    c.equal(trace.rows.filter(row => row.type === 'send').length, 1, '整个场景只派发一次原发送');
    const screenshot = await b.screenshot('composer-inflight-draft');
    return { selection: sel, request, receipt, draftAck, reply: { id: reply.i, sha256: sha256(reply.t) },
      revisions: { during: during.revision, after: after.revision }, screenshot };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await b.read(release);
      if (!c.phaseDispatches.has(target) || dispatch.confirmed) {
        await c.verifyNativeSelection(target);
        await c.draft('');
      }
    } catch (error) {
      if (!failure) throw error;
      c.cleanup.errors.push({ thread: target.thread, composer: error.message });
    } finally { trace.close(); }
  }
}

async function localFileReferences(c, app) {
  const { b } = c, { target, sel } = await ownedBackend(c, app, 'local-file-references');
  const directory = await fs.mkdtemp(path.join(target.root, 'qa-local-refs-'));
  const names = ['qa-alpha.txt', 'qa-beta.txt'], files = names.map(name => path.join(directory, name));
  const draft = c.marker + '-LOCAL-REFERENCES ';
  const picker = '#sheet.open[data-kind="codex-files"]';
  const cancel = picker + ' #codexFileCancel';
  const req = picker + ' #codexFilePathForm';
  const closed = () => b.wait(`sheetKind!=='codex-files'&&!document.querySelector(${attr(picker)})`, '电脑端文件选择器已关闭');
  const choose = async () => {
    await b.click('#add');
    await b.click('#sheet.open [data-add="local-files"]');
    await b.wait(`document.querySelector(${attr(req + ' + .hint')})?.textContent===''`, '已配对电脑的文件目录选择器');
    await b.fill('#codexFilePath', directory);
    await b.click(req + ' button:not([type])');
    for (const name of names) {
      const row = await b.wait(`[...document.querySelectorAll('#codexFileRows label')].find(row=>
        row.querySelector('.lbl').textContent===${attr(name)}&&row.querySelector('input:enabled'))?.querySelector('input').dataset.cfFile`,
      '文件选择器显示本轮真实文件');
      await b.click('#codexFileRows label:has(' + by('data-cf-file', row) + ')');
      c.check(await b.has('#codexFileRows input:checked' + by('data-cf-file', row)), '在原生控件中选中指定文件');
    }
  };
  try {
    await Promise.all(files.map((file, index) => fs.writeFile(file, c.marker + '\n' + names[index])));
    await c.draft(draft);
    await b.wait('text.selectionStart===text.value.length', '插入点位于草稿末尾');
    await choose();
    await b.click(cancel);
    await closed();
    c.equal(await b.read('text.value'), draft, '取消文件选择后草稿保持原样');
    c.equal((await b.read(references)).length, 0, '取消文件选择没有留下引用');
    await choose();
    await b.click(picker + ' #codexFileAdd');
    await closed();
    const refs = await b.read(references), expected = draft + names.map(name => '@' + name).join(' ') + ' ';
    c.equal(await b.read('text.value'), expected, '一次加入两条有序文件引用');
    c.equal(JSON.stringify(refs.map(row => [row.path, row.section, row.trigger])),
      JSON.stringify(files.map(file => [file, 'local-files', '@'])), '两条结构化引用对应本轮实际文件的绝对路径');
    await b.key('Backspace');
    await b.key('Backspace');
    c.equal(await b.read('text.value'), expected.slice(0, -2), '真实按键编辑第二条引用的末尾');
    const retained = await b.read(references);
    c.equal(JSON.stringify(retained), JSON.stringify([refs[0]]), '编辑第二条引用后仅移除其结构化引用');
    await c.open(target);
    c.equal((await c.nativeSelection(target)).sel, sel, '重新打开仍是原会话');
    c.equal(await b.read('text.value'), expected.slice(0, -2), '重进会话后仍保留编辑过的草稿');
    c.equal(JSON.stringify(await b.read(references)), JSON.stringify(retained), '重进会话后第一条引用的归属不变');
    return { selection: sel, refs, retained };
  } finally {
    try {
      c.equal((await c.nativeSelection(target)).sel, sel, '只清理本轮会话的草稿');
      if (await b.has(cancel)) {
        await b.click(cancel);
        await closed();
      }
      await c.draft('');
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
  }
}

async function devinFileReference(c, app) {
  const { b } = c, target = await c.target(app, 'devin-file-reference', true);
  await c.ensureCurrent(target);
  const { sel } = await c.nativeSelection(target);
  c.check(await b.read("supportsCapability('fileReferences')"), '已打开的 Devin 会话声明文件引用能力');
  const directory = await fs.mkdtemp(path.join(target.root, 'qa-devin-ref-'));
  const prefix = 'qa-ref-' + sha256(c.marker).slice(0, 10), name = prefix + '.txt', file = path.join(directory, name);
  const draft = c.marker + '-DEVIN-REF ';
  const trace = wire(b, (direction, m) => {
    if (m.sel !== sel) return;
    if (direction === 'Sent' && m.t === 'mentionQuery') return { type: m.t, seq: m.seq, trigger: m.trigger, q: m.q, cat: m.cat || '' };
    if (direction === 'Received' && m.t === 'mentions') return { type: m.t, seq: m.seq, q: m.q, cat: m.cat || '', prefix: m.prefix, root: m.root };
  });
  const chooseResult = async (pattern, label) => {
    const found = await b.wait(`(()=>{
      const box=document.getElementById('mentionBox'),req=box._request;
      if(box.hidden||!req||req.sel!==${attr(sel)}||req.value!==text.value||req.caret!==text.selectionStart)return null;
      const index=box._rows.findIndex(row=>${pattern}.test(row.label));
      return index>=0?{index,seq:req.seq,row:box._rows[index]}:null;
    })()`, label);
    const req = trace.rows.find(row => row.type === 'mentionQuery' && row.seq === found.seq);
    const receipt = req && trace.rows.find(row => row.type === 'mentions' && row.seq === req.seq && row.socket === req.socket);
    c.check(receipt && req.trigger === '@' && receipt.q === req.q && receipt.cat === req.cat, '候选控件对应原生查询的同选择、连接和序号');
    await b.click('#mentionBox ' + by('data-mi', found.index));
    return { req, receipt, row: found.row };
  };
  try {
    await fs.writeFile(file, c.marker + '\n', { flag: 'wx' });
    if (await b.read('lastChat?.nativeDetails === false')) {
      const relative = path.relative(target.root, file).split(path.sep).join('/');
      await c.input(draft + '@' + prefix);
      const match = await chooseResult('new RegExp(' + attr('^' + relative.replaceAll('.', '\\.') + '$') + ')',
        '同一 ACP 会话返回项目内的真实文件');
      c.equal(match.req.q, prefix, '项目文件查询包含本轮文件名');
      c.equal(match.row.path, relative, '候选路径属于本轮隔离项目');
      const refs = await b.read(references);
      c.equal(refs.length, 1, '添加一条结构化引用');
      c.equal(refs[0].key, relative, '引用保存项目相对路径');
      return { selection: sel, file, match, reference: refs[0], source: 'project' };
    }
    await c.input(draft + '@');
    const root = await chooseResult('/^(?:files?|文件)$/i', 'Devin 原生 @ 根菜单显示文件分类');
    c.equal(root.receipt.root, true, '真实原生回包标记为根菜单');
    const category = await b.wait(() => trace.rows.find(row => row.type === 'mentions' && row.socket === root.req.socket
      && row.cat === root.row.label && row.prefix === '@file:'), '选择文件分类收到同连接原生前缀');
    const categoryRequest = trace.rows.find(row => row.type === 'mentionQuery' && row.socket === category.socket && row.seq === category.seq);
    c.equal(categoryRequest?.cat, root.row.label, '文件分类回执对应同次原生分类查询');
    await b.wait(`text.value===${attr(draft + category.prefix)}`, '原生分类前缀写入真实草稿');
    await c.input(draft + category.prefix + prefix);
    const match = await chooseResult('/^' + prefix + '\\.txt$/', 'Devin 原生补全返回本轮项目内的唯一文件');
    c.equal(match.req.q, 'file:' + prefix, '原生文件补全查询包含本轮唯一文件名和分类');
    const refs = await b.read(references);
    c.equal(refs.length, 1, '选择后草稿包含一条结构化引用');
    c.equal(refs[0].label, name, '结构化引用关联真实补全文件');
    c.equal(refs[0].sub, match.row.sub || '', '引用保留 Devin 原生候选的目录信息');
    c.equal(await b.read('text.value'), draft + '@' + name + ' ', '选中候选后真实输入框保留完整文件标签');
    return { selection: sel, file, root, category, match, reference: refs[0] };
  } finally {
    try {
      c.equal((await c.nativeSelection(target)).sel, sel, '只清理本轮 Devin 会话的草稿');
      await c.draft('');
    } finally {
      trace.close();
      await fs.rm(directory, { recursive: true, force: true });
    }
  }
}

export default [
  { id: 'composer.image-editor', title: '双图裁剪、画笔、旋转、撤销重做及保存取消的实际 PNG 校验',
    refs: ['F06', 'F11', 'R10'], mode: 'write', apps: ['codex'], run: imageEditing },
  { id: 'composer.inflight-draft', title: '真实旧发送回执延迟交付时保留同会话新草稿',
    refs: ['F06', 'F16', 'F17'], mode: 'generate', apps: ['codex'], run: draftDuringSend },
  { id: 'composer.local-file-references', title: '添加电脑端多文件引用、取消、编辑与会话重进',
    refs: ['F06', 'F10'], mode: 'write', apps: ['codex'], run: localFileReferences },
  { id: 'composer.devin-file-reference', title: 'Devin 项目文件候选与草稿引用',
    refs: ['F06', 'F10'], mode: 'write', apps: ['devin'], run: devinFileReference },
];
