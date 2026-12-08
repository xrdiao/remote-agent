import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { localFilePath } from '../../../lib/platform.mjs';
import { Cdp } from '../../../server/cdp.mjs';
import { CodexClient } from '../../../server/drivers/codex/app-server/client.mjs';
import { helpersCall } from '../../../server/page/build.mjs';
import { cursorGeneratedImagePath, cursorImageAssetDir } from '../../../server/drivers/cursor/image-sources.mjs';
import { OpenCodeClient } from '../../../server/drivers/opencode/client.mjs';
import { listWindows } from '../../../server/windows.mjs';
import { Unavailable } from '../browser.mjs';
import { attr, by } from '../context.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const imageRoute = /^\/api\/chat-image\/([a-f0-9]{64}\.[a-z0-9.+-]+)$/i;
const isImageTool = name => /(?:^|[^a-z])(?:image[_-]?gen(?:eration)?|generate[_-]?image)(?:$|[^a-z])/i.test(name);
const isWriteTool = name => /command|shell|terminal|^(?:bash|write|edit|apply_patch|fileChange|edit_file(?:_v\d+)?)$/i.test(name);
const header = (headers, name) => Object.entries(headers || {}).find(([key]) => key.toLowerCase() === name)?.[1];

function observeImages(cdp, origin, thread) {
  const requests = new Map(), processImages = new Map(), restore = [];
  let phase = 'warm';
  const listen = (method, observe) => {
    const previous = cdp.handlers.get(method);
    cdp.on(method, event => { previous?.(event); observe(event); });
    restore.push(() => previous ? cdp.on(method, previous) : cdp.handlers.delete(method));
  };
  listen('Network.requestWillBeSent', event => {
    const { pathname, origin: requestOrigin } = new URL(event.request.url), match = imageRoute.exec(pathname);
    if (!match || requestOrigin !== origin || event.request.method !== 'GET') return;
    requests.set(event.requestId, { id: match[1], requestId: event.requestId, loaderId: event.loaderId, phase,
      signed: Boolean(header(event.request.headers, 'x-ra-proof') && header(event.request.headers, 'authorization')) });
  });
  listen('Network.responseReceived', ({ requestId, response }) => {
    const request = requests.get(requestId);
    if (request) Object.assign(request, { status: response.status, type: header(response.headers, 'content-type') || response.mimeType,
      cached: !!(request.cached || response.fromDiskCache || response.fromServiceWorker || response.fromPrefetchCache) });
  });
  listen('Network.requestServedFromCache', ({ requestId }) => {
    const request = requests.get(requestId);
    if (request) request.cached = true;
  });
  listen('Network.loadingFinished', ({ requestId, encodedDataLength }) => {
    const request = requests.get(requestId);
    if (request) request.transferBytes = encodedDataLength;
  });
  listen('Network.webSocketFrameReceived', ({ response }) => {
    if (phase !== 'warm' || response.opcode !== 1) return;
    let message;
    try { message = JSON.parse(response.payloadData); } catch { return; }
    const chat = message.chat;
    if (message.cached === true || chat?.thread !== thread || !chat.busy) return;
    for (const row of chat.items || []) if (row.k !== 'human') for (const image of row.images || []) {
      if (!image.startsWith('chat-image:')) continue;
      const id = image.slice('chat-image:'.length), key = `${row.i}/${id}`;
      if (!processImages.has(key)) processImages.set(key, { row: String(row.i), id, live: row.live === true, at: Date.now() });
    }
  });
  return { requests, processImages, cold() { phase = 'cold'; }, close() { restore.forEach(fn => fn()); } };
}

async function renderedImage(selector) {
  const img = document.querySelector(selector);
  if (!img?.complete || !img.naturalWidth || !img.naturalHeight) return null;
  const src = img.currentSrc;
  if (!/^(blob:|data:image\/)/.test(src)) return null;
  const response = await fetch(src);
  if (!response.ok) throw Error('无法读取实际 DOM 图片字节');
  const bytes = await response.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return { id: img.dataset.chatImage || null, width: img.naturalWidth, height: img.naturalHeight, bytes: bytes.byteLength,
    sha256: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') };
}

const rowSelector = id => '#items > .msg' + by('data-i', id);
const imageSelector = (row, id) => `${rowSelector(row)} img${by('data-chat-image', id)}`;
const readImage = (b, selector) => b.read(`(${renderedImage})(${attr(selector)})`);

export function cursorTurnTerminal(transcript, marker) {
  let matched = false;
  // Cursor appends JSONL records. The final line may still be in flight.
  for (const line of transcript.split('\n').slice(0, -1)) {
    const row = JSON.parse(line);
    if (row.role === 'user') {
      if (matched) return null;
      matched = row.message.content.some(part => part.type === 'text' && part.text.includes(marker));
    }
    if (matched && row.type === 'turn_ended') return { status: row.status, error: row.error };
  }
  return null;
}

async function readCursorTerminal(file, marker) {
  try { return cursorTurnTerminal(await fs.readFile(file, 'utf8'), marker); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function verifyResponse(c, trace, phase, dom, file) {
  const { b } = c;
  const exact = row => row.phase === phase && (phase !== 'cold' || row.loaderId === trace.coldLoader)
    && row.id === dom.id && row.transferBytes != null;
  const signed = row => row.signed && row.status === 200 && row.cached === false && /^image\//i.test(row.type);
  const renderer = await b.wait(() => [...trace.requests.values()].find(exact), `${phase} 图片渲染请求实际收到响应 ${dom.id}`);
  c.check(signed(renderer), '实际渲染请求带设备签名并收到非缓存 HTTP 200 图片');
  // Read the same signed asset in the page. Chromium can discard the CDP
  // response body after the renderer consumes the fetch as a Blob.
  const before = new Set(trace.requests.keys());
  const body = await b.read(`(async()=>{
    const response=await api(${attr('/api/chat-image/' + dom.id)});
    if(!response.ok)return {status:response.status};
    const bytes=await response.arrayBuffer(),digest=await crypto.subtle.digest('SHA-256',bytes);
    return {status:response.status,bytes:bytes.byteLength,sha256:[...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,'0')).join('')};
  })()`);
  const readback = await b.wait(() => [...trace.requests.values()].find(row => !before.has(row.requestId) && exact(row)),
    `${phase} 同一图片 ID 的签名字节回读`);
  c.check(signed(readback) && body.status === 200 && body.bytes > 0, '同一图片 ID 的实际签名回读返回非空图像字节');
  c.equal(body.sha256, dom.sha256, '签名响应与 DOM 图片 SHA-256 一致');
  c.equal(body.bytes, dom.bytes, '签名响应与 DOM 图片字节数一致');
  if (file) c.equal(dom.sha256, file.sha256, '实际 DOM 图片与归属文件 SHA-256 一致');
  return { dom, renderer, response: { ...readback, ...body } };
}

async function openNative(c, target, env) {
  const { app, thread, root } = target;
  if (app === 'codex') {
    const client = new CodexClient({ spawnProcess: (bin, args, options) => spawn(bin, args, { ...options,
      env: { ...options.env, HOME: env.HOME, CODEX_HOME: env.CODEX_HOME } }) });
    try { await client.connect(); }
    catch (error) { client.close(); throw new Unavailable(`Codex 原生回读未就绪 ${error.message}`); }
    return { source: 'Codex app-server thread/read', close: () => client.close(), async read(user, marker) {
      const { thread: read } = await client.request('thread/read', { threadId: thread, includeTurns: true });
      const messages = read.turns.flatMap(turn => turn.items.filter(item => item.type === 'userMessage').map(item => ({ item, turn })));
      const marked = messages.filter(({ item }) => item.content?.some(part => part.type === 'text' && part.text.includes(marker)));
      const match = marked.find(({ item }) => item.id === user || item.clientId && `${thread}:user-message:${item.clientId}` === user);
      if (!match) return null;
      c.equal(path.normalize(read.cwd), root, 'Codex 原生回读的项目路径与本轮一致');
      const { item, turn } = match;
      return { thread: read.id, turn: turn.id, status: turn.status, user: item.id, userCount: marked.length,
        tools: turn.items.filter(row => ['imageGeneration', 'commandExecution', 'fileChange'].includes(row.type)).map(row => ({
          id: row.id, name: row.type, status: row.status, file: row.savedPath || row.saved_path || row.path,
          output: row.command || row.changes?.map(change => change.path).join('\n'), exitCode: row.exitCode,
        })), replies: turn.items.filter(row => row.type === 'agentMessage').map(row => ({ id: row.id, text: row.text })) };
    } };
  }
  if (app === 'cursor') {
    const window = (await listWindows(null, app).catch(() => [])).find(row => row.id === target.window);
    if (!window?.ws || window.kind === 'ssh') throw new Unavailable('Cursor 本机归属窗口的原生回读未就绪');
    const native = new Cdp(window.ws);
    try {
      await native.connect();
      const context = await native.evaluate(helpersCall(`nativeSessionInfo('cursor', ${attr(thread)}, 'context')`));
      c.check(!context.host && context.roots.some(row => row.root === root), 'Cursor 原生项目与本轮专用项目一致');
    } catch (error) {
      native.close();
      if (error.code === 'ERR_ASSERTION') throw error;
      throw new Unavailable(`Cursor 原生回读未就绪 ${error.message}`);
    }
    return { source: 'Cursor 原生 composer 消息存储', close: () => native.close(), read: (user, marker) => native.evaluate(`(async()=>{
      const thread=${attr(thread)}, service=window.__remoteAgentCursorServices?.data;
      const imagePath=(${cursorGeneratedImagePath.toString()});
      const peek=await service?.composerDataHandleManager.peekComposerData(thread);
      const data=peek?.source==='memory'?peek.handle.data:peek?.data;
      if(data?.composerId!==thread)return null;
      const ids=data.fullConversationHeadersOnly.map(row=>row.bubbleId);
      const stored=await service._composerMessageStorageService.retrieveMessagesBatch(thread,ids);
      const messages=ids.map(id=>stored.get(id)).filter(Boolean);
      const users=messages.filter(row=>row.type===1&&row.text?.includes(${attr(marker)}));
      const at=messages.findIndex(row=>row.type===1&&row.bubbleId===${attr(user)}&&users.includes(row));
      if(at<0)return null;
      const rows=messages.slice(at+1), tools=[];
      for(const row of rows){
        const tool=row.toolFormerData;
        if(!tool)continue;
        const live=data.conversationMap[row.bubbleId]?.toolFormerData;
        const file=imagePath(tool)||(live?.toolCallId===tool.toolCallId?imagePath(live):'');
        tools.push({id:row.bubbleId,callId:tool.toolCallId,name:tool.name,status:tool.status,
          file,resultType:typeof tool.result,output:tool.params?.command||tool.params?.relativeWorkspacePath||tool.params?.targetFile});
      }
      return {thread,status:data.status,user:${attr(user)},userCount:users.length,tools,
        replies:rows.filter(row=>!row.toolFormerData&&row.type!==1).map(row=>({id:row.bubbleId,text:row.text}))};
    })()`) };
  }
  const client = new OpenCodeClient(env.OPENCODE_URL);
  try { await client.health(AbortSignal.timeout(c.options.timeout)); }
  catch (error) { throw new Unavailable(`OpenCode 原生服务未就绪 ${error.message}`); }
  return { source: 'OpenCode native session/message', close() {}, async read(user, marker) {
    const { rows } = await client.messages(thread, root, null, AbortSignal.timeout(c.options.timeout));
    const users = rows.filter(row => row.info.role === 'user' && row.info.sessionID === thread
      && row.parts.some(part => part.type === 'text' && part.text.includes(marker)));
    if (!users.some(row => row.info.id === user)) return null;
    const assistant = rows.filter(row => row.info.role === 'assistant' && row.info.sessionID === thread && row.info.parentID === user);
    const tools = [], replies = [];
    for (const row of assistant) for (const part of row.parts) {
      if (part.type === 'tool') tools.push({ id: part.id, callId: part.callID, name: part.tool, status: part.state.status,
        file: part.state.metadata?.filePath,
        projection: part.id + ':images', output: part.state.input?.command || part.state.input?.filePath });
      if (part.type === 'text' && !part.synthetic) replies.push({ id: part.id, text: part.text });
    }
    return { thread, user, userCount: users.length, status: assistant.at(-1)?.info.time?.completed ? 'completed' : 'inProgress', tools, replies };
  } };
}

async function namesAt(directory) {
  try { return await fs.readdir(directory); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function inspectFile(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || await fs.realpath(file) !== file) throw new Error('图片路径需要指向本轮目录内的真实普通文件');
  const data = await fs.readFile(file);
  const format = data.subarray(0, 8).equals(png) ? 'png' : data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) ? 'jpeg' : null;
  return { path: file, bytes: data.length, sha256: sha256(data), format,
    ...(format === 'png' && data.length >= 24 && { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }),
    identity: { dev: stat.dev, ino: stat.ino } };
}

async function cleanupImages(directory, before, accept) {
  const removed = [];
  for (const name of await namesAt(directory) || []) {
    if (before?.includes(name) || !accept(name)) continue;
    const file = await inspectFile(path.join(directory, name));
    const stat = await fs.lstat(file.path);
    if (!stat.isFile() || stat.dev !== file.identity.dev || stat.ino !== file.identity.ino) throw new Error('原生图片归属在清理前发生变化');
    await fs.unlink(file.path);
    removed.push(file);
  }
  if (!before && (await namesAt(directory))?.length === 0) await fs.rmdir(directory);
  return removed;
}

async function verifyFinal(c, trace, phase, reply, ref, file, total = 1) {
  const row = rowSelector(reply.id);
  const wire = await c.b.wait(`(()=>{const row=lastChat.items.find(row=>row.i===${attr(reply.id)});
    return row&&{images:row.images||[],image:row.imageRefs?.[${attr(ref)}]};})()`,
    `${phase} 原生最终 Markdown 条目进入真实对话`);
  c.check(wire.images.length === total && wire.image?.startsWith('chat-image:') && wire.images.includes(wire.image),
    `${phase} 最终 Markdown 中每张实际图片仅产生一个归属明确的签名引用`);
  const selector = imageSelector(reply.id, wire.image.slice('chat-image:'.length));
  const dom = await c.b.wait(() => readImage(c.b, selector), `${phase} 最终 Markdown 图片实际加载`);
  c.equal(await c.b.read(`document.querySelectorAll(${attr(row + ' img')}).length`), total, '实际最终正文没有重复 img');
  if (file.format === 'png') c.equal(`${dom.width}×${dom.height}`, `${file.width}×${file.height}`, 'DOM 原始尺寸与磁盘 PNG 一致');
  const result = await verifyResponse(c, trace, phase, dom, file);
  const chip = row + ' code' + by('data-file', ref);
  c.check(await c.b.has(chip), '图像旁存在可操作的原文件路径芯片');
  return { row: reply.id, selector, chip, ...result };
}

async function checkTouches(c, final, file) {
  const b = c.b, zoom = '#viewer.open .chatImagePreview img', preview = '#viewer.open #vBody img';
  const close = async () => {
    if (!await b.has('#viewer.open #vClose')) return;
    await b.click('#vClose');
    await b.wait("!document.getElementById('viewer').classList.contains('open')", '真实触控关闭图片预览');
  };
  await b.click(final.selector);
  try {
    const image = await b.wait(() => readImage(b, zoom), '真实触控打开放大预览');
    c.equal(image.sha256, file.sha256, '放大预览使用同一张图片');
    c.check(await b.has('#viewer.open .chatImagePreview .videoViewTools button'), '放大预览显示适应控件');
    await b.screenshot('generated-image-zoom');
  } finally { await close(); }
  await b.click(final.chip);
  try {
    const open = await b.wait(`!readingFile&&fileDownload&&({path:fileDownload.path,name:document.getElementById('vName').textContent})`, '路径芯片打开实际原文件');
    c.equal(path.normalize(open.path), file.path, '文件查看器读取了本轮绝对文件路径');
    const image = await b.wait(() => readImage(b, preview), '原文件预览图片加载');
    c.equal(image.sha256, file.sha256, '路径芯片的文件预览与磁盘一致');
    await b.screenshot('generated-image-path');
    return { zoom: true, path: open, sha256: image.sha256 };
  } finally { await close(); }
}

async function verifyToolPicture(c, trace, phase, tool, asset) {
  const row = tool.projection || tool.id;
  const refs = await c.b.read(`lastChat.items.find(item=>item.i===${attr(row)})?.images||[]`);
  const ids = refs.filter(ref => ref.startsWith('chat-image:')).map(ref => ref.slice('chat-image:'.length));
  const actual = [];
  for (const id of ids) {
    const selector = imageSelector(row, id);
    const dom = await c.b.wait(() => readImage(c.b, selector), `${phase} 原生工具行实际图片 ${row}`);
    c.equal(await c.b.read(`document.querySelectorAll(${attr(selector)}).length`), 1, '原生工具行同图只渲染一次');
    actual.push(await verifyResponse(c, trace, phase, dom));
  }
  return { row, expectedSha256: asset?.sha256, wire: refs, actual,
    matches: actual.some(image => !asset || image.dom.sha256 === asset.sha256) };
}

export default {
  id: 'conversation.generated-images', title: '现场生成图片、签名渲染、触控及精确会话冷回读',
  refs: ['F07', 'F10', 'F18'], mode: 'generate', apps: ['codex', 'cursor', 'opencode'],
  async run(c, app, { requireProgressive = false } = {}) {
    const b = c.b;
    if (!b.mobile) throw new Unavailable('生成图片需要既有配对浏览器的手机触控视口');
    const target = await c.target(app, 'generated-images', true);
    await c.ensureCurrent(target);
    c.check(c.owned.includes(target) && target.thread && path.basename(target.thread) === target.thread, '只使用已登记的专用原生会话');
    const env = { HOME: os.homedir(), CODEX_HOME: process.env.CODEX_HOME, ...c.options.registryConfig?.relay?.env };
    const stem = `raqa-image-${sha256(c.marker).slice(0, 12)}`, ref = `./${stem}.png`;
    const jpeg = stem + '.jpg', filePath = path.resolve(target.root, ref);
    const assetDir = app === 'codex' ? path.join(env.CODEX_HOME || path.join(env.HOME, '.codex'), 'generated_images', target.thread)
      : app === 'cursor' ? cursorImageAssetDir(target.root, env.HOME) : null;
    const transcript = app === 'cursor' && path.join(path.dirname(assetDir), 'agent-transcripts', target.thread, target.thread + '.jsonl');
    const previousAssets = assetDir ? await namesAt(assetDir) : null;
    c.check(!(await namesAt(target.root))?.includes(path.basename(filePath)) && !previousAssets?.includes(jpeg), '派发前目标图片不存在');
    if (app === 'codex') c.check(!previousAssets, '派发前 Codex 精确线程的原生生成图片目录不存在');
    const origin = await b.read('new URL(currentComputer()?.relay || base).origin');
    const evidence = { target: { app, thread: target.thread, root: target.root, computer: target.comp },
      ownership: { workspaceFile: filePath, assetDir, previousAssets }, toolImages: [] };
    const proofPath = path.join(c.directory, 'generated-images.json');
    const native = await openNative(c, target, env);
    const trace = observeImages(b.cdp, origin, target.thread), eventStart = b.events.length;
    const observed = new Map();
    let settled = false, latest;
    try {
      if (await b.read("document.getElementById('composerFold').getAttribute('aria-expanded')==='false'")) await b.click('#composerFold');
      const body = `${c.marker}\n\n![${stem}](${ref})\n\n![${stem}-重复](${ref})`;
      const prompt = `这是隔离项目的图片验收 ${c.marker}。生成一张展示深蓝背景、青色圆形和黄色三角形的简单图片。` +
        `有原生图片生成工具时请直接调用（Codex 用 imagegen，Cursor 对工具指定文件名 ${jpeg}），把工具生成的同一张图复制或无损转为项目内 ${ref}。` +
        `只有没有原生生图工具时才用实际代码工具现场绘制、写入至少 32×32 的 PNG 到 ${ref}，可用 Python 标准库。` +
        `不使用网络下载、旧文件、远程链接或内联数据图片。只写本轮 PNG 与工具原生输出，不修改其他文件。` +
        `最后原样回复以下标记和两张相同引用的 Markdown，不用代码围栏。\n\n${body}` +
        (app === 'cursor' ? '\n\n原生生图成功时，最后再用一条 Markdown 图片语法引用该工具返回的原始 JPG 的完整绝对路径（必要时用尖括号），不要改用 PNG 或相对路径。' : '');
      const receipt = evidence.receipt = await c.sendGeneration(target, prompt, { complete: false });
      const user = receipt.ids[0];
      const snapshot = `(()=>{
        if(lastChat?.thread!==${attr(target.thread)}||viewSel!==${attr(receipt.native.selection)}||chatStale)throw Error('生成期间会话绑定改变');
        const at=lastChat.items.findIndex(row=>row.k==='human'&&row.i===${attr(user)});
        if(at<0)throw Error('精确原生用户消息丢失');
        const rows=lastChat.items.slice(at+1);
        return {busy:lastChat.busy,waiting:Boolean(lastChat.waiting||lastChat.questions?.requests?.length),run:lastChat.performance?.runId,
          reply:rows.some(row=>row.k==='assistant'&&row.t?.includes(${attr(ref)})),
          notice:rows.find(row=>row.k==='notice'&&/Cannot connect to API|Unable to connect|rate.limit|model.*(?:not available|not support)/i.test(row.t||''))?.t,
          images:rows.flatMap(row=>[...document.querySelectorAll('#items > .msg[data-i="'+CSS.escape(row.i)+'"] img[data-chat-image]')]
            .filter(img=>img.complete&&img.naturalWidth).map(img=>({row:String(row.i),id:img.dataset.chatImage,live:row.live===true})))};
      })()`;
      let ran = false;
      evidence.generation = await b.wait(async () => {
        const state = latest = await b.read(snapshot);
        if (state.notice) throw new Unavailable(state.notice);
        if (state.waiting) throw new Unavailable('原生工具调用仍需权限或用户输入');
        if (state.busy) {
          ran = true;
          for (const image of state.images) {
            const key = `${image.row}/${image.id}`;
            if (observed.has(key)) continue;
            const dom = await readImage(b, imageSelector(image.row, image.id));
            if (dom) observed.set(key, { image, dom, at: Date.now() });
          }
        }
        if (state.busy || !(ran || state.reply)) return null;
        const terminal = transcript ? await readCursorTerminal(transcript, c.marker) : null;
        if (transcript && !terminal) return null;
        if (terminal && terminal.status !== 'success') {
          evidence.nativeTerminal = terminal;
          throw Object.assign(new Error(`Cursor 原生轮次以 ${terminal.status} 结束${terminal.error ? ' · ' + terminal.error : ''}`),
            { kind: 'native-generation' });
        }
        return { ...state, busySeen: ran, ...(terminal && { terminal }) };
      }, '精确原生生成轮次结束', c.options.generationTimeout);
      settled = true;
      const fileTool = tool => isWriteTool(tool.name) && tool.output?.includes(path.basename(filePath));
      const read = async () => b.wait(async () => {
        const record = await native.read(user, c.marker);
        if (!record || record.status === 'inProgress') return null;
        const pending = record.tools.some(tool => fileTool(tool) && /^(?:loading|running|pending|in_?progress)$/i.test(tool.status));
        const blocked = record.tools.some(tool => isImageTool(tool.name) && /^(?:error|failed|cancelled)$/i.test(tool.status));
        return !pending && (blocked || record.replies.some(reply => reply.text?.includes(c.marker))) && record;
      }, '精确原生用户消息及最终文本持久回读');
      const record = evidence.native = { ...(await read()), source: native.source };
      c.equal(record.thread, target.thread, '独立原生回读精确线程');
      c.equal(record.userCount, 1, '原生存储只接收一次带本轮标记的用户消息');
      if (app !== 'cursor') c.equal(record.status, 'completed', '原生生成轮次完成');
      const nativeTools = record.tools.filter(tool => isImageTool(tool.name));
      const imageTools = nativeTools.filter(tool => tool.status === 'completed');
      if (nativeTools.length && !imageTools.length) throw new Unavailable('原生生图工具没有成功终态');
      const replies = record.replies.filter(row => row.text?.includes(c.marker) && row.text.includes(ref));
      c.equal(replies.length, 1, '原生最终 Markdown 来自当前生成轮次的一个正文条目');
      const reply = replies[0];
      const markdownImages = [...reply.text.matchAll(/!\[[^\]\n]*\]\((?:<([^>\n]+)>|([^)\s]+))\)/g)]
        .map(match => match[1] || match[2]);
      c.equal(markdownImages.filter(image => image === ref).length, 2, '原生最终 Markdown 含两处同项目图片语法');
      evidence.source = imageTools.length ? 'native-imagegen' : 'model-code-tool-png';
      const writes = record.tools.filter(tool => tool.status === 'completed' && fileTool(tool)
        && (tool.exitCode == null || tool.exitCode === 0));
      evidence.writeTools = writes;
      c.check(writes.length, '实际原生代码或文件工具生成或落盘本轮项目 PNG');
      const file = evidence.file = await inspectFile(filePath);
      c.check(file.format === 'png' && file.width >= 32 && file.height >= 32, '本轮项目中实际存在 PNG 文件');
      const assets = evidence.ownership.nativeFiles = {};
      const namedCursorAsset = app === 'cursor' && imageTools.length === 1 && path.join(assetDir, jpeg);
      const assetSource = (tool, tools) => tool.file || (namedCursorAsset && tools.some(write =>
        write.status === 'completed' && fileTool(write) && write.output.includes(namedCursorAsset)) ? namedCursorAsset : null);
      for (const tool of imageTools) {
        const source = assetSource(tool, writes);
        if (!source) continue;
        const filename = localFilePath(source), directory = path.dirname(filename);
        c.check(directory === target.root || directory === assetDir && !previousAssets?.includes(path.basename(filename)),
          '原生工具结果的实际文件属于本轮项目或专用原生图片目录');
        assets[tool.id] = await inspectFile(filename);
        if (app === 'cursor') assets[tool.id].source = tool.file ? 'native-image-result' : 'owned-asset-in-native-conversion';
        c.check(assets[tool.id].format, '原生生图结果文件包含真实图片字节');
        if (app === 'codex') c.equal(assets[tool.id].sha256, file.sha256, 'Codex 原生 PNG 与项目副本逐字节一致');
        if (app === 'cursor') c.check(writes.some(write => write.output.includes(path.basename(filename))), '原生代码工具从同一已核对的 Cursor 生图文件转换');
      }
      if (app === 'cursor') c.equal(Object.keys(assets).length, imageTools.length, 'Cursor 原生工具成功回执含实际生图资产');
      const assetRefs = markdownImages.filter(image => image !== ref);
      const cursorRef = app === 'cursor' && imageTools.length ? assetRefs[0] : null;
      c.equal(assetRefs.length, cursorRef ? 1 : 0, 'Markdown 独立引用 Cursor 原生工具返回的 JPG，保留两处项目 PNG 引用');
      const cursorAsset = cursorRef && Object.values(assets).find(asset => asset.path === localFilePath(cursorRef));
      if (cursorRef) c.check(cursorAsset?.format === 'jpeg', 'Markdown JPG 引用与同一轮原生工具结果路径一致');
      if (app === 'cursor' && imageTools.length) c.check(cursorRef, '成功的 Cursor 原生工具 JPG 必须出现在最终 Markdown');
      const totalImages = cursorAsset ? 2 : 1;
      evidence.process = { frames: [...trace.processImages.values()], dom: [...observed.values()], checked: [] };
      evidence.warm = await verifyFinal(c, trace, 'warm', reply, ref, file, totalImages);
      if (cursorAsset) evidence.cursorWarm = await verifyFinal(c, trace, 'warm', reply, cursorRef, cursorAsset, totalImages);
      evidence.touches = await checkTouches(c, evidence.warm, file);
      evidence.warmHealth = await c.assertRenderedHealth();
      const toolAsset = tool => assets[tool.id] || (app === 'codex' ? file : null);
      for (const tool of imageTools) evidence.toolImages.push({ tool: tool.id,
        warm: await verifyToolPicture(c, trace, 'warm', tool, toolAsset(tool)) });
      const terminal = [evidence.warm, ...(evidence.cursorWarm ? [evidence.cursorWarm] : []),
        ...evidence.toolImages.flatMap(({ warm }) => warm.actual.map(image => ({ ...image, row: warm.row })))];
      const processPictures = new Map([...trace.processImages, ...[...observed].map(([key, { image }]) => [key, image])]);
      for (const [key, image] of processPictures) {
        const sample = observed.get(key);
        const final = terminal.find(row => row.row === image.row && row.dom.id === image.id);
        c.check(sample || !image.live && final, `生成过程中原生回包投影的图片有实际 DOM 及签名响应 ${key}`);
        const proof = final && (!sample || final.dom.sha256 === sample.dom.sha256)
          ? final : await verifyResponse(c, trace, 'warm', sample.dom);
        evidence.process.checked.push({ row: image.row, live: image.live, dom: proof.dom, response: proof.response });
      }
      evidence.process.status = observed.size ? 'observed-during-generation' : 'not-observed';
      if (requireProgressive) {
        const progressive = evidence.toolImages.map(tool => {
          const row = tool.warm.row;
          const collect = evidence.process.dom.filter(sample => sample.image.row === row && sample.image.live
            && evidence.process.frames.some(frame => frame.row === row && frame.id === sample.image.id && frame.live));
          const terminal = tool.warm.actual.map(image => image.dom.sha256);
          const live = collect.map(sample => sample.dom.sha256);
          return { row, live, terminal, distinct: new Set([...live, ...terminal]).size };
        });
        evidence.process.progressive = progressive;
        if (!progressive.some(tool => tool.live.length && tool.terminal.length && tool.distinct >= 2))
          throw new Unavailable('本轮没有同一原生生图条目的可解码不同过程帧和终态帧');
        c.check(progressive.some(tool => tool.live.some(frame => !tool.terminal.includes(frame))),
          '同一原生生图条目的真实运行帧字节与最终结果不同');
      }
      trace.cold();
      evidence.coldNavigation = await c.coldRead(target, reply);
      trace.coldLoader = evidence.coldNavigation.loaderId;
      evidence.coldNative = await read();
      c.equal(evidence.coldNative.thread, target.thread, '冷回读的独立原生记录仍属于同一线程');
      c.equal(evidence.coldNative.userCount, 1, '冷回读的原生用户消息仍唯一');
      if (transcript) c.equal((await readCursorTerminal(transcript, c.marker))?.status, 'success', '冷回读仍有同轮 Cursor 自然成功终态');
      c.equal(evidence.coldNative.replies.find(row => row.id === reply.id)?.text, reply.text, '冷回读保持同一原生正文及 Markdown 图片');
      const coldFile = evidence.coldFile = await inspectFile(filePath);
      c.equal(coldFile.sha256, file.sha256, '冷回读后的磁盘原文件字节一致');
      evidence.cold = await verifyFinal(c, trace, 'cold', reply, ref, coldFile, totalImages);
      if (cursorAsset) {
        const cursorColdFile = await inspectFile(cursorAsset.path);
        c.equal(cursorColdFile.sha256, cursorAsset.sha256, 'Cursor 原生 JPG 文件在冷读时未改变');
        evidence.cursorCold = await verifyFinal(c, trace, 'cold', reply, cursorRef, cursorColdFile, totalImages);
        c.equal(evidence.cursorCold.dom.id, evidence.cursorWarm.dom.id, 'Cursor 原生 JPG 的最终回复引用热态和冷态标识一致');
      }
      c.equal(evidence.cold.dom.sha256, evidence.warm.dom.sha256, '冷回读的实际图片字节一致');
      c.equal(evidence.cold.dom.id, evidence.warm.dom.id, '冷回读保持同一图片引用');
      evidence.coldHealth = await c.assertRenderedHealth();
      for (const [index, tool] of imageTools.entries()) {
        const proof = evidence.toolImages[index];
        const coldTool = evidence.coldNative.tools.find(row => row.id === tool.id);
        c.check(coldTool?.status === tool.status && coldTool.callId === tool.callId, '冷回读仍有同一原生生图工具回执');
        c.equal(assetSource(coldTool, evidence.coldNative.tools), assetSource(tool, writes), '冷回读仍关联同一原生生成资产');
        proof.cold = await verifyToolPicture(c, trace, 'cold', tool, toolAsset(tool));
        if (cursorAsset && assets[tool.id] === cursorAsset) {
          c.check(proof.warm.actual.some(image => image.dom.id === evidence.cursorWarm.dom.id)
            && proof.cold.actual.some(image => image.dom.id === evidence.cursorCold.dom.id),
          '同一原生 JPG 在独立工具行和最终正文中复用相同的签名图片');
        }
      }
      c.assertSingleDispatch(receipt);
      for (const proof of evidence.toolImages) {
        if (!proof.warm.matches || !proof.cold.matches) throw Object.assign(new Error(
          `${app} 原生图片工具行 ${proof.tool} 缺少与原生结果一致的独立图片，最终 Markdown 与冷回读已核对`), { kind: 'product' });
      }
      if (!imageTools.length && app !== 'opencode')
        throw new Unavailable(`${app} 本轮只取得模型代码工具出图证据，原生生图覆盖尚未取得`);
      return { source: evidence.source, sha256: file.sha256, thread: target.thread, receipt: receipt.native, proof: proofPath };
    } catch (error) {
      if (transcript && evidence.receipt && !settled) {
        const terminal = await readCursorTerminal(transcript, c.marker);
        evidence.beforeStop = { pwa: latest, terminal };
        if (error.message.startsWith('精确原生生成轮次结束超时')) {
          error.kind = terminal?.status === 'success' && latest?.busy ? 'product' : 'native-timeout';
          error.message += terminal ? `；停止前原生终态 ${terminal.status}` : '；停止前未取得原生自然终态';
        }
      }
      evidence.error = { message: error.message, code: error.code, kind: error.kind, blocked: error instanceof Unavailable };
      throw error;
    } finally {
      trace.close();
      native.close();
      evidence.process ??= { frames: [...trace.processImages.values()], dom: [...observed.values()] };
      evidence.network = [...trace.requests.values()];
      try {
        if (assetDir && b.events.slice(eventStart).some(event => event.type === 'send')) {
          if (!settled) {
            await c.stopOwnedRun(target);
            if (transcript) evidence.afterStop = await readCursorTerminal(transcript, c.marker);
          }
          const receiptFiles = Object.values(evidence.ownership.nativeFiles || {}).map(file => file.path);
          evidence.ownership.removed = await cleanupImages(assetDir, previousAssets, name =>
            app === 'codex' ? /\.png$/i.test(name) : name === jpeg || receiptFiles.includes(path.join(assetDir, name)));
        }
      } catch (error) { c.cleanup.errors.push({ generatedImages: target.thread, error: error.message }); }
      await fs.writeFile(proofPath, JSON.stringify(evidence, null, 2) + '\n');
    }
  },
};
