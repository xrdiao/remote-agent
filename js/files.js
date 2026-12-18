/* ---------- file viewer ---------- */
$('vBody').classList.toggle('wrap', store.get('wrap') !== 'off');
$('vWrap').classList.toggle('on', store.get('wrap') !== 'off');

let viewing = null;
let documentPreview = null, documentModeChosen = false;
let editing = false;
let editBase = '', editDraft = null, saving = null;
let fileRequestId = 0, saveRequestId = 0;
let filePdf = null;
let readingFile = null;
let computerFiles = null;
let returnToBrowser = null;
function computerFileEntries(state, entries) {
  return entries.filter(e => !state.hideHidden || !e.name.startsWith('.'))
    .map(e => state.project && !e.directory ? { ...e, selectable: false } : e);
}
async function computerFileRequest(computer, route, opts = {}) {
  const response = await api(route, { ...opts, computer });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}
function openComputerFiles(id, { path = '', project = null, current = false, focusPath = false } = {}) {
  computerFiles = { computer: loadComputers().find(c => c.id === id), directory: null, roots: null, path, project, focusPath, os: '',
    message: '', error: false, scroll: 0, request: 0, completion: 0, hideHidden: store.get('file-hide-hidden') !== 'off' };
  if (current) {
    computerFiles.message = '正在读取项目文件…';
    showComputerFiles();
    return send({ t: 'docs' });
  }
  return browseComputerFiles(path, !path);
}
function openProjectFolders(path, owner = null, focusPath = false) {
  return openComputerFiles(owner?.computer || currentComputer().id, { path, project: { owner }, focusPath });
}
function receiveCurrentFiles(m) {
  computerFiles.os = m.os;
  if (m.error) {
    computerFiles.message = m.error; computerFiles.error = true;
  } else if (m.root) {
    computerFiles.directory = { path: m.root };
    return browseComputerFiles(computerFiles.path || m.root);
  }
  else {
    computerFiles.roots = m.projects;
    computerFiles.message = '';
  }
  showComputerFiles();
}
async function browseComputerFiles(path, roots = false) {
  const state = computerFiles, request = ++state.request;
  const base = state.directory?.path || '';
  state.completion++;
  state.pendingCompletion = null;
  state.path = path; state.message = '正在读取目录…'; state.error = false; state.scroll = 0;
  showComputerFiles();
  const query = new URLSearchParams(roots ? { roots: '1' } : { browse: '1', path, base });
  try {
    const data = await computerFileRequest(state.computer, '/api/transfer/list?' + query);
    if (computerFiles !== state || state.request !== request || sheetKind !== 'computer-files') return;
    if (data.file && state.path !== path) {
      state.message = '';
      return showComputerFiles();
    }
    if (data.file) {
      if (state.project) throw new Error('请选择文件夹');
      state.path = base; state.message = '';
      openFile(data.file, '', false, state.computer);
      return closeSheet();
    }
    state.roots = null;
    state.os = data.os;
    state.directory = data;
    state.directoryAt = Date.now();
    state.completionCache?.clear();
    if (state.path === path) state.path = data.path;
    state.message = '';
  } catch (error) {
    if (computerFiles !== state || state.request !== request || sheetKind !== 'computer-files') return;
    state.message = error.message; state.error = true;
  }
  showComputerFiles();
}
function updateComputerPath(value) {
  const state = computerFiles;
  state.path = value;
  state.completion++;
  for (const button of $('sheet').querySelectorAll('[data-computer-project]')) {
    if (button.dataset.computerProject !== 'back') button.hidden = value !== state.directory?.path;
  }
  $('computerFileCompletions').replaceChildren();
}

function fetchCompletion(state, key, parent, base) {
  if (state.pendingCompletion?.key === key) return state.pendingCompletion.promise;
  const promise = computerFileRequest(state.computer, '/api/transfer/list?' +
    new URLSearchParams({ browse: '1', path: parent || '.', base })).finally(() => {
      if (state.pendingCompletion?.promise === promise) state.pendingCompletion = null;
    });
  state.pendingCompletion = { key, promise };
  return promise;
}

async function completeComputerPath() {
  const state = computerFiles, field = $('computerFilePath'), value = field.value;
  const request = ++state.completion, win = state.os === 'win32', sep = win ? '\\' : '/';
  const slash = win ? Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\')) : value.lastIndexOf('/');
  const parent = value.slice(0, slash + 1), prefix = value.slice(slash + 1);
  const fold = text => win ? text.replaceAll('/', '\\').toLowerCase() : text;
  try {
    const base = state.directory?.path || '';
    const key = JSON.stringify([fold(base), fold(parent)]);
    const current = state.directory && (!parent || base && fold(parent) === fold(base.endsWith(sep) ? base : base + sep));
    const cache = state.completionCache ||= new Map();
    const cached = cache.get(key);
    const data = current && (!base || Date.now() - state.directoryAt < 5000) ? state.directory
      : cached && Date.now() - cached.at < 5000 ? cached.data
      : await fetchCompletion(state, key, parent, base);
    if (computerFiles !== state || state.completion !== request || sheetKind !== 'computer-files' || field.value !== value) return;
    if (data !== state.directory && data !== cached?.data && Array.isArray(data.entries)) {
      cache.delete(key);
      cache.set(key, { data, at: Date.now() });
      if (cache.size > 12) cache.delete(cache.keys().next().value);
    }
    const rows = computerFileEntries(state, data.entries).filter(e => e.selectable && fold(e.name).startsWith(fold(prefix)));
    const suffix = e => e.directory && !/[\\/]$/.test(e.name) ? sep : '';
    let common = rows[0]?.name || prefix;
    for (const row of rows) while (!fold(row.name).startsWith(fold(common))) common = common.slice(0, -1);
    field.value = parent + common + (rows.length === 1 ? suffix(rows[0]) : '');
    updateComputerPath(field.value);
    $('computerFileCompletions').innerHTML = rows.length === 1 ? '' : rows.length
      ? rows.map(e => `<button type="button" class="opt" data-computer-completion="${esc(parent + e.name + suffix(e))}"><span class="lbl ovRaw">${esc(e.name)}</span></button>`).join('')
      : `<p class="hint">${I18N.tr('没有匹配项')}</p>`;
    field.focus(); field.setSelectionRange(field.value.length, field.value.length);
  } catch (error) {
    if (computerFiles === state && state.completion === request && sheetKind === 'computer-files') $('computerFileStatus').textContent = error.message;
  }
}
$('sheet').addEventListener('submit', e => {
  if (e.target.id !== 'computerFilePathForm') return;
  e.preventDefault();
  const path = $('computerFilePath').value;
  browseComputerFiles(path, path === '');
});
$('sheet').addEventListener('keydown', e => {
  if (e.target.id !== 'computerFilePath' || e.key !== 'Tab' || e.shiftKey) return;
  e.preventDefault(); completeComputerPath();
});
$('sheet').addEventListener('input', e => {
  if (e.target.id !== 'computerFilePath') return;
  updateComputerPath(e.target.value);
});
$('sheet').addEventListener('change', e => {
  if (e.target.id !== 'computerFileHideHidden') return;
  computerFiles.hideHidden = e.target.checked;
  store.set('file-hide-hidden', computerFiles.hideHidden ? 'on' : 'off');
  computerFiles.completion++;
  computerFiles.scroll = $('sheet').scrollTop;
  showComputerFiles();
});
function finishFileRead() {
  clearTimeout(readingFile?.timer);
  readingFile?.controller?.abort();
  readingFile = null;
}
function failFileRead(message, computer = currentComputer()?.id || '', capability = 'chat-file') {
  if (!readingFile || readingFile.source.computerId !== computer || readingFile.source.capability !== capability) return;
  const { name, displayComputer } = readingFile;
  fileRequestId++;
  finishFileRead();
  showFile({ name, error: message, computer: displayComputer });
}
function dirtyEdit() {
  const box = $('vEditBox');
  return editing && box && box.value !== editBase;
}
function projectEditorText(source, before, after, preferred) {
  if (before === after) return source;
  const countBreaks = value => value.split('\n').length - 1;
  const endings = source.match(/\r\n|[\r\n]/g) || [];
  const firstEnding = endings[0] || preferred;
  if (endings.every(ending => ending === firstEnding))
    return firstEnding === '\n' ? after : after.replaceAll('\n', firstEnding);

  // Textarea normalizes newlines. Keep separators outside the changed span,
  // reusing each replaced separator before borrowing one for added lines.
  let start = 0, end = before.length, nextEnd = after.length;
  while (start < end && start < nextEnd && before[start] === after[start]) start++;
  while (end > start && nextEnd > start && before[end - 1] === after[nextEnd - 1]) { end--; nextEnd--; }
  const first = countBreaks(before.slice(0, start));
  const removed = countBreaks(before.slice(start, end));
  const added = countBreaks(after.slice(start, nextEnd));
  const nearby = endings[first + Math.max(0, removed - 1)] || endings[first - 1];
  const inserted = Array.from({ length: added }, (_, i) => i < removed ? endings[first + i] : nearby);
  const next = [...endings.slice(0, first), ...inserted, ...endings.slice(first + removed)];
  let index = 0;
  return after.replace(/\n/g, () => next[index++]);
}

function refreshEditorDraft() {
  const value = $('vEditBox').value;
  if (value !== editDraft.value) {
    const preferred = viewing.text.match(/\r\n|[\r\n]/)?.[0] || '\n';
    editDraft = { value, text: projectEditorText(editDraft.text, editDraft.value, value, preferred) };
  }
  return editDraft;
}

function editorDraftKey() {
  const source = viewing?.source;
  const device = source?.deviceId;
  if (!device || !source.computerId || !viewing.path) return null;
  return 'rd-editor:' + JSON.stringify([device, source.computerId, viewing.host || '', source.root || '', viewing.path]);
}
function checkpointEditor() {
  if (!editing || !editDraft || !$('vEditBox')) return;
  if ($('vEditBox').readOnly) return;
  const key = editorDraftKey();
  if (!key) return;
  try {
    if (dirtyEdit()) sessionStorage.setItem(key, JSON.stringify({ text: refreshEditorDraft().text, sha: viewing.sha256 }));
    else sessionStorage.removeItem(key);
  } catch { editorStatus('无法暂存草稿，请复制后再离开', false); }
}
window.addEventListener('pagehide', checkpointEditor);
function offerEditorDraft() {
  const key = editorDraftKey();
  if (!key) return;
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(key)); } catch { return; }
  if (!saved || typeof saved.text !== 'string') return;
  saved.value = saved.text.replace(/\r\n?/g, '\n');
  if (saved.value === editBase) return checkpointEditor();
  const changed = saved.sha !== viewing.sha256;
  editorStatus(changed ? '电脑文件已更新，请对比后再恢复草稿' : '发现未保存的草稿', !changed);
  const box = $('vEditBox');
  const action = (title, fn) => {
    const button = document.createElement('button');
    button.textContent = I18N.tr(title);
    button.onclick = fn;
    $('vStatus').append(' ', button);
  };
  if (changed) {
    const before = editBase.split('\n'), after = saved.value.split('\n');
    let first = 0, end = 0;
    while (first < before.length && before[first] === after[first]) first++;
    while (end < Math.min(before.length,after.length) - first &&
      before[before.length-1-end] === after[after.length-1-end]) end++;
    const preview = document.createElement('pre');
    preview.textContent = [I18N.tr('电脑版本'), before.slice(first,before.length-end).join('\n'),
      I18N.tr('草稿版本'), after.slice(first,after.length-end).join('\n')].join('\n');
    $('vStatus').append(preview);
  }
  box.readOnly = true;
  const finish = () => {
    box.readOnly = false;
    $('vStatus').replaceChildren();
    $('vStatus').hidden = true;
    checkpointEditor();
    box.focus();
  };
  action('恢复草稿', () => {
    box.value = saved.value;
    editDraft = { value:saved.value, text:saved.text };
    finish();
  });
  action('丢弃草稿', () => { if (confirm(I18N.tr('确定丢弃草稿？'))) finish(); });
}
function stopVideo() {
  if (filePdf) {
    filePdf.controller.abort();
    filePdf.render?.cancel();
    filePdf.task?.destroy();
    filePdf = null;
  }
  const video = $('vBody').querySelector('video');
  if (video) { video.onerror = null; video.pause(); video.removeAttribute('src'); video.load(); }
}
// Keep gestures local to this preview; the original media source and controls are unchanged.
function videoGestures(video) {
  const preview = document.createElement('div');
  preview.className = 'videoPreview';
  const tools = document.createElement('div');
  tools.className = 'videoViewTools';
  const hint = document.createElement('span');
  hint.textContent = '双指缩放与移动';
  const fit = document.createElement('button');
  fit.textContent = '适应';
  const stage = document.createElement('div');
  stage.className = 'videoViewStage';
  tools.append(hint, fit);
  stage.append(video);
  preview.append(tools, stage);
  let zoom = 1, x = 0, y = 0, gesture = null;
  const pointers = new Map();
  const paint = () => {
    const limitX = video.clientWidth * (zoom - 1) / 2;
    const limitY = video.clientHeight * (zoom - 1) / 2;
    x = Math.max(-limitX, Math.min(limitX, x));
    y = Math.max(-limitY, Math.min(limitY, y));
    video.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
  };
  const begin = () => {
    const points = [...pointers.values()];
    if (points.length === 2) {
      const [a, b] = points;
      const rect = stage.getBoundingClientRect();
      gesture = { zoom, distance: Math.hypot(a.x - b.x, a.y - b.y),
        anchorX: ((a.x + b.x) / 2 - rect.left - rect.width / 2 - x) / zoom,
        anchorY: ((a.y + b.y) / 2 - rect.top - rect.height / 2 - y) / zoom };
    } else gesture = points.length === 1 ? { point: points[0], x, y } : null;
  };
  stage.onpointerdown = e => {
    // Let the native playback/seek/fullscreen bar handle its own touches.
    if (video.tagName === 'VIDEO' && e.clientY >= stage.getBoundingClientRect().bottom - 52) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (zoom > 1 || pointers.size > 1) {
      e.preventDefault();
      stage.setPointerCapture(e.pointerId);
    }
    begin();
  };
  stage.onpointermove = e => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2 && gesture?.distance) {
      e.preventDefault();
      const [a, b] = [...pointers.values()];
      const rect = stage.getBoundingClientRect();
      zoom = Math.max(1, Math.min(8, gesture.zoom * Math.hypot(a.x - b.x, a.y - b.y) / gesture.distance));
      x = (a.x + b.x) / 2 - rect.left - rect.width / 2 - gesture.anchorX * zoom;
      y = (a.y + b.y) / 2 - rect.top - rect.height / 2 - gesture.anchorY * zoom;
      paint();
    } else if (pointers.size === 1 && gesture?.point && zoom > 1) {
      e.preventDefault();
      x = gesture.x + e.clientX - gesture.point.x;
      y = gesture.y + e.clientY - gesture.point.y;
      paint();
    }
  };
  const end = e => { pointers.delete(e.pointerId); begin(); };
  stage.onpointerup = end;
  stage.onpointercancel = end;
  stage.onlostpointercapture = end;
  fit.onclick = () => { pointers.clear(); gesture = null; zoom = 1; x = y = 0; paint(); };
  return preview;
}
function openChatImage(source, imageId = '') {
  fileRequestId++;
  finishFileRead();
  finishFileSave();
  returnToBrowser = null;
  stopVideo(); leaveEdit();
  $('vStatus').hidden = true;
  $('vChanges').hidden = true;
  if (!$('viewer').classList.contains('open')) {
    $('viewer').classList.add('open');
    history.pushState({ viewer: true }, '');
  }
  showFile({ name: '图片', image: source });
  const url = new URL(source, location.href);
  if (['blob:', 'data:'].includes(url.protocol) || url.origin === location.origin) {
    const ext = imageId.split('.').slice(1).join('.') || /^data:image\/([a-z0-9.+-]+)/i.exec(source)?.[1];
    fileDownload = { image: source, name: ext ? 'image.' + ext : 'image' };
    $('vDownload').hidden = false;
  }
  $('vWrap').hidden = true;
  const image = $('vBody').querySelector('img');
  image.draggable = false;
  const preview = videoGestures(image);
  preview.classList.add('chatImagePreview');
  $('vBody').replaceChildren(preview);
}
function leaveEdit() {
  clearDocumentPreview();
  editing = false;
  editDraft = null;
  $('vBody').classList.remove('editing');
  $('vEdit').textContent = '编辑';
  $('vWrap').hidden = false;
  $('vFind').hidden = false;
  $('vTools').hidden = true;
  $('vSearch').hidden = true;
}
let fileDownload = null;
$('vDownload').onclick = async () => {
  const target = fileDownload;
  $('vDownload').disabled = true;
  try {
    if (target.image) {
      const link = document.createElement('a');
      link.href = target.image;
      link.download = target.name;
      link.click();
      return;
    }
    const computer = target.source.computer();
    if (!computer) throw new Error('电脑授权已变化，请重新打开文件');
    await downloadComputerFiles(computer, [target.path]);
  }
  catch (error) { if (fileDownload === target) status(error.message); }
  finally { if (fileDownload === target) $('vDownload').disabled = false; }
};
async function openFile(ref, diff = '', fromChanges = false, computer = null) {
  const source = computer ? new SourceRef(computer, 'computer-file') : SourceRef.current('chat-file');
  const relay = computer?.relay || base;
  fileDownload = null;
  $('vDownload').hidden = true;
  const requestId = ++fileRequestId;
  finishFileRead();
  finishFileSave();
  returnToBrowser = computer && sheetKind === 'computer-files' ? { browser: computerFiles, scroll: $('sheet').scrollTop } : null;
  stopVideo();
  leaveEdit();
  viewing = null;
  documentModeChosen = false;
  $('vStatus').hidden = true;
  vOnly = false;
  vExpand.clear();
  $('vTools').hidden = true;
  $('vChanges').hidden = true;
  $('vEdit').hidden = true;
  $('vName').textContent = ref.split(/[\\/]/).pop();
  $('vPath').textContent = '';
  $('vBody').innerHTML = '<div class="note">正在从电脑读取…</div>';
  if (!$('viewer').classList.contains('open')) {
    $('viewer').classList.add('open');
    history.pushState({ viewer: true }, '');
  }
  readingFile = { source, relay, displayComputer: computer, fromChanges, diff, name: ref.split(/[\\/]/).pop(),
    controller: computer ? new AbortController() : null,
    timer: setTimeout(() => failFileRead('文件读取结果尚未返回，请重试', source.computerId, source.capability), 30000) };
  if (computer) {
    try {
      const data = await computerFileRequest(computer, '/api/transfer/preview?' + new URLSearchParams({ path: ref, theme: document.documentElement.dataset.theme }),
        { signal: readingFile.controller.signal, timeout: 30000 });
      if (requestId === fileRequestId && source.computer()) showFile({ ...data, computer });
    } catch (error) { if (requestId === fileRequestId) failFileRead(error.message, source.computerId, source.capability); }
    return;
  }
  if (!send({ t: 'file', path: ref, diff, requestId, ...(fromChanges ? { changes: true } : {}) })) failFileRead('未连接，文件未读取，请重试');
}

function showFile(m) {
  if (!$('viewer').classList.contains('open') || m.loading) return;
  const read = readingFile;
  const source = read?.source.withRoot(m.root);
  fileDownload = source && m.path && !m.error && !m.host ? { source, path: m.path } : null;
  $('vDownload').textContent = I18N.tr('下载');
  $('vDownload').hidden = !fileDownload;
  $('vDownload').disabled = false;
  finishFileRead();
  stopVideo();
  leaveEdit();
  viewing = m.text != null ? { ...m, source, fromChanges: Boolean(read?.fromChanges || m.fromChanges), ...(read?.diff && !m.diff ? { diff: read.diff } : {}) } : null;
  $('vFind').hidden = m.text == null;
  $('vEdit').hidden = !m.editable;
  $('vEdit').disabled = Boolean(saving);
  $('vName').textContent = m.name || '';
  // Leading LRM keeps the rtl ellipsis from reordering the path's slashes.
  $('vPath').textContent = m.path ? '\u200e' + (m.computer ? m.computer.name + ' · ' : '') + m.path + (m.size != null ? ` · ${fmtSize(m.size)}` : '') : '';
  const body = $('vBody');
  if (m.error) {
    body.innerHTML = `<div class="note err">${esc(m.error)}</div>${m.computer ? '' : `<div class="note">${esc(appMessage('可以切到「画面」在 {app} 里打开'))}</div>`}`;
    return;
  }
  if (m.downloadOnly) {
    $('vWrap').hidden = true;
    body.innerHTML = '<div class="note">' + (/\.zip$/i.test(m.path) ? 'ZIP 压缩包' : '此格式暂不支持预览') + '，请点击上方“下载”保存原文件。</div>';
    return;
  }
  if (m.video) {
    $('vWrap').hidden = true;
    body.innerHTML = '';
    const video = document.createElement('video');
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.onerror = () => {
      const note = document.createElement('div');
      note.className = 'note err';
      note.textContent = '视频无法播放，请重新打开；若仍失败，请检查网络或视频编码。';
      body.append(note);
    };
    body.append(videoGestures(video));
    const computer = read?.displayComputer || currentComputer();
    if (computer?.hub) void hubMediaUrl(computer, m.video).then(url => {
      if (video.isConnected) video.src = url;
    }).catch(() => { if (video.isConnected) video.onerror(); });
    else video.src = (read?.relay || base) + m.video;
    return;
  }
  if (m.pdf) {
    $('vWrap').hidden = true;
    body.innerHTML = '<div class="note">正在从电脑读取…</div>';
    const requestId = fileRequestId;
    const state = filePdf = { controller: new AbortController(), task: null, render: null };
    const failed = error => {
      if (state.controller.signal.aborted || requestId !== fileRequestId) return;
      body.innerHTML = `<div class="note err">${esc(error.message)}</div>`;
    };
    (async () => {
      const [pdfjs, response] = await Promise.all([
        import('../pdfjs/pdf-6.4.299.min.mjs'),
        (async () => {
          const computer = read?.displayComputer || currentComputer();
          const url = computer?.hub ? await hubMediaUrl(computer, m.pdf) : (read?.relay || base) + m.pdf;
          return fetch(url, { signal: state.controller.signal, cache: 'no-store' });
        })(),
      ]);
      if (!response.ok) throw new Error('PDF 读取失败 (' + response.status + ')');
      const data = new Uint8Array(await response.arrayBuffer());
      if (state.controller.signal.aborted || requestId !== fileRequestId) return;
      const asset = name => new URL('pdfjs/' + name, document.baseURI).href;
      pdfjs.GlobalWorkerOptions.workerSrc = asset('pdf.worker-6.4.299.min.mjs');
      state.task = pdfjs.getDocument({ data, cMapUrl: asset('cmaps/'), cMapPacked: true,
        standardFontDataUrl: asset('standard_fonts/'), wasmUrl: asset('wasm/'), isEvalSupported: false });
      const pdf = await state.task.promise;
      if (state.controller.signal.aborted || requestId !== fileRequestId) return;
      const toolbar = document.createElement('div');
      toolbar.className = 'pdfPager';
      toolbar.innerHTML = `<button data-pdf-prev>${I18N.tr('上一页')}</button><span aria-live="polite"></span><button data-pdf-next>${I18N.tr('下一页')}</button>`;
      const previous = toolbar.querySelector('[data-pdf-prev]'), next = toolbar.querySelector('[data-pdf-next]'), counter = toolbar.querySelector('span');
      const pageBox = document.createElement('div'), canvas = document.createElement('canvas');
      pageBox.className = 'pdfPage pdfPreview';
      const preview = videoGestures(canvas);
      pageBox.append(preview);
      body.replaceChildren(toolbar, pageBox);
      let number = 1;
      const draw = async pageNumber => {
        previous.disabled = next.disabled = true;
        preview.querySelector('.videoViewTools button').click();
        const page = await pdf.getPage(pageNumber);
        if (state.controller.signal.aborted) return;
        const size = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: pageBox.clientWidth / size.width });
        const ratio = window.devicePixelRatio || 1;
        canvas.width = Math.ceil(viewport.width * ratio);
        canvas.height = Math.ceil(viewport.height * ratio);
        const render = state.render = page.render({ canvasContext: canvas.getContext('2d'), viewport,
          transform: [ratio, 0, 0, ratio, 0, 0] });
        await render.promise;
        if (state.controller.signal.aborted) return;
        state.render = null;
        number = pageNumber;
        counter.textContent = `${number} / ${pdf.numPages}`;
        previous.disabled = number === 1;
        next.disabled = number === pdf.numPages;
        body.scrollTop = 0;
      };
      previous.onclick = () => draw(number - 1).catch(failed);
      next.onclick = () => draw(number + 1).catch(failed);
      await draw(1);
    })().catch(failed);
    return;
  }
  if (m.image) {
    body.innerHTML = '';
    const img = new Image();
    img.src = m.image;
    body.append(img);
    return;
  }
  if (viewing && documentKind(viewing)) {
    $('vPreview').hidden = false;
    if (!viewing.diff && !viewing.line && !viewing.marks && !viewing.fromChanges && !viewing.newFile)
      return renderDocumentPreview(viewing);
    return showDocumentSource(viewing);
  }
  renderFileCode(viewing || m);
}


// ---- rendered document view ----
function csvPreviewRows(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === undefined) return null;
      if (c !== '"') cell += c;
      else if (text[i+1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === ',' || c === '\n' || c === undefined) {
      if (row.length >= 128) return null;
      row.push(cell);
      cell = '';
      if (c !== ',') {
        if (row.length > 1 || row[0]) rows.push(row);
        row = [];
      }
    } else cell += c;
  }
  return rows.length ? rows : null;
}

function renderDataPreview(body, m, kind) {
  if (m.truncated) return showDocumentSource(m);
  const add = (parent, tag, value = '') => {
    const el = document.createElement(tag);
    el.textContent = value;
    parent.append(el);
    return el;
  };
  if (kind === 'json') {
    // Keep numeric literals, duplicate keys and ordering intact.
    try { JSON.parse(m.text); } catch { return showDocumentSource(m); }
    let depth = 0, formatted = '';
    for (const [token] of m.text.matchAll(/"(?:\\.|[^"\\])*"|[^\s]/g)) {
      if (token === '}' || token === ']') formatted += '\n' + '  '.repeat(--depth);
      formatted += token;
      if (token === ':') formatted += ' ';
      if (token === '[' || token === '{') depth++;
      if (depth > 64 || formatted.length > 2000000) return showDocumentSource(m);
      if ('[{,'.includes(token)) formatted += '\n' + '  '.repeat(depth);
    }
    add(body, 'pre', formatted).className = 'rdDataJson';
    return;
  }
  const rows = csvPreviewRows(m.text);
  if (!rows) return showDocumentSource(m);
  const panel = add(body, 'div');
  panel.className = 'rdDataGrid';
  const hasHeader = rows[0].some(v => v.trim() && !Number.isFinite(Number(v)));
  const data = rows.slice(Number(hasHeader));
  const number = cell => cell?.trim() ? Number(cell) : NaN;
  const columns = rows[0].map((name, i) => ({ i, label: hasHeader && name || '#' + (i+1) }))
    .filter(({i}) => data.filter(row => Number.isFinite(number(row[i]))).length >= 2);
  const step = columns.length > 1 && hasHeader && columns.find(({ label }) =>
    /^(?:global[ _-]?step|steps?|epochs?|iter(?:ation)?s?)$/i.test(label.trim()));
  const series = step ? columns.filter(column => column !== step) : columns;
  add(panel, 'div', I18N.tr('表格预览行数') + ' ' + Math.min(rows.length, 201) + ' / ' + rows.length);
  if (series.length) {
    const label = add(panel, 'label', (step ? step.label + ' → ' : I18N.tr('按行号绘制') + ' '));
    const select = add(label, 'select');
    for (const col of series) add(select, 'option', col.label).value = col.i;
    const range = add(panel, 'output');
    const canvas = add(panel, 'canvas');
    canvas.width = 900;
    canvas.height = 220;
    const draw = () => {
      const points = data.map((row, index) => [step ? number(row[step.i]) : index, number(row[select.value])]);
      let lo = Infinity, hi = -Infinity, left = Infinity, right = -Infinity;
      for (const [x, y] of points) if (Number.isFinite(x) && Number.isFinite(y)) {
        lo = Math.min(lo, y); hi = Math.max(hi, y); left = Math.min(left, x); right = Math.max(right, x);
      }
      const scale = (value, min, max) => {
        if (min === max) return 0.5;
        const norm = Math.max(Math.abs(min), Math.abs(max));
        return (value / norm - min / norm) / (max / norm - min / norm);
      };
      range.textContent = ' min ' + lo + ' · max ' + hi;
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0,0,900,220);
      ctx.beginPath();
      ctx.strokeStyle = '#259ea6';
      ctx.lineWidth = 2;
      let gap = true;
      points.forEach(([horizontal, vertical]) => {
        if (!Number.isFinite(horizontal) || !Number.isFinite(vertical)) { gap = true; return; }
        const x = 4 + 892 * scale(horizontal, left, right), y = 214 - 208 * scale(vertical, lo, hi);
        if (gap) ctx.moveTo(x,y);
        else ctx.lineTo(x,y);
        gap = false;
      });
      ctx.stroke();
    };
    select.onchange = draw;
    draw();
  }
  const table = add(panel, 'table');
  rows.slice(0,201).forEach((row,i) => {
    const tr = add(table,'tr');
    for (const cell of row) add(tr, hasHeader && !i ? 'th' : 'td', cell);
  });
}

function documentKind(m) {
  if (typeof m?.text !== 'string') return '';
  const name = m.path || m.name || '';
  if (/\.csv$/i.test(name)) return 'csv';
  if (/\.json$/i.test(name)) return 'json';
  return /\.(md|markdown)$/i.test(name) ? 'markdown' : /\.html?$/i.test(name) ? 'html' : '';
}
function clearDocumentPreview() {
  const old = documentPreview;
  documentPreview = null;
  if (old?.frame) {
    removeEventListener('message', old.ready);
    old.frame.contentWindow?.postMessage({ type: 'ra-html-preview' }, '*');
    old.frame.remove();
  }
  $('vBody').classList.remove('documentPreview', 'htmlDocumentPreview');
  $('vPreview').hidden = true;
}
function documentRelative(ref, image = false) {
  const parts = String(ref).split('#');
  let value;
  try { value = decodeURIComponent(parts[0]); } catch { return null; }
  if (!value || /^[\/\\~]|^[a-z][a-z0-9+.-]*:/i.test(value) || /[\\\x00-\x1f:]/.test(value)) return null;
  if (image && value.split('/').includes('..')) return null;
  return value;
}
function documentLinkPath(file, relative) {
  const normalized = String(file).replaceAll('\\', '/');
  const directory = normalized.slice(0, normalized.lastIndexOf('/') + 1);
  if (!directory) return null;
  const root = directory.startsWith('//') ? directory.split('/').slice(0, 4).join('/') + '/'
    : /^[A-Za-z]:\//.test(directory) ? directory.slice(0, 3) : directory.startsWith('/') ? '/' : '';
  if (!root) return null;
  const parts = directory.slice(root.length).split('/').filter(Boolean);
  for (const part of relative.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { if (!parts.length) return null; parts.pop(); }
    else parts.push(part);
  }
  return root + parts.join('/');
}
function renderDocumentPreview(m) {
  const kind = documentKind(m);
  if (!kind) return;
  clearDocumentPreview();
  closeSearch();
  $('vPreview').hidden = false;
  $('vPreview').textContent = I18N.tr('源码');
  $('vWrap').hidden = true;
  $('vFind').hidden = kind === 'html';
  $('vChanges').hidden = true;
  const body = $('vBody'), state = documentPreview = { kind, file: m };
  body.classList.add('documentPreview');
  body.replaceChildren();
  body.scrollTop = 0;
  if (m.truncated) {
    const note = document.createElement('div');
    note.className = 'documentTruncated';
    note.textContent = I18N.tr('文件太长，只显示了前 512 KB');
    body.append(note);
  }
  if (kind === 'csv' || kind === 'json') return renderDataPreview(body, m, kind);
  if (kind === 'html') {
    body.classList.add('htmlDocumentPreview');
    // Blob documents inherit their creator's CSP. A separately sandboxed
    // shell keeps inline scripts available only inside the preview.
    const template = document.createElement('template');
    template.innerHTML = '<iframe src="html-preview.html" sandbox="allow-scripts" referrerpolicy="no-referrer" class="htmlPreviewFrame"></iframe>';
    const frame = state.frame = template.content.firstElementChild;
    frame.title = I18N.tr('HTML 预览');
    state.ready = event => {
      if (documentPreview !== state || event.source !== frame.contentWindow || event.origin !== 'null' || event.data?.type !== 'ra-html-preview-ready') return;
      removeEventListener('message', state.ready);
      frame.contentWindow.postMessage({ type: 'ra-html-preview', text: m.text }, '*');
    };
    addEventListener('message', state.ready);
    body.append(frame);
    return;
  }
  const article = document.createElement('article');
  article.className = 'documentMarkdown';
  article.innerHTML = documentMarkdown.render(m.text);
  for (const table of article.querySelectorAll('table')) {
    const scroll = document.createElement('div');
    scroll.className = 'documentTable';
    table.replaceWith(scroll);
    scroll.append(table);
  }
  body.append(article);
  typesetMath(article);
  article.addEventListener('click', event => {
    const link = event.target.closest('a[data-document-link]');
    if (!link || documentPreview !== state) return;
    event.preventDefault();
    const relative = documentRelative(link.dataset.documentLink);
    const target = relative && documentLinkPath(m.path, relative);
    const source = m.source, computer = source?.computer();
    if (!target || !computer || source.capability === 'chat-file' && !source.isCurrent()) return;
    const back = returnToBrowser;
    void openFile(target, '', false, source.capability === 'computer-file' ? computer : null);
    if (back) returnToBrowser = back;
  });
  if (!m.documentImages || !/^\/api\/doc-image\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(m.documentImages)) return;
  const computer = m.source?.computer();
  if (!computer) return;
  for (const img of article.querySelectorAll('img[data-document-image]')) {
    const relative = documentRelative(img.dataset.documentImage, true);
    if (!relative) continue;
    const route = m.documentImages + '?' + new URLSearchParams({ path: relative });
    img.referrerPolicy = 'no-referrer';
    img.loading = 'lazy';
    if (computer.hub) void hubMediaUrl(computer, route).then(url => {
      if (documentPreview === state && img.isConnected && m.source.computer()) img.src = url;
    }).catch(() => {});
    else img.src = computer.relay + route;
  }
}
function showDocumentSource(m) {
  clearDocumentPreview();
  $('vPreview').hidden = !documentKind(m);
  $('vPreview').textContent = I18N.tr('预览');
  $('vWrap').hidden = false;
  $('vFind').hidden = false;
  renderFileCode(m);
}
$('vPreview').onclick = () => {
  if (!documentKind(viewing) || saving) return;
  if (editing) {
    if (dirtyEdit() && !confirm('还有没保存的修改，确定离开？')) return;
    leaveEdit();
    $('vStatus').hidden = true;
  }
  documentModeChosen = true;
  if (documentPreview) showDocumentSource(viewing);
  else renderDocumentPreview(viewing);
};

// ---- themed code view ----
// Palette colours come from the relay; only strict hex is allowed into style.
const HL_HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const hcol = v => typeof v === 'string' && HL_HEX.test(v) ? v : null;
let vMarks = null, vMarkLine = [], vOnly = false, vExpand = new Set(), vIdx = -1;
function renderFileCode(m) {
  const body = $('vBody');
  const hl = m.hl?.theme ? m.hl : null;
  const pal = (hl?.palette || []).map(hcol);
  const col = k => hcol(hl?.theme?.[k]);
  vMarks = m.marks || null;
  const A = new Set(vMarks?.add || []), M = new Set(vMarks?.mod || []), D = new Set(vMarks?.del || []);
  vMarkLine = [...new Set([...A, ...M, ...D])].sort((a, b) => a - b);
  vIdx = -1;
  $('vChanges').hidden = !vMarks && !m.newFile;
  $('vOnly').classList.toggle('on', vOnly);
  $('vChangeCount').textContent = vMarkLine.length ? `–/${vMarkLine.length}` : '';
  $('vSrc').textContent = m.newFile
    ? (m.markSource === 'commit' ? `提交 ${m.commit} 新增的文件` : '新文件')
    : vMarks ? (m.markSource === 'agent' ? 'Agent 的改动' : m.markSource === 'commit' ? `提交 ${m.commit} 的改动${m.subject ? ` · ${String(m.subject).slice(0, 40)}` : ''}` : '对比 Git') : '';
  const near = n => !vOnly || vMarkLine.some(k => Math.abs(k - n) <= 3);
  const src = hl ? hl.lines : m.text.replace(/\n$/, '').split('\n').map(l => [[l, -1, 0]]);
  const vars = [
    hl ? `background:${col('bg') || 'var(--pre-bg)'};color:${col('fg') || 'inherit'}` : '',
    `--ga:${col('gutterAdd') || '#2ea043'}`, `--gm:${col('gutterMod') || '#3b8eea'}`, `--gd:${col('gutterDel') || '#f14c4c'}`,
    `--ab:${col('addBg') || 'rgba(46,160,67,.15)'}`, `--mb:${col('modBg') || 'rgba(59,142,234,.15)'}`,
    `--ln:${col('lineNo') || ''}`, `--sel:${col('selection') || ''}`,
  ].filter(Boolean).join(';');
  const code = document.createElement('div');
  code.className = 'code';
  code.style.cssText = vars;
  const toks = (t2) => t2.map(([t, pi, bits]) => {
    const c = pi >= 0 ? pal[pi] : null;
    const cls = 'tok' + (bits & 1 ? ' b' : '') + (bits & 2 ? ' i' : '') + (bits & 4 ? ' u' : '');
    return `<span class="${cls}"${c ? ` style="color:${c}"` : ''}>${esc(t)}</span>`;
  }).join('');
  const lineHtml = n => `<div class="l${n === m.line ? ' hl' : ''}${A.has(n) ? ' mk-add' : M.has(n) ? ' mk-mod' : ''}" data-n="${n}"><i>${n}</i><span class="lc">${toks(src[n - 1] || [['', -1, 0]]) || ' '}</span></div>${D.has(n) ? '<div class="dm"></div>' : ''}`;
  const total = src.length;
  if (D.has(0)) code.insertAdjacentHTML('beforeend', '<div class="dm"></div>');
  let n = 0;
  const renderChunk = () => {
    if (!body.contains(code)) return;
    let html = '';
    const end = Math.min(total, n + 300);
    while (n < end) {
      n++;
      if (vOnly && !near(n)) {
        let k = n;
        while (k < total && !near(k + 1)) k++;
        html += vExpand.has(n) ? rangeHtml(n, k) : `<div class="gap" data-gap="${n}">${I18N.tr(`⋯ ${k - n + 1} 行未改动`)}</div>`;
        n = k;
      } else html += lineHtml(n);
    }
    code.insertAdjacentHTML('beforeend', html);
    if (n < total) setTimeout(renderChunk, 0);
    else {
      code.dataset.complete = '1';
      if (!body.contains(code)) return;
      if (m.line) code.querySelector(`[data-n="${m.line}"]`)?.scrollIntoView({ block: 'center' });
      if (!$('vSearch').hidden && !editing && viewing === m) findInFile();
    }
  };
  const rangeHtml = (a, b) => { let s = ''; for (let k = a; k <= b; k++) s += lineHtml(k); return s; };
  body.replaceChildren(code);
  if (m.diff) {
    const diff = document.createElement('details');
    diff.className = 'toolrow open';
    diff.innerHTML = '<summary>本轮修改内容</summary><div class="tdiff">' + m.diff.split('\n').map(l => `<div class="dl ${l.startsWith('+') ? 'di' : l.startsWith('-') ? 'dd' : ''}">${esc(l)}</div>`).join('') + '</div>';
    body.prepend(diff);
  }
  renderChunk();
  if (m.truncated) code.insertAdjacentHTML('beforeend', '<div class="note">文件太长，只显示了前 512 KB</div>');
}
function jumpMark(dir) {
  if (!vMarkLine.length) return;
  vIdx = (vIdx + dir + vMarkLine.length) % vMarkLine.length;
  $('vChangeCount').textContent = `${vIdx + 1}/${vMarkLine.length}`;
  const n = vMarkLine[vIdx];
  if (vOnly && !$('vBody').querySelector(`[data-n="${n}"]`)) { vOnly = false; vExpand.clear(); renderFileCode(viewing); }
  $('vBody').querySelector(`[data-n="${n}"]`)?.scrollIntoView({ block: 'center' });
}
$('vChangePrev').onclick = () => jumpMark(-1);
$('vChangeNext').onclick = () => jumpMark(1);
$('vOnly').onclick = () => { vOnly = !vOnly; vExpand.clear(); if (viewing) renderFileCode(viewing); };
$('vBody').addEventListener('click', e => {
  const g = e.target.closest('.gap');
  if (!g || !viewing) return;
  vExpand.add(Number(g.dataset.gap));
  renderFileCode(viewing);
});

const fmtSize = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';

function onSaved(m) {
  const submitted = saving;
  if (!submitted || m.requestId !== submitted.requestId || m.path !== submitted.path || (m.host || '') !== submitted.host) return;
  finishFileSave();
  if (!viewing || fileRequestId !== submitted.viewRequestId || viewing.path !== submitted.path || (viewing.host || '') !== submitted.host) return;
  if (!m.ok) {
    if (!['file_version_conflict', 'file_version_required'].includes(m.code)) return fileSaveStatus(submitted, m.error || '保存失败', false);
    editorStatus('电脑文件已变化。可复制草稿，或重新载入后点编辑对比。', false);
    const copy = document.createElement('button');
    copy.textContent = I18N.tr('复制草稿');
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText($('vEditBox').value);
        copy.textContent = I18N.tr('已复制');
      } catch { copy.textContent = I18N.tr('请手动复制编辑框内容'); }
    };
    const reload = document.createElement('button');
    reload.textContent = I18N.tr('重新载入并对比');
    reload.onclick = () => {
      const key = editorDraftKey();
      if (!key || !dirtyEdit() || !viewing.source.isCurrent()) return editorStatus('请复制草稿后重新打开文件', false);
      checkpointEditor();
      try {
        if (JSON.parse(sessionStorage.getItem(key))?.text !== refreshEditorDraft().text) return;
      } catch { return; }
      const computer = viewing.source.capability === 'computer-file' ? viewing.source.computer() : null;
      void openFile(viewing.path, '', false, computer);
    };
    $('vStatus').append(' ', copy, ' ', reload);
    return;
  }
  viewing.sha256 = m.sha256;
  viewing.text = submitted.text;
  editBase = submitted.value;
  checkpointEditor();
  viewing.hl = null;
  viewing.size = m.size;
  fileSaveStatus(submitted, '已保存');
}
function finishFileSave() {
  if (saving?.source.isCurrent()) finishPending(['正在保存…']);
  saving = null;
  $('vEdit').disabled = false;
}
function failFileSave(message) {
  const submitted = saving;
  if (!submitted) return;
  finishFileSave();
  fileSaveStatus(submitted, message, false);
}
function waitFileSave(computer = currentComputer()?.id || '') {
  if (!saving || saving.source.computerId !== computer) return;
  fileSaveStatus(saving, '连接已断开，等待电脑端保存结果');
}
function fileSaveStatus(submitted, message, ok = true) {
  editorStatus(message, ok);
  if (submitted.source.isCurrent()) status(message, ok);
}
function editorStatus(message, ok = true) {
  $('vStatus').hidden = false;
  $('vStatus').textContent = I18N.tr(message);
  $('vStatus').className = ok ? '' : 'err';
}
function saveEdit() {
  if (!editing || saving || !$('vEditBox') || $('vEditBox').readOnly) return;
  const draft = refreshEditorDraft();
  if (draft.value === editBase) {
    editDraft = { value: editBase, text: viewing.text };
    return editorStatus('文件未修改');
  }
  const source = viewing.source;
  const conversation = source?.capability === 'chat-file';
  if (!source || conversation && !source.isCurrent()) return editorStatus('文件来源会话已切换，请返回该会话后保存', false);
  const link = source.link();
  if (!link || conversation && (!authed || ws !== link.socket)) return editorStatus('未连接，文件未发送保存，请重试', false);
  const submitted = saving = { requestId: ++saveRequestId, viewRequestId: fileRequestId, path: viewing.path,
    host: viewing.host || '', ...draft, source };
  $('vEdit').disabled = true;
  fileSaveStatus(submitted, '正在保存…');
  const message = { t: conversation ? 'saveFile' : 'saveComputerFile', requestId: submitted.requestId,
    path: submitted.path, text: submitted.text, expected_sha256: viewing.sha256, ...(conversation ? { sel: source.selection, host: submitted.host, root: source.root } : {}) };
  if (!desktopAction(message)) return link.send(message);
  sendDesktopOperation(message, source.computerId, link.socket, {
    device: source.deviceId, resultType: 'saved',
    complete: result => {
      if (saving !== submitted) return;
      if (!result.ok && !result.path) return failFileSave(result.error);
      onSaved(result);
    },
  });
}

function closeViewer() {
  if (dirtyEdit() && !confirm('还有没保存的修改，确定离开？')) {
    if (!history.state?.viewer) history.pushState({ viewer: true }, '');
    $('viewer').classList.add('open');
    return;
  }
  fileRequestId++;
  finishFileRead();
  finishFileSave();
  stopVideo();
  leaveEdit();
  viewing = null;
  $('vEdit').hidden = true;
  $('viewer').classList.remove('open');
  $('vBody').innerHTML = '';
  if (returnToBrowser) {
    computerFiles = returnToBrowser.browser; computerFiles.scroll = returnToBrowser.scroll;
    returnToBrowser = null;
    showComputerFiles();
  }
}
$('vClose').onclick = () => history.state?.viewer ? history.back() : closeViewer();
window.addEventListener('popstate', () => { if ($('viewer').classList.contains('open')) closeViewer(); });
$('vEdit').onclick = () => {
  if (!viewing?.text && viewing?.text !== '') return;
  if (!editing) {
    clearDocumentPreview();
    if (documentKind(viewing)) closeSearch();
    $('vPreview').hidden = !documentKind(viewing);
    $('vPreview').textContent = I18N.tr('预览');
    editing = true;
    $('vBody').classList.add('editing');
    $('vBody').innerHTML = '<textarea id="vEditBox" spellcheck="false" autocapitalize="off" autocorrect="off"></textarea>';
    $('vEditBox').value = viewing.text;
    editBase = $('vEditBox').value;
    editDraft = { value: editBase, text: viewing.text };
    $('vEdit').textContent = I18N.tr('保存');
    $('vWrap').hidden = true;
    $('vFind').hidden = true;
    $('vTools').hidden = false;
    $('vChanges').hidden = true;
    $('vEditBox').addEventListener('input', () => {
      refreshEditorDraft();
      if (!$('vSearch').hidden) findInFile(0);
    });
    offerEditorDraft();
    $('vEditBox').focus();
    return;
  }
  saveEdit();
};
$('vWrap').onclick = () => {
  const on = !$('vBody').classList.contains('wrap');
  $('vBody').classList.toggle('wrap', on);
  $('vWrap').classList.toggle('on', on);
  store.set('wrap', on ? null : 'off');
};

function editInsert(value) {
  const box = $('vEditBox');
  box.focus();
  document.execCommand('insertText', false, value);
}
function indentEdit(remove = false) {
  const box = $('vEditBox'), value = box.value;
  const a = box.selectionStart, b = box.selectionEnd;
  const existing = /^([ \t]+)\S/m.exec(value)?.[1] || '';
  const unit = existing.includes('\t') ? '\t' : ' '.repeat(existing.length === 2 ? 2 : 4);
  if (a === b && !remove) { editInsert(unit); return; }
  const start = a === 0 ? 0 : value.lastIndexOf('\n', a - 1) + 1;
  const last = b > a && value[b - 1] === '\n' ? b - 1 : b;
  const next = value.indexOf('\n', last);
  const end = next < 0 ? value.length : next;
  const lines = value.slice(start, end).split('\n');
  const changes = lines.map(line => remove ? -(line[0] === '\t' ? 1 : Math.min(unit.length, /^ */.exec(line)[0].length)) : unit.length);
  const result = lines.map((line, i) => remove ? line.slice(-changes[i]) : unit + line).join('\n');
  box.setSelectionRange(start, end);
  editInsert(result);
  const shift = remove ? -Math.min(-changes[0], a - start) : changes[0];
  box.setSelectionRange(a + shift, a === b ? a + shift : b + changes.reduce((n, d) => n + d, 0));
}
let searchIndex = -1, searchQuery = '';
function findInFile(step = 0) {
  const query = $('vQuery').value;
  const value = editing ? $('vEditBox').value : viewing?.text || '';
  const hits = [];
  if (query) for (let at = value.indexOf(query); at >= 0; at = value.indexOf(query, at + query.length)) hits.push(at);
  if (query !== searchQuery) { searchIndex = -1; searchQuery = query; }
  searchIndex = hits.length ? ((searchIndex < 0 ? 0 : searchIndex + step) % hits.length + hits.length) % hits.length : -1;
  $('vCount').textContent = hits.length ? `${searchIndex + 1} / ${hits.length}` : '0 / 0';
  if (editing) {
    if (hits.length) {
      const box = $('vEditBox'), at = hits[searchIndex];
      box.setSelectionRange(at, at + query.length);
      box.scrollTop = Math.max(0, (value.slice(0, at).split('\n').length - 3) * parseFloat(getComputedStyle(box).lineHeight));
    }
  } else {
    const line = hits.length ? value.slice(0, hits[searchIndex]).split('\n').length : -1;
    if (line > 0 && vOnly && !$('vBody').querySelector(`[data-n="${line}"]`) && $('vBody').querySelector('.code')?.dataset.complete) {
      const gap = [...$('vBody').querySelectorAll('.gap')].reverse().find(el => Number(el.dataset.gap) <= line);
      if (gap) { vExpand.add(Number(gap.dataset.gap)); renderFileCode(viewing); return; }
    }
    $('vBody').querySelectorAll('.l').forEach(el => el.classList.toggle('searchHit', Number(el.dataset.n) === line));
    $('vBody').querySelector('.searchHit')?.scrollIntoView({ block: 'center' });
  }
}
function openSearch() {
  if (documentPreview && documentPreview.kind !== 'html') { documentModeChosen = true; showDocumentSource(viewing); }
  if (documentPreview?.kind === 'html') return;
  $('vSearch').hidden = false;
  $('vQuery').focus();
  $('vQuery').select();
  findInFile();
}
function closeSearch() {
  $('vSearch').hidden = true;
  $('vBody').querySelector('.searchHit')?.classList.remove('searchHit');
  if (editing) $('vEditBox').focus();
}
async function editAction(action) {
  const box = $('vEditBox');
  if (box?.readOnly && action !== 'copy') return;
  if (action === 'search') return openSearch();
  if (action === 'more') {
    for (const button of $('vTools').querySelectorAll('[data-edit="undo"], [data-edit="redo"], [data-edit="all"]')) button.hidden = !button.hidden;
    return;
  }
  if (!editing) return;
  if (action === 'copy') {
    const selected = box.value.slice(box.selectionStart, box.selectionEnd);
    await copyText(selected || box.value, null, false);
    status(selected ? '已复制' : '已复制全文');
  } else if (action === 'paste') {
    try { const value = await navigator.clipboard.readText(); editInsert(value); }
    catch { status('请长按编辑框粘贴', false); }
  } else if (action === 'indent' || action === 'outdent') indentEdit(action === 'outdent');
  else if (action === 'all') { box.focus(); box.select(); }
  else { box.focus(); document.execCommand(action); }
}
function editKey(e) {
  if (e.isComposing || e.keyCode === 229) return;
  const command = e.ctrlKey || e.metaKey;
  if (command && e.key.toLowerCase() === 'f') { e.preventDefault(); openSearch(); }
  else if (command && e.key.toLowerCase() === 's' && editing) { e.preventDefault(); saveEdit(); }
  else if (e.key === 'Escape' && !$('vSearch').hidden) { e.preventDefault(); closeSearch(); }
  else if (e.key === 'Tab' && e.target.id === 'vEditBox') { e.preventDefault(); indentEdit(e.shiftKey); }
}
$('viewer').addEventListener('keydown', editKey);
$('vTools').addEventListener('pointerdown', e => { if (e.target.closest('button')) e.preventDefault(); });
$('vTools').addEventListener('click', e => { const button = e.target.closest('[data-edit]'); if (button) editAction(button.dataset.edit); });
$('vQuery').addEventListener('input', () => findInFile());
$('vQuery').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); findInFile(e.shiftKey ? -1 : 1); } });
$('vFind').onclick = openSearch;
$('vPrev').onclick = () => findInFile(-1);
$('vNext').onclick = () => findInFile(1);
$('vSearchClose').onclick = closeSearch;

