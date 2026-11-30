import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { Unavailable } from '../browser.mjs';
import { attr, by } from '../context.mjs';

const exec = promisify(execFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const route = '/api/transfer/upload';

async function fixture(c, run) {
  const root = await fs.mkdtemp(path.resolve(c.directory, 'files-extra-'));
  try { return await run(root); }
  finally { await fs.rm(root, { recursive: true }); }
}

async function browse(c, root) {
  const { b } = c;
  await b.home();
  await b.click('#ovTabs [data-v="sessions"]');
  await b.click('#ovFilters [data-v="projects"]');
  await b.click(`[data-ov="computer-editor"]${by('data-id', c.computer)}`);
  await b.fill('#computerFilePath', root);
  await b.click('#computerFilePathForm button[type="submit"]');
  await b.wait(`computerFiles?.directory?.path===${attr(root)}&&!computerFiles.message`, '本轮隔离目录读取');
}

async function openText(b, file) {
  await b.click(by('data-computer-path', file));
  await b.wait(`viewing?.path===${attr(file)}&&!readingFile&&!!document.querySelector('#vBody .code[data-complete="1"]')`, '指定文件原文渲染');
}

async function closeViewer(b, discard = false) {
  if (!(await b.has('#viewer.open #vClose'))) return;
  const close = () => b.click('#vClose');
  if (discard && await b.read('dirtyEdit()')) await b.dialog(true, close);
  else await close();
  await b.wait("!document.querySelector('#viewer.open')", '文件查看器关闭');
}

function listen(cdp, method, receive) {
  const previous = cdp.handlers.get(method);
  cdp.on(method, event => { previous?.(event); receive(event); });
  return () => previous ? cdp.on(method, previous) : cdp.handlers.delete(method);
}

async function holdSave(b, file) {
  let sent;
  const forget = listen(b.cdp, 'Network.webSocketFrameSent', ({ response }) => {
    if (response.opcode !== 1) return;
    const line = response.payloadData.indexOf('\n');
    if (line < 0) return;
    let message;
    try { message = JSON.parse(response.payloadData.slice(line + 1)); } catch { return; }
    if (message.t === 'saveComputerFile' && message.path === file)
      sent = { operationId: message.operationId, requestId: message.requestId, path: message.path, count: (sent?.count || 0) + 1 };
  });
  try {
    // Buffer the original browser events, then deliver them through the original socket handler.
    await b.read(`(()=>{
      const socket = computerFiles.computer && computerSockets.get(computerFiles.computer.key)?.socket;
      if (socket?.readyState !== WebSocket.OPEN) throw Error('文件电脑的配对连接不可用');
      const original = socket.onmessage, held = [];
      const result = event => {
        const packet = JSON.parse(event.data);
        if (packet.t !== 'operation' || packet.kind !== 'saveComputerFile') return null;
        const saved = packet.events.find(row => row.message.t === 'saved' && row.message.path === ${attr(file)})?.message;
        return saved ? { operationId: packet.id, requestId: saved.requestId, path: saved.path, ok: saved.ok, size: saved.size } : null;
      };
      socket.onmessage = event => { if (result(event)) held.push(event); else original.call(socket, event); };
      window.__raQaDelayedSave = {
        receipt: () => held.length ? result(held[0]) : null,
        release: () => {
          socket.onmessage = original;
          const pending = held.splice(0);
          for (const event of pending) original.call(socket, event);
          delete window.__raQaDelayedSave;
          return pending.length;
        },
      };
      return true;
    })()`);
  } catch (error) {
    forget();
    throw error;
  }
  return { sent: () => sent, release: () => b.read('window.__raQaDelayedSave?.release() || 0'), forget };
}

async function transferPath(b, directory, picking = false) {
  await b.click('#transferPathButton');
  await b.fill('#transferPath', directory);
  await b.click('#transferPathForm button');
  await b.wait(`${picking ? 'transferPicker' : 'transferDirectory'}?.path===${attr(directory)}&&
    document.getElementById('transferPathForm').hidden&&!document.getElementById('transferStatus').textContent`, '传输目录读取完成');
}

async function uploadTarget(b, directory) {
  await b.click('#transferChangeTarget');
  await transferPath(b, directory, true);
  await b.click('#transferUseDirectory');
  await b.wait(`!transferPicker&&document.getElementById('transferUploadTarget').textContent===${attr(directory)}`, '上传目标已确认');
}

async function watchUploads(b, names, captureReceipts) {
  const requests = [];
  let hold = true, error;
  const releaseRequest = requestId => b.cdp.send('Fetch.continueRequest', {
    requestId, ...(captureReceipts && { interceptResponse: true }),
  });
  const restore = [
    listen(b.cdp, 'Fetch.requestPaused', async event => {
      if (event.responseStatusCode !== undefined || event.responseErrorReason) {
        const request = requests.find(row => row.networkId === event.networkId);
        try {
          if (request && event.responseStatusCode === 200) {
            const body = await b.cdp.send('Fetch.getResponseBody', { requestId: event.requestId });
            request.receipt = JSON.parse(body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body);
          }
        } catch (cause) { error = cause; }
        finally {
          await b.cdp.send('Fetch.continueResponse', { requestId: event.requestId }).catch(cause => { error ||= cause; });
        }
        return;
      }
      const url = new URL(event.request.url);
      const name = url.searchParams.get('name');
      if (event.request.method === 'POST' && names.includes(name)) {
        requests.push({ name, directory: url.searchParams.get('directory'), mode: url.searchParams.get('mode'),
          networkId: event.networkId, fetchId: event.requestId, held: hold });
        if (hold) return;
        await releaseRequest(event.requestId).catch(cause => { error = cause; });
      } else await b.cdp.send('Fetch.continueRequest', { requestId: event.requestId }).catch(cause => { error = cause; });
    }),
    listen(b.cdp, 'Network.responseReceived', event => {
      const request = requests.find(row => row.networkId === event.requestId);
      if (request) request.status = event.response.status;
    }),
    listen(b.cdp, 'Network.loadingFinished', event => {
      const request = requests.find(row => row.networkId === event.requestId);
      if (request) request.finished = true;
    }),
    listen(b.cdp, 'Network.loadingFailed', event => {
      const request = requests.find(row => row.networkId === event.requestId);
      if (request) request.cancelled = event.canceled === true;
    }),
  ];
  try { await b.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/transfer/upload?*' }] }); }
  catch (cause) { restore.forEach(fn => fn()); throw cause; }
  return {
    requests,
    error: () => error,
    async release() {
      hold = false;
      await Promise.all(requests.filter(row => row.held).map(row => releaseRequest(row.fetchId)));
    },
    async close() {
      try { await b.cdp.send('Fetch.disable'); }
      finally { restore.forEach(fn => fn()); }
    },
  };
}

async function uploadFixture(c, task, { captureReceipts = false } = {}) {
  return fixture(c, async root => {
    const { b } = c, source = path.join(root, '发送'), destination = path.join(root, '接收'), alternate = path.join(root, '切换目录');
    await Promise.all([source, destination, alternate].map(directory => fs.mkdir(directory)));
    const names = ['甲.bin', '乙.bin'];
    const payloads = names.map((name, index) => Buffer.concat([Buffer.from(c.marker + name), Buffer.alloc(1024 * 1024, index + 1)]));
    await Promise.all(names.map((name, index) => fs.writeFile(path.join(source, name), payloads[index])));
    const sha256 = payloads.map(hash);
    await b.menu('transfer');
    await b.wait(`transferComputer?.id===${attr(c.computer)}&&!!transferDirectory&&!document.getElementById('transferStatus').textContent`, '已配对电脑的传输目录');
    const original = await b.read(`({
      tab:transferTab,target:transferUploadPath,directory:transferDirectory,selection:[...transferSelection],
      mode:document.getElementById('transferCollision').value,
      saved:transferDirectories[${attr(c.computer)}] ?? null,
      stored:store.get('transfer-directories')
    })`);
    await b.click('#transferUploadTab');
    c.equal(await b.read('transferUploads.length'), 0, '独立 QA 标签的上传队列为空');
    let watch;
    try {
      await uploadTarget(b, destination);
      await b.select('#transferCollision', 'replace');
      await b.files('#transferFileInput', names.map(name => path.join(source, name)));
      await b.wait(`transferUploads.filter(item=>item.pending&&item.directory===${attr(destination)}).length===2`, '两个真实文件进入指定目录的队列');
      watch = await watchUploads(b, names, captureReceipts);
      const start = async () => {
        await b.click('#transferStart');
        const pending = await b.wait(() => watch.requests.length >= 2 && watch.requests.slice(), '两个上传同时到达浏览器网络层', undefined, watch.error);
        c.equal(pending.length, 2, '第一批只发出两个上传');
        c.check(names.every(name => pending.some(row => row.name === name && row.directory === destination && row.networkId && row.held)),
          '两个未放行的请求各自对应原文件和原目录');
        c.check(pending[0].networkId !== pending[1].networkId, '两个上传在同一窗口重叠且请求 ID 独立');
        return pending;
      };
      const outcome = await task({ b, names, destination, alternate, sha256, watch, start });
      b.steps.push({ action: 'transfer-native-outcome', ...outcome });
      return outcome;
    } finally {
      try {
        if (await b.has('#transferDownloadTab')) {
          await b.click('#transferUploadTab');
          if (await b.has('#transferCancel')) {
            await b.click('#transferCancel');
            await b.wait('!transferUploading', '本批上传取消收尾');
          }
          for (const name of names) {
            const remove = '#transferProgress ' + by('aria-label', '移除 ' + name);
            if (await b.has(remove)) await b.click(remove);
          }
          await b.select('#transferCollision', original.mode);
          await b.read(`(()=>{
            const computer=${attr(c.computer)}, original=${attr(original)};
            if(transferComputer?.id!==computer||transferUploading||transferUploads.length) throw Error('传输验收标签尚未收尾');
            transferRequest++;
            transferTab=original.tab;
            transferPicker=null;
            transferDirectory=original.directory;
            transferUploadPath=original.target;
            transferSelection=new Map(original.selection);
            if(original.saved) transferDirectories[computer]=original.saved;
            else delete transferDirectories[computer];
            store.set('transfer-directories',original.stored);
            document.getElementById('transferPathForm').hidden=true;
            transferStatus('');
            renderTransferPage();
            return true;
          })()`);
          await b.click('#transferClose');
          await b.wait("document.getElementById('transfer').hidden", '传输页已关闭');
        }
      } finally { await watch?.close(); }
    }
  });
}

async function uploadReceipt(c, b, request, target, sha256, error) {
  await b.wait(() => request.finished, '上传响应已收完', undefined, error);
  c.equal(request.status, 200, '精确上传请求收到 HTTP 200');
  const result = await b.wait(() => request.receipt, '回读同一 HTTP 请求的上传回执', undefined, error);
  c.equal(result.path, target, '本次上传回执返回唯一目标路径');
  const bytes = await fs.readFile(target);
  c.equal(result.size, bytes.length, '回执字节数与落盘相等');
  c.equal(hash(bytes), sha256, '目标文件 SHA-256 与浏览器所选源文件相等');
  return { requestId: request.networkId, name: request.name, bytes: result.size, sha256 };
}

export default [
  { id: 'files.editor-search', title: '文件查看与编辑搜索、命中高亮及循环定位', refs: ['F10', 'W07'], mode: 'write', run: c => fixture(c, async root => {
    const { b } = c, file = path.join(root, '搜索.js'), query = '重复项';
    const lines = Array.from({ length: 610 }, (_, index) => [0, 303, 609].includes(index) ? `// ${query} ${index}` : `const line${index} = ${index};`);
    const original = lines.join('\n') + '\n';
    await fs.writeFile(file, original);
    try {
      await browse(c, root);
      await openText(b, file);
      await b.click('#vFind');
      await b.fill('#vQuery', query);
      const verify = async (index, line) => {
        const state = await b.read(`({count:document.getElementById('vCount').textContent,
          hits:[...document.querySelectorAll('#vBody .searchHit')].map(row=>Number(row.dataset.n))})`);
        c.equal(state.count, `${index} / 3`, '搜索计数与当前位置一致');
        c.check(state.hits.length === 1 && state.hits[0] === line, '当前命中仅高亮指定原文行');
      };
      await verify(1, 1);
      await b.click('#vPrev'); await verify(3, 610);
      await b.click('#vNext'); await verify(1, 1);
      await b.click('#vNext'); await verify(2, 304);
      await b.click('#vSearchClose');
      c.check(await b.read("!document.querySelector('#vBody .searchHit')"), '关闭查看搜索清除高亮');
      await b.click('#vEdit');
      await b.fill('#vEditBox', original + '// ' + query + '\n');
      await b.click('#vTools [data-edit="search"]');
      await b.fill('#vQuery', '');
      await b.fill('#vQuery', query);
      c.equal(await b.read("document.getElementById('vCount').textContent"), '1 / 4', '搜索重新输入后从第一项开始');
      await b.click('#vPrev');
      const edit = await b.read(`(()=>{const box=document.getElementById('vEditBox');
        return {count:document.getElementById('vCount').textContent,start:box.selectionStart,end:box.selectionEnd,
          selection:box.value.slice(box.selectionStart,box.selectionEnd)};})()`);
      c.equal(edit.count, '4 / 4', '编辑搜索以实时缓冲区为准');
      c.equal(edit.start, original.length + 3, '编辑搜索选中最后一个命中的起点');
      c.equal(edit.end, edit.start + query.length, '编辑搜索选择边界逐字一致');
      c.equal(edit.selection, query, '编辑器确实选中目标文字');
      await b.fill('#vQuery', '无此匹配');
      c.equal(await b.read("document.getElementById('vCount').textContent"), '0 / 0', '无命中查询返回零项');
      await closeViewer(b, true);
      c.equal(hash(await fs.readFile(file)), hash(original), '离开未保存编辑后原文件字节一致');
      return { lines: lines.length, viewHits: 3, editHits: 4, sha256: hash(original) };
    } finally { await closeViewer(b, true); await b.dismiss(); }
  }) },
  { id: 'files.save-late-switch', title: '真实保存回执延后交付，切到另一文件时保留其编辑', refs: ['F10', 'W07', 'S05'], mode: 'write', run: c => fixture(c, async root => {
    const { b } = c, a = path.join(root, '保存甲.txt'), second = path.join(root, '编辑乙.txt');
    const aText = c.marker + '\n甲写入\n', bText = c.marker + '\n乙原文\n', bDraft = bText + '乙未保存的编辑\n';
    await Promise.all([fs.writeFile(a, '甲原文\n'), fs.writeFile(second, bText)]);
    let hold;
    try {
      await browse(c, root);
      await openText(b, a);
      hold = await holdSave(b, a);
      await b.click('#vEdit');
      await b.fill('#vEditBox', aText);
      await b.click('#vEdit');
      const saved = await b.wait('window.__raQaDelayedSave.receipt()', '甲的真实保存回执到达但尚未交付界面');
      const sent = hold.sent();
      c.check(sent?.operationId && saved.operationId === sent.operationId && saved.requestId === sent.requestId && saved.path === sent.path,
        '甲保存回执匹配原操作 ID、请求 ID 和路径');
      c.equal(saved.ok, true, '电脑端确认真实保存');
      c.equal(saved.size, Buffer.byteLength(aText), '保存回执字节数正确');
      c.equal(await b.read('saving?.requestId'), saved.requestId, '延迟期间界面仍在等待同一保存');
      c.equal(hash(await fs.readFile(a)), hash(aText), '操作回执到达时甲已实际落盘');
      await closeViewer(b, true);
      await openText(b, second);
      await b.click('#vEdit');
      await b.fill('#vEditBox', bDraft);
      c.check(await hold.release() > 0, '切到乙后经原接收入口交付甲回执');
      c.check(await b.read(`viewing?.path===${attr(second)}&&editing&&dirtyEdit()&&!saving&&document.getElementById('vStatus').hidden`),
        '甲回执未修改乙的归属、保存状态或编辑状态');
      c.equal(await b.read("document.getElementById('vEditBox').value"), bDraft, '乙的未保存编辑逐字保留');
      await closeViewer(b, true);
      await openText(b, a);
      c.equal(await b.read('viewing.text'), aText, '关闭后重新读取甲取得保存内容');
      c.equal(hold.sent()?.count, 1, '同一次保存只实际发送一次');
      c.equal(hash(await fs.readFile(second)), hash(bText), '甲回执没有写入乙的磁盘文件');
      return { ...saved, sha256: hash(aText), otherSha256: hash(bText) };
    } finally {
      try { await hold?.release(); }
      finally { hold?.forget(); await closeViewer(b, true); await b.dismiss(); }
    }
  }) },
  { id: 'files.mp4-preview', title: '真实 MP4 预览、媒体分段响应及视频解码', refs: ['F10', 'S05'], mode: 'write', run: c => fixture(c, async root => {
    const { b } = c, file = path.join(root, '预览片段.mp4');
    try {
      await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=96x64:r=12:d=2',
        '-threads', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file], { timeout: 10000 });
    } catch (error) {
      if (error.code === 'ENOENT' || /Unknown encoder/.test(error.stderr || '')) throw new Unavailable('MP4 临时样本需要 FFmpeg 和 libx264');
      throw error;
    }
    const source = await fs.readFile(file), responses = [];
    const forget = listen(b.cdp, 'Network.responseReceived', ({ requestId, response, type }) => {
      if (!new URL(response.url).pathname.startsWith('/api/video/')) return;
      const range = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'content-range')?.[1];
      responses.push({ requestId, url: response.url, status: response.status, mime: response.mimeType, range, type });
    });
    try {
      await browse(c, root);
      await b.click(by('data-computer-path', file));
      const video = await b.wait(`(()=>{const video=document.querySelector('#vBody video');
        return fileDownload?.path===${attr(file)}&&video?.readyState>=1&&{src:video.currentSrc,width:video.videoWidth,
          height:video.videoHeight,duration:video.duration,controls:video.controls,inline:video.playsInline};})()`, 'MP4 元数据装载');
      c.check(video.controls && video.inline && video.width === 96 && video.height === 64 && video.duration === 2, '预览保留手机内联播放控件并读取样本规格');
      const response = await b.wait(() => responses.find(row => row.url === video.src && row.type === 'Media' && row.range), '与实际 video.src 对应的媒体分段响应');
      c.equal(response.status, 206, '原生视频元素确实取得 HTTP 206');
      c.equal(response.mime, 'video/mp4', '真实响应媒体类型为 MP4');
      c.equal(Number(response.range.split('/').at(-1)), source.length, '媒体分段声明的总字节等于原 MP4');
      await b.read(`(async()=>{const video=document.querySelector('#vBody video');video.muted=true;await video.play();return true;})()`);
      const playback = await b.wait(`(()=>{const v=document.querySelector('#vBody video');return v?.currentTime>=0.25&&v.readyState>=2&&
        v.getVideoPlaybackQuality().totalVideoFrames>1&&{time:v.currentTime,frames:v.getVideoPlaybackQuality().totalVideoFrames};})()`, 'MP4 连续播放并解码多帧');
      const received = await b.read(`(async()=>{
        const response=await fetch(document.querySelector('#vBody video').currentSrc,{cache:'no-store',headers:{Range:'bytes=0-'}});
        if(response.status!==206)throw Error('原媒体 URL 无法按字节读取：'+response.status);
        const bytes=await response.arrayBuffer();
        const digest=await crypto.subtle.digest('SHA-256',bytes);
        return {size:bytes.byteLength,sha256:Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('')};
      })()`);
      c.equal(received.size, source.length, '原视频媒体地址返回完整字节');
      c.equal(received.sha256, hash(source), '配对浏览器收到的 MP4 SHA-256 等于源文件');
      await closeViewer(b);
      c.check(await b.read("!document.querySelector('#vBody video')"), '退出预览释放视频节点');
      return { requestId: response.requestId, width: video.width, height: video.height, seconds: video.duration,
        bytes: received.size, sha256: received.sha256, ...playback };
    } finally { forget(); await closeViewer(b); await b.dismiss(); }
  }) },
  { id: 'files.transfer-cancel-switch', title: '两文件并行上传，切页后取消同一批请求', refs: ['F12', 'W08', 'S05'], mode: 'write', run: c =>
    uploadFixture(c, async ({ b, names, destination, alternate, watch, start }) => {
      const requests = await start();
      await b.click('#transferDownloadTab');
      await transferPath(b, alternate);
      await b.click('#transferUploadTab');
      c.check(await b.has('#transferCancel'), '切换传输页签与下载目录后仍可取消原批次');
      c.equal(await b.read('transferUploadPath'), destination, '下载目录切换独立于上传目标');
      await b.click('#transferCancel');
      await b.wait(() => requests.every(row => row.cancelled), '两个原请求都在网络层确认已取消', undefined, watch.error);
      await b.wait(`!transferUploading&&transferUploads.filter(item=>item.status==='已取消上传').length===2`, '两个实际上传的取消终态');
      c.equal(watch.requests.length, names.length, '取消没有重发请求');
      c.equal((await fs.readdir(destination)).length, 0, '取消后原目录无发布文件或临时文件');
      c.equal((await fs.readdir(alternate)).length, 0, '切换后的目录也未收到任何文件');
      c.check(!(await b.has('#transferRetry')), '主动取消的普通文件未进入失败重试');
      return { cancelled: requests.map(row => ({ name: row.name, requestId: row.networkId })) };
    }) },
  { id: 'files.transfer-retry-switch', title: '并行多文件的真实失败只重试失败项，保留原目的地和哈希', refs: ['F12', 'W08', 'S05'], mode: 'write', run: c =>
    uploadFixture(c, async ({ b, names, destination, alternate, sha256, watch, start }) => {
      const target = name => path.join(destination, name);
      // A real directory occupying the replace destination makes the relay reject only this file.
      await fs.mkdir(target(names[1]));
      const first = await start();
      await watch.release();
      await b.wait(`!transferUploading&&transferUploads.length===1&&transferUploads[0].name===${attr(names[1])}&&transferUploads[0].failed`,
        '并行批中仅真实失败项保留在队列', undefined, watch.error);
      const failed = first.find(row => row.name === names[1]);
      c.equal(failed.status, 400, '目标冲突返回真实 HTTP 400');
      c.check((await fs.stat(target(names[1]))).isDirectory(), '失败未替换原有目标目录');
      c.equal((await fs.readdir(destination)).sort().join('|'), names.slice().sort().join('|'), '并行批没有遗留临时上传文件');
      const success = await uploadReceipt(c, b, first.find(row => row.name === names[0]), target(names[0]), sha256[0], watch.error);
      await fs.rmdir(target(names[1]));
      await uploadTarget(b, alternate);
      await b.click('#transferRetry');
      await b.wait(() => watch.requests.length >= 3, '失败项经界面重试进入真实网络层', undefined, watch.error);
      await b.wait('!transferUploading&&transferUploads.length===0', '失败项重试结束');
      c.equal(watch.requests.length, 3, '成功项没有重发');
      const retried = watch.requests[2];
      c.equal(retried.name, failed.name, '只重试原失败文件');
      c.equal(retried.directory, destination, '更改后续上传目标没有改变失败项原目录');
      c.equal(retried.mode, 'replace', '重试保留实际选择的冲突处理方式');
      c.check(retried.networkId && retried.networkId !== failed.networkId, '普通上传重试有独立 HTTP 请求');
      const replacement = await uploadReceipt(c, b, retried, target(names[1]), sha256[1], watch.error);
      c.equal((await fs.readdir(alternate)).length, 0, '新目标目录未收到旧批次字节');
      c.equal(hash(await fs.readFile(target(names[0]))), sha256[0], '重试后成功项字节保持一致');
      return { failed: { name: failed.name, requestId: failed.networkId, status: failed.status }, uploads: [success, replacement] };
    }, { captureReceipts: true }) },
  { id: 'files.preview-repeat', title: '交替预览两个文件，逐轮核对归属与 SHA-256', refs: ['F10', 'S05'], mode: 'stress', run: c => fixture(c, async root => {
    const { b } = c, repeats = c.options.iterations;
    const files = ['甲.txt', '乙.txt'].map(name => path.join(root, name));
    const bytes = files.map(file => Buffer.from(c.marker + '\n' + path.basename(file)));
    await Promise.all(files.map((file, index) => fs.writeFile(file, bytes[index])));
    const evidence = [];
    try {
      await browse(c, root);
      for (let round = 0; round < repeats; round++) {
        const index = round % files.length, file = files[index], start = performance.now();
        await openText(b, file);
        const preview = await b.read("({rendered:Array.from(document.querySelectorAll('#vBody .lc'),line=>line.textContent).join('\\n'),source:viewing.text})");
        c.equal(hash(preview.source), hash(bytes[index]), `第 ${round + 1} 次签名预览源正文与所属文件一致`);
        c.equal(hash(preview.rendered), hash(bytes[index]), `第 ${round + 1} 次实际视口正文与所属文件一致`);
        evidence.push({ file: path.basename(file), sha256: hash(preview.rendered), ms: Math.round(performance.now() - start) });
        await closeViewer(b);
      }
      return { repeats, evidence };
    } finally { await closeViewer(b); await b.dismiss(); }
  }) },
];
