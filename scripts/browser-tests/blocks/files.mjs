import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { extractZip } from '../../../lib/archive.mjs';
import { attr, by } from '../context.mjs';
import { Unavailable } from '../browser.mjs';

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const transferChunkSize = 8 * 1024 * 1024;
async function fileHash(file) {
  const digest = crypto.createHash('sha256');
  for await (const bytes of createReadStream(file)) digest.update(bytes);
  return digest.digest('hex');
}
async function sample(c) {
  const root = path.resolve(c.directory, 'files'); await fs.mkdir(path.join(root, 'empty folder'), { recursive: true });
  const file = path.join(root, '中文 sample.txt'), hidden = path.join(root, '.hidden.txt');
  if (!c.data.has('files')) {
    await fs.writeFile(file, c.marker + '\n文件原始字节\n'); await fs.writeFile(hidden, 'hidden');
    c.data.set('files', { root, file, hidden });
  }
  return c.data.get('files');
}
async function browse(c, root) {
  await c.b.home(); await c.b.click('#ovTabs [data-v="sessions"]');
  await c.b.enterOverviewDirectory();
  await c.b.click('#ovFilters [data-v="projects"]');
  await c.b.click(`[data-ov="computer-editor"]${by('data-id', c.computer)}`);
  await c.b.fill('#computerFilePath', root); await c.b.click('#computerFilePathForm button[type="submit"]');
  await c.b.wait(`computerFiles?.directory?.path===${attr(root.replaceAll(path.sep, '/'))}&&!computerFiles.message`, '文件目录读取');
}
async function transferPath(c, root) {
  await c.b.click('#transferPathButton'); await c.b.fill('#transferPath', root); await c.b.click('#transferPathForm button');
  await c.b.wait(`(transferPicker||transferDirectory)?.path===${attr(root.replaceAll(path.sep, '/'))}`, '传输目录');
}
async function chooseUpload(c, source, destination) {
  await c.b.menu('transfer'); await c.b.click('#transferUploadTab'); await c.b.click('#transferChangeTarget');
  await transferPath(c, destination); await c.b.click('#transferUseDirectory');
  await c.b.files('#transferFileInput', [source]);
}
async function upload(c, source, destination) {
  await chooseUpload(c, source, destination); await c.b.click('#transferStart');
  await c.b.wait('!transferUploading&&transferUploads.length===0', '上传完成');
}
async function chunkedSample(c, prefix) {
  const { root } = await sample(c), source = path.join(root, `${prefix}.bin`);
  const destination = path.join(root, `${prefix}-received`), size = 33 * 1024 * 1024 + 7;
  await fs.mkdir(destination, { recursive: true });
  const file = await fs.open(source, 'w');
  try {
    await file.truncate(size);
    for (const offset of [0, transferChunkSize - 2, size - 4]) await file.write(Buffer.from('RAQA'), 0, 4, offset);
  } finally { await file.close(); }
  return { source, destination, target: path.join(destination, path.basename(source)), size };
}
async function transferChoose(c, files) {
  if (await c.b.read('transferSelection.size>0')) await c.b.click('#transferClear');
  for (const file of files) {
    const entry = await c.b.wait(`(()=>{const index=transferDirectory?.entries.findIndex(e=>e.path===${attr(file.replaceAll(path.sep, '/'))});return index>=0?{index}:null})()`, '文件操作目标出现');
    await c.b.click(by('data-transfer-check', entry.index));
  }
}
async function transferOperation(c, selector, name) {
  if (name) await c.b.dialog(name, () => c.b.click(selector)); else await c.b.click(selector);
  await c.b.wait("!transferFileOperation&&document.getElementById('transferStatus').textContent==='文件操作已完成'", '文件操作及目录刷新回执');
}
async function officeDocuments(c, types, root) {
  const documents = c.options.targets?.documents || {};
  if (types.some(type => !documents[type]?.path))
    throw new Unavailable('请在 --targets 的 documents 中提供本轮临时文档路径及 contains 验证文字：' + types.join(', '));
  await fs.mkdir(root, { recursive: true });
  const files = {};
  for (const type of types) {
    const name = 'RAQA_reference.' + type, file = path.join(root, name);
    await fs.copyFile(path.resolve(documents[type].path), file);
    files[type] = { file, contains: documents[type].contains || [] };
  }
  return files;
}

export async function checkUploadResume(c, beforeResume) {
  const { b } = c, { source, destination, target, size } = await chunkedSample(c, 'resume-source');
  const observed = [], interruptedOffset = 2 * transferChunkSize, name = path.basename(source);
  let disconnected = false, interceptionError;
  b.cdp.on('Fetch.requestPaused', event => {
    const url = new URL(event.request.url), requestId = event.requestId;
    let command = 'Fetch.continueRequest', params = { requestId };
    if (event.request.method === 'POST' && url.searchParams.get('name') === name) {
      const offset = Number(url.searchParams.get('offset'));
      observed.push({ offset, id: url.searchParams.get('uploadId') });
      if (!disconnected && offset === interruptedOffset) {
        disconnected = true;
        command = 'Fetch.failRequest';
        params = { requestId, errorReason: 'ConnectionReset' };
      }
    }
    void b.cdp.send(command, params).catch(error => { interceptionError = error; });
  });
  await b.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/transfer/upload?*' }] });
  try {
    await chooseUpload(c, source, destination);
    const firstEvent = b.events.length;
    await b.click('#transferStart');
    const uploadId = await b.wait("!transferUploading&&transferUploads.find(item=>item.failed)?.uploadId", '第三个真实上传请求断链', undefined, () => interceptionError);
    c.check(disconnected && await b.wait(() => b.events.slice(firstEvent).some(event => event.type === 'network-error' && event.path === '/api/transfer/upload'),
      '上传连接中断事件'), '浏览器确实记录上传连接中断');
    c.equal(observed.map(row => row.offset).join(','), [0, transferChunkSize, interruptedOffset].join(','), '断线发生在第三块');
    const status = () => b.read(`(async()=>{
      const response=await api('/api/transfer/upload?uploadId='+${attr(uploadId)},{computer:transferComputer});
      return {status:response.status,...await response.json()};
    })()`);
    let checkpoint = await status();
    c.equal(checkpoint.status, 200, '原配对身份可查询上传断点');
    c.equal(checkpoint.offset, interruptedOffset, '前两块已提交');
    c.check(!checkpoint.result && !(await fs.readdir(destination)).includes(name), '断线不会发布半个文件');
    await beforeResume?.();
    checkpoint = await status();
    c.equal(checkpoint.offset, interruptedOffset, '恢复前原 ID 保留已提交偏移');
    const boundary = observed.length;
    await b.click('#transferRetry');
    await b.wait('!transferUploading&&transferUploads.length===0', '同上传 ID 续传完成', undefined, () => interceptionError);
    c.equal(observed.slice(boundary).map(row => row.offset).join(','),
      [interruptedOffset, 3 * transferChunkSize, 4 * transferChunkSize].join(','), '恢复只发送未提交的三个分块');
    c.check(observed.every(row => row.id === uploadId), '断线前后的分块使用同一上传 ID');
    const completed = await status();
    c.equal(completed.result?.path, target, '原上传 ID 返回唯一最终路径');
    c.equal((await fs.stat(target)).size, size, '续传完成后的文件大小一致');
    const sha256 = await fileHash(target);
    c.equal(sha256, await fileHash(source), '续传完成后的全文件 SHA-256 一致');
    return { uploadId, interruptedOffset, bytes: size, sha256 };
  } finally {
    await b.cdp.send('Fetch.disable'); b.cdp.handlers.delete('Fetch.requestPaused');
    if (await b.has('#transferCancel')) { await b.click('#transferCancel'); await b.wait('!transferUploading', '上传收尾'); }
    if (await b.has('#transferProgress .transferRemove')) await b.click('#transferProgress .transferRemove');
    if (await b.has('#transferClose')) await b.click('#transferClose');
    await fs.rm(source, { force: true }); await fs.rm(target, { force: true });
  }
}

export async function checkZipRange(c, beforeResume) {
  const { b } = c, { root } = await sample(c), name = '中文 续传目录';
  const source = path.join(root, name), downloads = path.join(c.directory, 'range-download');
  const fileName = '文件 内容.txt', empty = '空文件夹';
  const original = Buffer.from((c.marker + '\n中文归档字节\n').repeat(256));
  await fs.mkdir(path.join(source, empty), { recursive: true }); await fs.mkdir(downloads, { recursive: true });
  await fs.writeFile(path.join(source, fileName), original);
  await b.cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
  try {
    await b.menu('transfer'); await b.click('#transferDownloadTab'); await transferPath(c, root);
    await transferChoose(c, [source]); await b.click('#transferDownload');
    const link = await b.wait(`(()=>{const link=document.querySelector('#transferStatus a');return link&&{url:link.href,name:link.download}})()`, '目录 ZIP 原始下载链接');
    const ticket = new URL(link.url).pathname.split('/').at(-1);
    const status = () => b.read(`(async()=>{
      const response=await api('/api/transfer/download?ticket='+${attr(ticket)},{computer:transferComputer});
      return {status:response.status,...await response.json()};
    })()`);
    const { status: grantStatus, archive, size, etag } = await status();
    c.equal(grantStatus, 200, '已配对设备可读取同一 ZIP 票据');
    c.check(archive && size > 1024 && !!etag, '服务器公布已封存 ZIP 的大小与 ETag');
    const readRange = async (start, end) => {
      const result = await b.read(`(async()=>{
        const response=await fetch(${attr(link.url)}, {headers:{Range:${attr(`bytes=${start}-${end}`)}, 'If-Range':${attr(etag)}}});
        return {status:response.status,etag:response.headers.get('etag'),range:response.headers.get('content-range'),
          body:btoa(String.fromCharCode(...new Uint8Array(await response.arrayBuffer())))};
      })()`);
      c.equal(result.status, 206, '同一票据实际返回部分 ZIP 响应');
      c.equal(result.range, `bytes ${start}-${end}/${size}`, 'Content-Range 与请求区间相符');
      c.equal(result.etag, etag, 'ZIP 两段取自同一封存快照');
      const bytes = Buffer.from(result.body, 'base64');
      c.equal(bytes.length, end - start + 1, '返回字节数符合区间');
      return bytes;
    };
    const first = await readRange(0, 1023);
    const fullPath = path.join(downloads, link.name);
    const full = await b.wait(async () => {
      try { return await fs.readFile(fullPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }, '界面实际下载完整 ZIP');
    await fs.writeFile(path.join(source, fileName), c.marker + '\nZIP 封存之后的源文件变化');
    await beforeResume?.();
    const after = await status();
    c.equal(after.etag, etag, '恢复后的原票据 ETag 一致');
    const joined = Buffer.concat([first, await readRange(1024, size - 1)]), sha256 = hash(joined);
    c.equal(sha256, hash(full), '区间合并 ZIP 与真实完整下载的 SHA-256 一致');
    const unpacked = path.join(downloads, 'unpacked');
    await extractZip(fullPath, unpacked);
    c.equal(await fileHash(path.join(unpacked, name, fileName)), hash(original), 'ZIP 保留中文路径及文件原始字节');
    c.check((await fs.stat(path.join(unpacked, name, empty))).isDirectory(), 'ZIP 保留实际空目录');
    return { ticket, etag, bytes: size, sha256 };
  } finally {
    await b.cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
    if (await b.has('#transferClose')) await b.click('#transferClose');
    await fs.rm(source, { force: true, recursive: true });
    await fs.rm(downloads, { force: true, recursive: true });
  }
}

export default [
  { id: 'files.office-preview', title: 'Word、PPTX、XLSX 正文预览与原文件下载', refs: ['F10', 'F12'], mode: 'write', async run(c) {
    const { root } = await sample(c), documents = await officeDocuments(c, ['docx', 'pptx', 'xlsx'], root);
    const downloads = path.resolve(c.directory, 'office-downloads'); await fs.mkdir(downloads, { recursive: true });
    await c.b.cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
    try {
      await browse(c, root);
      for (const [type, document] of Object.entries(documents)) {
        const { file, contains: tokens } = document, normalized = file.replaceAll(path.sep, '/');
        await c.b.click(by('data-computer-path', normalized));
        await c.b.wait(`fileDownload?.path===${attr(normalized)}&&!readingFile&&viewing?.text`, 'Office 实际文件读取');
        for (const token of tokens) c.check(await c.b.read(`document.getElementById('vBody').textContent.includes(${attr(token)})`), type + ' 实际正文包含 ' + token);
        c.check(await c.b.read("document.getElementById('vEdit').hidden&&!document.getElementById('vDownload').disabled"), 'Office 只读且允许下载');
        await c.b.click('#vDownload');
        const destination = path.join(downloads, path.basename(file)), deadline = Date.now() + c.options.timeout;
        let actual;
        while (Date.now() < deadline) { try { actual = await fs.readFile(destination); break; } catch (error) { if (error.code !== 'ENOENT') throw error; } await new Promise(resolve => setTimeout(resolve, 100)); }
        c.check(!!actual, type + ' 实际下载成功'); c.equal(hash(actual), hash(await fs.readFile(file)), type + ' 原始字节一致');
        await c.b.click('#vClose');
      }
      return { formats: ['docx', 'pptx', 'xlsx'] };
    } finally {
      await c.b.cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
      if (await c.b.has('#vClose')) await c.b.click('#vClose'); await c.b.dismiss();
    }
  } },
  { id: 'files.zip-download', title: 'ZIP 查看页下载原压缩包并核对字节', refs: ['F10', 'F12'], mode: 'write', async run(c) {
    const { root } = await sample(c), name = '测试 归档.zip', file = path.join(root, name);
    const { ZipFile } = await import('yazl'), zip = new ZipFile();
    zip.addBuffer(Buffer.from(c.marker), '测试 文件.txt'); zip.end();
    const chunks = []; for await (const chunk of zip.outputStream) chunks.push(chunk);
    const bytes = Buffer.concat(chunks); await fs.writeFile(file, bytes);
    const downloads = path.resolve(c.directory, 'zip-downloads'); await fs.mkdir(downloads, { recursive: true });
    await c.b.cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
    try {
      await browse(c, root); await c.b.click(by('data-computer-path', file.replaceAll(path.sep, '/')));
      await c.b.wait(`fileDownload?.path===${attr(file.replaceAll(path.sep, '/'))}&&!readingFile&&!document.getElementById('vDownload').hidden`, 'ZIP 查看页下载入口');
      c.check(await c.b.read("document.getElementById('vBody').textContent.includes('ZIP 压缩包')"), 'ZIP 显示文件说明');
      c.check(await c.b.read("document.getElementById('vEdit').hidden"), 'ZIP 不进入文本编辑');
      await c.b.click('#vDownload');
      const destination = path.join(downloads, name), deadline = Date.now() + c.options.timeout; let actual;
      while (Date.now() < deadline) { try { actual = await fs.readFile(destination); break; } catch (error) { if (error.code !== 'ENOENT') throw error; } await new Promise(resolve => setTimeout(resolve, 100)); }
      c.check(!!actual, '浏览器实际下载 ZIP'); c.equal(hash(actual), hash(bytes), '压缩包原始字节保持一致');
      return { bytes: actual.length, sha256: hash(actual) };
    } finally {
      await c.b.cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
      if (await c.b.has('#vClose')) await c.b.click('#vClose'); await c.b.dismiss();
    }
  } },
  { id: 'files.native-references', title: '真实回复中的 PDF／Office 文件引用与普通代码', refs: ['F07', 'F10'], mode: 'generate', apps: true, async run(c, app) {
    const target = await c.target(app, 'file-references', true);
    const documents = await officeDocuments(c, ['pdf', 'docx', 'pptx', 'xlsx'], target.root); await c.open(target);
    await c.send(target, '这是文件引用显示测试。不要调用任何工具，只逐字回复以下七段行内代码，保留反引号：`RAQA_reference.pdf`、`RAQA_reference.docx`、`RAQA_reference.pptx`、`RAQA_reference.xlsx`、`print(12345678)`、`index.js`、`README.md`。不要附加其他内容。');
    await c.b.wait('!chatFrame&&!scrollFrame&&!chatScrolling&&!deferredScrollRender', '生成后的正文呈现完成');
    for (const name of ['RAQA_reference.pdf', 'RAQA_reference.docx', 'RAQA_reference.pptx', 'RAQA_reference.xlsx']) {
      const selector = '#items code' + by('data-file', name);
      c.check(await c.b.has(selector), '真实回复识别文件引用：' + name);
      c.check(!await c.b.read(`document.querySelector(${attr(selector)}).classList.contains('copyable')`), '文件名不被当作复制代码');
      const before = await c.b.read('fileRequestId'); await c.b.click(selector);
      try {
        await c.b.wait(`fileRequestId>${before}`, '点击文件进入读取链路');
        await c.b.wait(`fileDownload?.path?.endsWith(${attr(name)})&&!readingFile&&!document.getElementById('vDownload').hidden`, '原生会话文件引用预览');
        if (name.endsWith('.pdf')) await c.b.wait("document.querySelector('#vBody canvas')", '实际 PDF 渲染');
        else {
          c.check(await c.b.read('!!viewing?.text?.trim()'), 'Office 读取实际正文');
          for (const token of documents[path.extname(name).slice(1)].contains)
            c.check(await c.b.read(`viewing.text.includes(${attr(token)})`), 'Office 正文包含指定验证文字');
        }
      } finally { if (await c.b.has('#vClose')) await c.b.click('#vClose'); }
    }
    for (const code of ['print(12345678)', 'index.js', 'README.md'])
      c.check(await c.b.read(`[...document.querySelectorAll('#items code.copyable')].some(e=>e.textContent===${attr(code)}&&!e.dataset.file)`), '普通代码保留复制：' + code);
    return { documents: 4 };
  } },
  { id: 'files.references', title: '正文文件名打开预览，普通代码保留复制', refs: ['F07', 'F10'], mode: 'read', apps: true, async run(c, app) {
    const target = c.owned.find(row => row.app === app && row.slot === 'file-references') || await c.target(app);
    await c.open(target);
    const reference = await c.b.read("[...document.querySelectorAll('#items code[data-file]')].find(e=>/\\.(pdf|docx)$/i.test(e.dataset.file))?.dataset.file||null");
    if (!reference) throw new Unavailable('需要正文含真实 PDF／Word 文件引用的样本，未用伪造消息代替');
    c.check(!await c.b.read(`document.querySelector('#items code'+${attr(by('data-file', reference))}).classList.contains('copyable')`), '文件引用不走代码复制');
    await c.b.click('#items code' + by('data-file', reference));
    try {
      await c.b.wait("document.getElementById('viewer').classList.contains('open')&&!readingFile&&!document.getElementById('vDownload').hidden", '实际文件预览及下载入口');
      c.check(await c.b.read('!!fileDownload?.path'), '引用已解析为实际文件路径');
    } finally { await c.b.click('#vClose'); }
    return { reference };
  } },
  { id: 'files.preview-download', title: '文件预览下载原始字节并保持预览', refs: ['F10', 'F12'], mode: 'write', async run(c) {
    const { root, file } = await sample(c), downloads = path.resolve(c.directory, 'preview-downloads'); await fs.mkdir(downloads, { recursive: true });
    await c.b.cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
    try {
      await browse(c, root); await c.b.click(by('data-computer-path', file.replaceAll(path.sep, '/')));
      await c.b.wait('!!fileDownload&&!readingFile', '文件预览'); await c.b.click('#vDownload');
      const destination = path.join(downloads, path.basename(file)), deadline = Date.now() + c.options.timeout;
      let actual;
      while (Date.now() < deadline) { try { actual = await fs.readFile(destination); break; } catch (error) { if (error.code !== 'ENOENT') throw error; } await new Promise(resolve => setTimeout(resolve, 100)); }
      c.check(!!actual, '预览下载产生实际文件'); c.equal(hash(actual), hash(await fs.readFile(file)), '下载原文件字节一致');
      c.check(await c.b.has('#vClose'), '下载后保持文件预览');
      return { bytes: actual.length, sha256: hash(actual) };
    } finally { await c.b.cdp.send('Browser.setDownloadBehavior', { behavior: 'default' }); if (await c.b.has('#vClose')) await c.b.click('#vClose'); await c.b.dismiss(); }
  } },
  { id: 'files.editor', title: '浏览、预览、保存并核对磁盘字节', refs: ['F10', 'W07'], mode: 'write', async run(c) {
    const { root, file } = await sample(c); await browse(c, root);
    await c.b.click(by('data-computer-path', file.replaceAll(path.sep, '/')));
    await c.b.wait(`viewing?.path===${attr(file.replaceAll(path.sep, '/'))}&&!readingFile`, '文件预览');
    c.equal(await c.b.read('viewing.text'), await fs.readFile(file, 'utf8'), '预览与磁盘原文相同');
    await c.b.click('#vEdit'); await c.b.fill('#vEditBox', c.marker + '\n已保存的编辑内容\n');
    await c.b.click('#vEdit'); await c.b.wait('!saving', '保存回执');
    const saved = await fs.readFile(file, 'utf8'); c.equal(saved, c.marker + '\n已保存的编辑内容\n', '保存落盘逐字一致');
    const mode = (await fs.stat(file)).mode & 0o777; await c.b.click('#vClose');
    return { sha256: hash(saved), mode };
  } },
  { id: 'files.hidden', title: '隐藏文件开关一致且可恢复', refs: ['F04', 'F10'], mode: 'write', async run(c) {
    const { root, hidden } = await sample(c); await browse(c, root);
    const original = await c.b.read("document.getElementById('computerFileHideHidden').checked");
    try { for (const hide of [true, false]) {
      if (await c.b.read("document.getElementById('computerFileHideHidden').checked") !== hide) await c.b.click('#computerFileHideHidden');
      c.equal(await c.b.has(by('data-computer-path', hidden.replaceAll(path.sep, '/'))), !hide, '隐藏文件显示遵循开关');
    } } finally {
      if (await c.b.read("document.getElementById('computerFileHideHidden').checked") !== original) await c.b.click('#computerFileHideHidden');
      await c.b.dismiss();
    }
    return { restored: true };
  } },
  { id: 'files.invalid-path', title: '错误目录隐藏旧文件并支持重试', refs: ['F04', 'F10'], mode: 'write', async run(c) {
    const { root, file } = await sample(c); await browse(c, root);
    const previous = by('data-computer-path', file.replaceAll(path.sep, '/'));
    c.check(await c.b.has(previous), '成功读取时显示实际测试文件');
    try {
      await c.b.fill('#computerFilePath', path.join(root, 'missing-' + c.marker));
      await c.b.click('#computerFilePathForm button[type="submit"]');
      await c.b.wait('computerFiles?.error&&!computerFiles.pending', '不存在目录的真实错误');
      c.check(!await c.b.has(previous), '失败后不能点击旧目录的文件');
      c.check(await c.b.read("document.getElementById('computerFileStatus').textContent.trim().length>0"), '实际目录错误显示在界面');
    } finally { await browse(c, root); await c.b.dismiss(); }
    return { recovered: true };
  } },
  { id: 'files.operations', title: '真实复制、同名处理、移动及中文 ZIP 往返', refs: ['F10', 'F12', 'W07', 'W08'], mode: 'write', async run(c) {
    const { root } = await sample(c), directory = path.join(root, 'operations');
    const source = path.join(directory, 'source'), destination = path.join(directory, 'copied'), moved = path.join(directory, 'moved');
    for (const folder of [source, destination, path.join(moved, '空文件夹')]) await fs.mkdir(folder, { recursive: true });
    const name = '原始 文件.txt', file = path.join(source, name), bytes = c.marker + '\n原始内容\n';
    await fs.writeFile(file, bytes); await c.b.menu('transfer'); await c.b.click('#transferDownloadTab');
    const collision = await c.b.read("document.getElementById('transferCollision').value");
    try {
      await transferPath(c, source); await transferChoose(c, [file]); await c.b.click('#transferCopy');
      await transferPath(c, destination); await c.b.select('#transferCollision', 'rename');
      await transferOperation(c, '#transferPaste'); c.equal(await fs.readFile(path.join(destination, name), 'utf8'), bytes, '复制后的字节一致');
      await transferOperation(c, '#transferPaste'); c.equal(await fs.readFile(path.join(destination, '原始 文件 (1).txt'), 'utf8'), bytes, '同名另存保留两份内容');
      await c.b.select('#transferCollision', 'skip'); await transferOperation(c, '#transferPaste');
      c.equal((await fs.readdir(destination)).length, 2, '同名跳过没有额外文件');
      await fs.writeFile(file, bytes + 'updated\n'); await c.b.select('#transferCollision', 'replace'); await transferOperation(c, '#transferPaste');
      c.equal(await fs.readFile(path.join(destination, name), 'utf8'), bytes + 'updated\n', '同名覆盖读取当前源文件');
      await transferPath(c, source); await transferChoose(c, [file]); await c.b.click('#transferCut');
      await transferPath(c, moved); await transferOperation(c, '#transferPaste');
      c.check(!(await fs.readdir(source)).includes(name), '移动完成后源文件消失');
      c.equal(await fs.readFile(path.join(moved, name), 'utf8'), bytes + 'updated\n', '移动目的文件保持字节');
      await transferChoose(c, [path.join(moved, name), path.join(moved, '空文件夹')]);
      await transferOperation(c, '#transferZip', '中文归档.zip');
      await transferChoose(c, [path.join(moved, '中文归档.zip')]); await transferOperation(c, '#transferExtract');
      const unpacked = path.join(moved, '中文归档');
      c.equal(await fs.readFile(path.join(unpacked, name), 'utf8'), bytes + 'updated\n', 'ZIP 往返保持中文路径和字节');
      c.check((await fs.stat(path.join(unpacked, '空文件夹'))).isDirectory(), 'ZIP 往返保留空目录');
    } finally {
      await c.b.select('#transferCollision', collision);
      if (await c.b.has('#transferClose')) await c.b.click('#transferClose');
    }
    return { copied: true, moved: true, collisions: ['rename', 'skip', 'replace'], zip: true };
  } },
  { id: 'files.transfer-upload', title: '真实浏览器上传、中文文件名及哈希', refs: ['F12', 'W08'], mode: 'write', async run(c) {
    const { root } = await sample(c), source = path.resolve(c.directory, '中文 upload-payload.txt');
    const bytes = Buffer.from(c.marker + '\n上传字节校验\n'); await fs.writeFile(source, bytes);
    const destination = path.join(root, 'received'); await fs.mkdir(destination, { recursive: true });
    await upload(c, source, destination);
    c.check(await c.b.read("document.getElementById('transferFileInput').value===''&&document.getElementById('transferStart').disabled"), '上传后清空文件选择并禁用重复提交');
    const actual = await fs.readFile(path.join(destination, path.basename(source)));
    c.equal(hash(actual), hash(bytes), '上传后的文件哈希一致'); await c.b.click('#transferClose');
    return { bytes: actual.length, sha256: hash(actual) };
  } },
  { id: 'files.transfer-chunks', title: '配对浏览器分块上传并核对落盘字节', refs: ['F12', 'W08'], mode: 'write', async run(c) {
    const { source, destination, target, size } = await chunkedSample(c, 'chunked-source');
    const events = c.b.events.length;
    try {
      await upload(c, source, destination);
      const chunks = c.b.events.slice(events).filter(e => e.type === 'request' && e.method === 'POST' && e.path === '/api/transfer/upload');
      c.equal(chunks.length, 5, '真实上传按 8 MiB 上限分为五次请求');
      c.equal((await fs.stat(target)).size, size, '最终原子落盘大小一致');
      const sha256 = await fileHash(target);
      c.equal(sha256, await fileHash(source), '分块上传前后的全文件 SHA-256 一致');
      return { bytes: size, chunks: chunks.length, sha256 };
    } finally {
      if (await c.b.has('#transferClose')) await c.b.click('#transferClose');
      await fs.rm(source, { force: true });
      await fs.rm(target, { force: true });
    }
  } },
  { id: 'files.transfer-resume', title: '分块上传断链后用原 ID 续传并核对落盘 SHA-256', refs: ['F12', 'W08'], mode: 'write', run: c => checkUploadResume(c) },
  { id: 'files.zip-range', title: '目录 ZIP 按原票据分段续传与解包核对', refs: ['F12', 'W08'], mode: 'write', run: c => checkZipRange(c) },
  { id: 'files.download', title: '下载到浏览器后逐字节核对', refs: ['F12', 'W08'], mode: 'write', async run(c) {
    const { root, file } = await sample(c), downloads = path.resolve(c.directory, 'downloads'); await fs.mkdir(downloads, { recursive: true });
    await c.b.cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
    try {
      await c.b.menu('transfer'); await c.b.click('#transferDownloadTab'); await transferPath(c, root);
      const index = await c.b.read(`transferDirectory.entries.findIndex(e=>e.path===${attr(file.replaceAll(path.sep, '/'))})`);
      c.check(index >= 0, '下载目录包含测试文件'); await c.b.click(by('data-transfer-check', index)); await c.b.click('#transferDownload');
      await c.b.wait("transferSelection.size===0&&document.getElementById('transferDownload').disabled", '下载后清除本批勾选');
      c.check(!await c.b.read("[...document.querySelectorAll('[data-transfer-check]')].some(e=>e.checked)"), '下载列表不残留勾选');
      const destination = path.join(downloads, path.basename(file)), deadline = Date.now() + c.options.timeout;
      let actual;
      while (Date.now() < deadline) { try { actual = await fs.readFile(destination); break; } catch (error) { if (error.code !== 'ENOENT') throw error; } await new Promise(resolve => setTimeout(resolve, 100)); }
      c.check(!!actual, '浏览器确实产生下载文件'); c.equal(hash(actual), hash(await fs.readFile(file)), '下载文件哈希正确');
      return { sha256: hash(actual), bytes: actual.length };
    } finally { await c.b.cdp.send('Browser.setDownloadBehavior', { behavior: 'default' }); if (await c.b.has('#transferClose')) await c.b.click('#transferClose'); }
  } },
  { id: 'files.media-zip', title: '图片编辑、媒体、目录上传与传输取消', refs: ['F10', 'F11', 'F12', 'S05'], mode: 'manual',
    reason: '需补验图片旋转／裁剪／撤销、PDF／视频／目录上传及真实取消窗口。files.operations 已单独覆盖普通 ZIP 往返；基础文件读写和双向哈希不代替其余子场景。' },
];
