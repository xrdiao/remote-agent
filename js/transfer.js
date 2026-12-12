function transferComputerOptions(rows, id, scope = rows) {
  return rows.map(row => {
    const name = row.name || row.id;
    const label = scope.some(other => other.id !== row.id && other.name === name) ? `${row.id.slice(-6)} · ${name}` : name;
    return `<option value="${esc(row.id)}"${row.id === id ? ' selected' : ''}>${esc(label)}</option>`;
  }).join('');
}

/* File transfer belongs to its selected computer; it never changes the active Agent or its editor. */
let transferComputer = null, transferTab = 'download', transferDirectory = null, transferPicker = null;
let transferUploadPath = '', transferSelection = new Map(), transferRequest = 0;
const transferUploadQueues = new Map(), transferUploadRuns = new Map();
let transferUploads = [], transferUploading = false;
const transferDirectories = readUiPreference('transfer-directories');
const transferPeerRuns = new Set();
let transferClipboard = null, transferFileOperation = null;
let transferDownloadRequest = null;
const transferPanel = document.createElement('section');
transferPanel.id = 'transfer';
transferPanel.hidden = true;
transferPanel.setAttribute('role', 'dialog');
transferPanel.setAttribute('aria-modal', 'true');
transferPanel.setAttribute('aria-label', '文件传输');
transferPanel.innerHTML = `<div class="transferHeader"><button id="transferClose" class="transferIcon" aria-label="返回">‹</button><h3>文件传输</h3>
  <details id="transferMore"><summary aria-label="更多操作">⋯</summary><div class="transferMenu"><button id="transferNewFile">新建文件</button><button id="transferNewFolder">新建文件夹</button><button id="transferCopy">复制</button><button id="transferCut">剪切</button><button id="transferPaste">粘贴</button><button id="transferZip">压缩为 ZIP</button><button id="transferExtract">解压 ZIP</button><button id="transferHome">主目录</button><button id="transferRefresh">刷新目录</button><select id="transferRoots" aria-label="磁盘"></select></div></details></div>
  <div class="transferTabs" role="tablist"><button id="transferDownloadTab" role="tab">下载到手机</button><button id="transferUploadTab" role="tab">上传到电脑</button></div>
  <div class="transferBody"><div id="transferBrowser"><div class="transferNavigation"><div id="transferBrowserLabel" class="transferLabel">电脑文件</div>
    <div class="transferNavRow"><button id="transferParent" class="transferParent">↑ 上一级</button><div class="transferPathBar"><button id="transferPathButton" title="编辑电脑路径"></button></div></div>
    <form id="transferPathForm" hidden><input id="transferPath" aria-label="电脑目录" placeholder="输入电脑目录路径"><button>前往</button></form></div>
    <div class="transferListTools"><button id="transferHidden" class="transferToggle" role="switch"><span>显示隐藏文件</span><span class="switch"></span></button><details id="transferSelectMenu"><summary>选择</summary><div class="transferMenu"><button id="transferAll">全选本页</button><button id="transferClear">清空选择</button></div></details></div>
    <div id="transferRows"></div><p class="hint" id="transferArchiveHint">文件夹将打包为 ZIP</p></div>
    <div id="transferUploadView" hidden><div class="transferLabel">电脑接收目录</div><div class="transferTargetBar"><span id="transferUploadTarget"></span><button id="transferChangeTarget" class="transferText">更改</button></div>
      <div id="transferQueueLabel" class="transferLabel">待上传</div><div id="transferProgress" role="status"></div>
      <div class="transferAdd"><button id="transferFiles">＋ 添加文件</button><button id="transferFolder" class="transferText">选择文件夹</button></div>
    </div><details id="transferOptions"><summary><span>同名处理</span><span id="transferCollisionLabel" class="hint">同名文件：另存 ›</span></summary><label>同名文件 <select id="transferCollision"><option value="rename">另存为新文件</option><option value="skip">跳过</option><option value="replace">覆盖</option></select></label><p id="transferUploadHint" class="hint">文件夹上传保留子目录；选择文件夹取决于手机浏览器支持。</p></details><div id="transferStatus" role="status"></div></div>
  <div class="transferFooter"><div id="transferDownloadFooter"><div class="transferSummary"><span id="transferSelected"></span><button id="transferPeer" class="transferText" hidden>传到电脑</button><button id="transferClearFooter" class="transferText">清空</button></div><p id="transferPeerProgress" class="hint" role="status" hidden></p><button id="transferDownload" class="transferPrimary">下载到手机</button><div class="hint">保存位置由浏览器决定</div></div>
    <div id="transferUploadFooter" hidden><div class="transferSummary"><span id="transferUploadSummary"></span><button id="transferRetry" class="transferText" hidden>重试失败项</button></div><button id="transferStart" class="transferPrimary">上传到电脑</button><button id="transferCancel" hidden>取消上传</button><div class="hint">上传目标独立保存，不随下载目录变化</div></div>
    <div id="transferPickerFooter" hidden><button id="transferUseDirectory" class="transferPrimary">使用此文件夹</button><div class="hint">仅更改电脑接收目录</div></div></div>
  <input id="transferFileInput" type="file" multiple hidden><input id="transferFolderInput" type="file" multiple webkitdirectory hidden><input id="transferResumeInput" type="file" hidden>`;
document.body.append(transferPanel);
function transferStatus(text, error = false) { $('transferStatus').textContent = text; $('transferStatus').className = error ? 'err' : 'hint'; }
function saveTransferDirectories() {
  transferDirectories[transferComputer.id] = { download: transferDirectory?.path || '', upload: transferUploadPath };
  store.set('transfer-directories', JSON.stringify(transferDirectories));
}
function transferCurrentDirectory() { return transferPicker || transferDirectory; }
function transferCount() {
  $('transferSelected').textContent = `已选 ${transferSelection.size} 项`;
  $('transferDownload').disabled = !transferSelection.size || transferDownloadRequest?.selection === transferSelection;
  $('transferClearFooter').hidden = !transferSelection.size;
  renderTransferPeer();
}
function updateTransferActions(directory) {
  const selected = transferSelection.size > 0;
  for (const id of ['transferCopy', 'transferCut', 'transferZip', 'transferExtract']) $(id).disabled = !selected || !!transferFileOperation || !!transferPicker;
  for (const id of ['transferNewFile', 'transferNewFolder']) $(id).disabled = !directory?.path || !!transferFileOperation;
  $('transferPaste').disabled = !directory?.path || !!transferFileOperation || !transferClipboard || transferClipboard.computer !== transferComputer.id;
}
function renderTransferPage() {
  const picking = !!transferPicker, downloading = transferTab === 'download';
  $('transferDownloadTab').setAttribute('aria-selected', String(downloading));
  $('transferUploadTab').setAttribute('aria-selected', String(!downloading));
  $('transferBrowser').hidden = !downloading && !picking;
  $('transferUploadView').hidden = downloading || picking;
  $('transferDownloadFooter').hidden = !downloading;
  $('transferUploadFooter').hidden = downloading || picking;
  $('transferPickerFooter').hidden = !picking;
  $('transferUseDirectory').disabled = !transferPicker?.path;
  $('transferSelectMenu').hidden = picking;
  $('transferArchiveHint').hidden = picking;
  $('transferBrowserLabel').textContent = picking ? '选择电脑接收目录' : '电脑文件';
  $('transferMore').hidden = !downloading && !picking;
  $('transferOptions').hidden = picking;
  $('transferUploadHint').hidden = downloading;
  $('transferUploadTarget').textContent = transferUploadPath || '正在读取目录…';
  const directory = transferCurrentDirectory();
  if (directory) {
    $('transferParent').disabled = directory.atRoots || directory.parent == null && directory.os !== 'win32';
    $('transferPath').value = directory.path || '';
    $('transferPathButton').textContent = directory.atRoots ? '磁盘' : directory.path;
    $('transferPathButton').title = (directory.atRoots ? '磁盘' : directory.path) + '（点击编辑）';
    $('transferRoots').innerHTML = '<option value="" disabled selected>磁盘</option>' + (directory.roots || []).map(root => `<option value="${esc(root)}">${esc(root)}</option>`).join('');
    renderTransferRows();
  }
  transferCount();
  updateTransferActions(directory);
  renderTransferUploads();
}
function renderTransferRows() {
  const directory = transferCurrentDirectory();
  const showHidden = store.get('transfer-show-hidden') === '1';
  $('transferHidden').setAttribute('aria-checked', String(showHidden));
  $('transferHidden').querySelector('.switch').classList.toggle('on', showHidden);
  $('transferRows').innerHTML = (directory?.entries || []).map((entry, index) => {
    if (!showHidden && entry.name.startsWith('.')) return '';
    const selectable = entry.selectable && !transferPicker;
    return `<div class="transferRow">${transferPicker ? '' : `<input type="checkbox" aria-label="选择 ${esc(entry.name)}" data-transfer-check="${index}" ${transferSelection.has(entry.path) ? 'checked' : ''} ${selectable ? '' : 'disabled'}>`}<button data-transfer-open="${index}" ${entry.selectable && (!transferPicker || entry.directory) ? '' : 'disabled'}><span class="transferFileIcon${entry.directory ? ' editorFolder' : ''}" aria-hidden="true">${fileEntryIcon(entry.directory)}</span><span class="transferFileInfo"><span class="transferName${entry.directory ? ' directory' : ''}">${esc(entry.name)}${entry.link ? ' ↗' : ''}</span>${entry.directory ? '' : `<span class="hint">${entry.selectable ? fmtSize(entry.size) : '不可读取'}</span>`}</span>${entry.directory ? '<span class="hint">›</span>' : ''}</button></div>`;
  }).join('') || '<div class="transferEmpty hint">此目录暂无可显示的文件</div>';
}
async function openTransfer(id = currentComputer().id) {
  closeSheet();
  const computer = loadComputers().find(c => c.id === id);
  if (id !== transferComputer?.id) {
    transferRequest++; transferDirectory = null; transferPicker = null; transferSelection = new Map();
    transferUploadPath = transferDirectories[id]?.upload || '';
    if (!transferUploadQueues.has(id)) transferUploadQueues.set(id, restoreTransferUploadQueue(computer));
    transferUploads = transferUploadQueues.get(id);
    $('transferProgress').replaceChildren(...transferUploads.map(item => item.row).filter(Boolean));
  }
  transferComputer = computer;
  if (!history.state?.transfer) {
    ovSaveHistory();
    history.pushState({ ...history.state, transfer: id }, '');
  }
  transferPanel.hidden = false;
  renderTransferPage();
  const peer = currentTransferPeer();
  if (peer && peer.status !== 'done') void runTransferPeer(peer);
  if (!transferDirectory) await transferBrowse(transferDirectories[id]?.download || '');
}
async function transferBrowse(directory, roots = false) {
  const request = ++transferRequest, picking = !!transferPicker;
  transferStatus('正在读取目录…');
  try {
    const response = await api('/api/transfer/list?' + (roots ? 'roots=1' : 'path=' + encodeURIComponent(directory || '')), { computer: transferComputer });
    const data = await response.json();
    if (request !== transferRequest) return;
    if (!response.ok) throw Error(data.error);
    if (picking) transferPicker = data;
    else {
      transferDirectory = data;
      if (!transferUploadPath) transferUploadPath = data.home;
      saveTransferDirectories();
    }
    $('transferPathForm').hidden = true;
    renderTransferPage();
    transferStatus('');
  } catch (error) { if (request === transferRequest) transferStatus(error.message, true); }
}
function transferSwitchTab(tab) {
  if (transferPicker) transferRequest++;
  transferTab = tab; transferPicker = null;
  $('transferPathForm').hidden = true; $('transferMore').open = false; $('transferSelectMenu').open = false;
  transferStatus(''); renderTransferPage();
}
$('transferDownloadTab').onclick = () => transferSwitchTab('download');
$('transferUploadTab').onclick = () => transferSwitchTab('upload');
$('transferClose').onclick = () => {
  if (transferPicker) { transferRequest++; transferPicker = null; renderTransferPage(); transferStatus(''); }
  else history.back();
};
addEventListener('popstate', () => {
  if (history.state?.viewer) return;
  if (history.state?.transfer) return openTransfer(history.state.transfer);
  if (transferPanel.hidden) return;
  transferRequest++; transferPicker = null; transferPanel.hidden = true;
});
$('transferPathButton').onclick = () => { $('transferPathForm').hidden = !$('transferPathForm').hidden; if (!$('transferPathForm').hidden) $('transferPath').focus(); };
$('transferPathForm').onsubmit = e => { e.preventDefault(); transferBrowse($('transferPath').value); };
$('transferHome').onclick = () => { $('transferMore').open = false; transferBrowse(transferCurrentDirectory()?.home || ''); };
$('transferParent').onclick = () => { const directory = transferCurrentDirectory(); return transferBrowse(directory.parent, directory.os === 'win32' && directory.parent == null); };
$('transferRefresh').onclick = () => { $('transferMore').open = false; transferBrowse(transferCurrentDirectory()?.path || '', !!transferCurrentDirectory()?.atRoots); };
$('transferRoots').onchange = e => { $('transferMore').open = false; transferBrowse(e.target.value); };
$('transferChangeTarget').onclick = () => {
  transferPicker = { path: transferUploadPath, entries: [] };
  renderTransferPage(); transferBrowse(transferUploadPath);
};
$('transferUseDirectory').onclick = () => {
  if (!transferPicker?.home) return;
  transferUploadPath = transferPicker.path;
  for (const item of transferUploads) if (item.pending) item.directory = transferUploadPath;
  transferPicker = null;
  saveTransferDirectories(); renderTransferPage(); transferStatus('');
};
$('transferHidden').onclick = () => {
  const show = store.get('transfer-show-hidden') !== '1';
  store.set('transfer-show-hidden', show ? '1' : '0');
  if (!show) for (const [key, entry] of transferSelection) if (entry.name.startsWith('.')) transferSelection.delete(key);
  renderTransferRows(); transferCount();
};
$('transferRows').onchange = e => {
  const entry = transferCurrentDirectory()?.entries[e.target.dataset.transferCheck];
  if (!entry || transferPicker) return;
  transferSelection = new Map(transferSelection);
  if (e.target.checked) transferSelection.set(entry.path, entry); else transferSelection.delete(entry.path);
  transferCount();
  renderTransferPage();
};
$('transferRows').onclick = e => {
  const button = e.target.closest('[data-transfer-open]');
  if (!button) return;
  const entry = transferCurrentDirectory().entries[button.dataset.transferOpen];
  if (entry.directory) transferBrowse(entry.path);
  else button.parentElement.querySelector('input')?.click();
};
$('transferAll').onclick = () => {
  transferSelection = new Map(transferSelection);
  $('transferRows').querySelectorAll('input:not(:disabled)').forEach(box => {
    box.checked = true; const entry = transferDirectory.entries[box.dataset.transferCheck]; transferSelection.set(entry.path, entry);
  });
  $('transferSelectMenu').open = false; renderTransferPage();
};
function clearTransferSelection() { transferSelection = new Map(); renderTransferPage(); $('transferSelectMenu').open = false; }
$('transferClear').onclick = clearTransferSelection;
$('transferClearFooter').onclick = clearTransferSelection;
function transferPeerComputers() {
  return loadComputers().filter(row => !row.hub && row.id && (!row.discovery || new URL(row.discovery).origin === location.origin));
}
function transferPeerRecords() { return JSON.parse(store.get('transfer-peer-records') || '{}'); }
function currentTransferPeer() {
  if (!transferComputer || transferComputer.hub) return;
  const record = transferPeerRecords()[transferComputer.id];
  if (record?.sourceDevice === transferComputer.device) return record;
}
function saveTransferPeer(record) {
  const records = transferPeerRecords();
  records[record.source] = record;
  store.set('transfer-peer-records', JSON.stringify(records));
  if (transferComputer?.id === record.source) renderTransferPeer();
}
function renderTransferPeer() {
  const button = $('transferPeer'), progress = $('transferPeerProgress'), record = currentTransferPeer();
  const computers = transferPeerComputers(), active = record && record.status !== 'done';
  const sourceAvailable = computers.some(row => row.key === transferComputer?.key);
  button.hidden = !sourceAvailable || (active
    ? !computers.some(row => row.id === record.target && row.device === record.targetDevice)
    : !transferSelection.size || computers.length < 2);
  button.disabled = !!(record && transferPeerRuns.has(record.id));
  button.textContent = active ? '继续传输' : '传到电脑';
  progress.hidden = !record;
  if (!record) return;
  const target = computers.find(row => row.id === record.target)?.name || record.target;
  const size = record.total != null ? `${fmtSize(record.offset)} / ${fmtSize(record.total)}` : fmtSize(record.offset);
  const status = record.status === 'done' ? (record.result?.skipped ? '已跳过' : '传输完成')
    : record.error || (record.status === 'running' || button.disabled ? '正在传输' : '等待继续传输');
  progress.textContent = `${target} · ${record.name || record.directory} · ${status} · ${size}`;
  progress.className = record.error ? 'err' : 'hint';
}
async function checkTransferPeerHub(source, target) {
  await Promise.all([[source, target], [target, source]].map(async ([local, remote]) => {
    const response = await api('/api/hub', { computer: local });
    const hub = await response.json();
    if (!response.ok) throw Error(hub.error || '无法读取 Hub 连接');
    if (hub.state === 'managed_elsewhere') throw Error('请通过原 Hub 授权入口连接两台电脑');
    if (hub.state !== 'online' || !hub.control || !hub.devices?.some(row => row.computer_id === remote.id && row.online && row.file_transfer))
      throw Error('两台电脑需要在同一 Hub 在线并允许文件传输');
  }));
}
async function runTransferPeer(record, submit = false) {
  if (transferPeerRuns.has(record.id)) return;
  transferPeerRuns.add(record.id);
  renderTransferPeer();
  try {
    const computers = transferPeerComputers();
    const target = pairedComputerRelay(computers.find(row => row.id === record.target && row.device === record.targetDevice));
    const status = async () => {
      const response = await api('/api/transfer/peer?' + new URLSearchParams({ id: record.id }), { computer: target });
      if (response.status === 404) return null;
      const data = await response.json();
      if (!response.ok) throw Error(data.error || '无法读取传输状态');
      return data;
    };
    let state = record.ticket ? await status() : null;
    if (record.offset > 0 && (!state || state.offset < record.offset)) throw Error('电脑未返回原传输进度');
    if (submit && (!state || state.status === 'paused')) {
      const source = pairedComputerRelay(computers.find(row => row.id === record.source && row.device === record.sourceDevice));
      await checkTransferPeerHub(source, target);
      if (!record.ticket) {
        const response = await post('/api/transfer/peer-source', { target: target.id, paths: record.paths }, { computer: source });
        const data = await response.json();
        if (!response.ok) throw Error(data.error || '无法准备发送文件');
        record.ticket = data.ticket;
        record.name = data.name;
        saveTransferPeer(record);
      }
      const { id, ticket, directory, name, mode } = record;
      const response = await post('/api/transfer/peer', { id, source: source.id, ticket, directory, name, mode }, { computer: target });
      state = await response.json();
      if (!response.ok) throw Error(state.error || '传输未开始');
    }
    while (state) {
      if (state.id !== record.id) throw Error('传输回执与原传输不一致');
      const { status, offset, total, result, error } = state;
      Object.assign(record, { status, offset, total, result, error });
      saveTransferPeer(record);
      if (state.status !== 'running' || transferPanel.hidden || transferComputer?.id !== record.source) break;
      await sleep(1000);
      state = await status();
      if (!state) throw Error('电脑未返回原传输进度');
    }
  } catch (error) {
    record.error = error.message;
    saveTransferPeer(record);
  } finally {
    transferPeerRuns.delete(record.id);
    renderTransferPeer();
  }
}
$('transferPeer').onclick = () => {
  if ($('transferPeer').hidden) return;
  const record = currentTransferPeer();
  if (record && record.status !== 'done') return runTransferPeer(record, true);
  const source = transferComputer, selection = transferSelection;
  const computers = transferPeerComputers().filter(row => row.id !== source.id);
  if (!selection.size || !computers.length) return;
  openSheet('transfer-peer', `<h3>传到电脑</h3><form id="transferPeerForm">
    <p class="hint">${esc(source.name || source.id)} · ${selection.size} 项</p>
    <label class="opt"><span class="lbl">目标电脑</span><select name="target">${transferComputerOptions(computers)}</select></label>
    <button type="button" id="transferPeerDirectory" class="opt">选择目标目录</button>
    <button type="submit" class="opt" disabled>开始传输</button></form>`);
  const form = $('transferPeerForm'), target = form.elements.target, browse = $('transferPeerDirectory');
  const submit = form.querySelector('[type="submit"]');
  let directory = '';
  target.onchange = () => { directory = ''; browse.textContent = '选择目标目录'; submit.disabled = true; };
  browse.onclick = () => {
    const content = [...$('sheet').childNodes];
    return openComputerFiles(target.value, { path: directory, project: { choose(path) {
      if (path) { directory = path; browse.textContent = directory; submit.disabled = false; }
      openSheet('transfer-peer', content);
    } } });
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (!directory || transferComputer !== source || transferSelection !== selection) return;
    const destination = computers.find(row => row.id === target.value);
    const record = { id: crypto.randomUUID(), source: source.id, sourceDevice: source.device,
      target: destination.id, targetDevice: destination.device, paths: [...selection.keys()], directory,
      mode: $('transferCollision').value, offset: 0 };
    saveTransferPeer(record);
    closeSheet();
    return runTransferPeer(record, true);
  };
};
async function downloadComputerFiles(computer, paths) {
  const response = await api('/api/transfer/download', { computer, method: 'POST', body: JSON.stringify({ paths }) });
  const data = await response.json();
  if (!response.ok) throw Error(data.error);
  for (let pending = data.preparing; pending;) {
    await sleep(1000);
    const progress = await api('/api/transfer/download?' + new URLSearchParams({ ticket: data.ticket }), { computer });
    const state = await progress.json();
    if (!progress.ok) throw Error(state.error);
    pending = state.preparing;
  }
  const link = document.createElement('a');
  link.href = computer.hub ? await hubMediaUrl(computer, data.url) : computer.relay + data.url;
  link.download = data.name; link.textContent = '点此下载 ' + data.name;
  document.body.append(link); link.click(); link.remove();
  return link;
}
$('transferDownload').onclick = async () => {
  const computer = transferComputer, selection = transferSelection, paths = [...selection.keys()];
  const request = transferDownloadRequest = { selection };
  transferCount();
  transferStatus('正在准备下载…');
  try {
    const link = await downloadComputerFiles(computer, paths);
    if (transferComputer.id !== computer.id || transferSelection !== selection) return;
    for (const file of paths) selection.delete(file);
    renderTransferPage();
    $('transferStatus').replaceChildren(link);
  } catch (error) { if (transferComputer.id === computer.id && transferSelection === selection) transferStatus(error.message, true); }
  finally {
    if (transferDownloadRequest === request) transferDownloadRequest = null;
    if (transferComputer.id === computer.id) transferCount();
  }
};
function transferUploadCheckpoints() { return JSON.parse(store.get('transfer-upload-checkpoints') || '{}'); }
function restoreTransferUploadQueue(computer) {
  return Object.values(transferUploadCheckpoints()).filter(item => item.computerId === computer.id && item.device === computer.device)
    .map(item => ({ ...item, base: computer.relay, computer, status: '重选原文件后继续', pending: false, failed: false }));
}
function saveTransferUploadCheckpoint(item, offset) {
  const records = transferUploadCheckpoints();
  if (offset === undefined) delete records[item.uploadId];
  else {
    item.committedOffset = offset;
    records[item.uploadId] = { uploadId: item.uploadId, computerId: item.computer.id, device: item.computer.device,
      directory: item.directory, mode: item.mode, name: item.name, fileName: item.file.name, lastModified: item.file.lastModified,
      size: item.file.size, digest: item.digest, committedOffset: offset };
  }
  store.set('transfer-upload-checkpoints', JSON.stringify(records));
}
function chooseTransferResumeFile(item, queue) {
  const input = $('transferResumeInput');
  input.onchange = async () => {
    const [file] = input.files;
    input.value = '';
    if (!file || transferUploads !== queue || !queue.includes(item)) return;
    item.status = '正在核对原文件…';
    renderTransferUploads();
    try {
      if (file.name !== item.fileName || file.size !== item.size || file.lastModified !== item.lastModified
        || await entryBodyDigest('/api/transfer/upload?', file) !== item.digest) throw Error('所选文件与原文件不一致');
      if (!queue.includes(item)) return;
      item.file = file;
      item.failed = true;
      item.status = '待继续上传';
    } catch (error) { item.status = error.message; }
    if (transferUploads === queue) renderTransferUploads();
  };
  input.click();
}
function renderTransferUploads() {
  const queue = transferUploads;
  transferUploading = transferUploadRuns.has(queue);
  for (const item of transferUploads) {
    if (!item.row) {
      item.row = document.createElement('div'); item.row.className = 'transferUploadItem';
      item.row.innerHTML = `<span class="transferFileIcon" aria-hidden="true">${fileEntryIcon(item.kind === 'directory')}</span><span class="transferFileInfo"><span class="transferName">${esc(item.name)}</span><span class="hint transferItemStatus"></span></span>${item.file ? '' : '<button class="transferText" data-transfer-resume>重选原文件</button>'}<button class="transferRemove transferIcon" aria-label="移除 ${esc(item.name)}">×</button>`;
      const resume = item.row.querySelector('[data-transfer-resume]');
      if (resume) resume.onclick = () => chooseTransferResumeFile(item, queue);
      item.row.querySelector('.transferRemove').onclick = () => {
        if (transferUploadRuns.has(queue)) return;
        if (item.uploadId) saveTransferUploadCheckpoint(item);
        item.row.remove(); queue.splice(queue.indexOf(item), 1); renderTransferUploads();
      };
      $('transferProgress').append(item.row);
    }
    const text = `${item.kind === 'directory' ? '目录' : fmtSize(item.file?.size ?? item.size)} · ${item.status}`;
    const label = item.row.querySelector('.transferItemStatus');
    if (label.textContent !== text) label.textContent = text;
    for (const button of item.row.querySelectorAll('button')) button.disabled = transferUploading;
    const resume = item.row.querySelector('[data-transfer-resume]');
    if (resume) resume.hidden = !!item.file;
  }
  const pending = transferUploads.filter(item => item.pending);
  $('transferQueueLabel').textContent = transferUploading ? `上传进度 · ${transferUploads.length} 个文件` : pending.length ? `待上传 · ${pending.length} 个文件` : '待上传';
  $('transferUploadSummary').textContent = transferUploading ? '正在上传到电脑…' : `${pending.length} 个待上传 · ${fmtSize(pending.reduce((size, item) => size + item.file.size, 0))}`;
  $('transferCancel').hidden = !transferUploading;
  $('transferStart').hidden = transferUploading;
  $('transferStart').disabled = !pending.length || !transferUploadPath;
  $('transferRetry').hidden = transferUploading || !transferUploads.some(item => item.failed);
  for (const id of ['transferFiles', 'transferFolder', 'transferCollision', 'transferChangeTarget']) $(id).disabled = transferUploading;
}
async function transferSendFile(item, batch, render) {
  const query = new URLSearchParams({ directory: item.directory, name: item.name, mode: item.mode });
  if (item.kind === 'directory') query.set('kind', item.kind);
  const upload = (query, file, offset = 0) => uploadBinary({ target: item.base, computer: item.computer,
    path: '/api/transfer/upload?' + query, file,
    cancelled: () => batch.cancelled,
    onRequest: request => batch.requests.add(request), onEnd: request => batch.requests.delete(request),
    onProgress: event => {
      item.status = event.lengthComputable && item.file.size ? `上传中 ${Math.round((offset + event.loaded) / item.file.size * 100)}%` : '上传中';
      render();
    },
  });
  if (item.file.size <= 32 * 1024 * 1024) return upload(query, item.file);
  const previous = item.uploadId;
  const uploadId = previous || crypto.randomUUID();
  const response = await api('/api/transfer/upload?uploadId=' + uploadId, { computer: item.computer });
  if (response.status === 404 && !previous) return upload(query, item.file);
  const state = await response.json();
  if (!response.ok || state.resumable !== true) throw Error(state.error || '无法读取续传进度');
  if (state.result) return state.result;
  if (previous && state.offset < (item.committedOffset || 0)) throw Error('电脑端续传记录已失效，请重新选择文件');
  const size = item.file.size, chunk = state.chunkSize;
  let offset = state.offset;
  if (!Number.isSafeInteger(chunk) || chunk <= 0 || chunk > 32 * 1024 * 1024
      || !Number.isSafeInteger(offset) || offset < 0 || offset > size) throw Error('电脑返回的续传进度无效');
  if (!item.digest) item.digest = await entryBodyDigest('/api/transfer/upload?', item.file, () => batch.cancelled);
  item.uploadId = uploadId;
  saveTransferUploadCheckpoint(item, offset);
  query.set('uploadId', uploadId);
  query.set('total', size);
  while (!batch.cancelled) {
    const end = Math.min(size, offset + chunk);
    query.set('offset', offset);
    const result = await upload(query, item.file.slice(offset, end), offset);
    if (result.result) return result.result;
    if (result.offset !== end || end === offset) throw Error('上传进度未确认，请重试读取原传输');
    offset = end;
    saveTransferUploadCheckpoint(item, offset);
  }
  throw Error('已取消上传');
}
async function runTransferUploads(items) {
  const queue = transferUploads;
  if (!items.length || transferUploadRuns.has(queue)) return;
  const batch = { cancelled: false, requests: new Set() };
  transferUploadRuns.set(queue, batch);
  const render = () => { if (transferUploads === queue) renderTransferUploads(); };
  for (const item of items) { if (!item.uploadId) item.mode = $('transferCollision').value; item.pending = false; }
  renderTransferUploads();
  let next = 0;
  const paths = new Map();
  async function upload(item) {
    if (batch.cancelled) { item.status = '已取消'; item.failed = false; return; }
    item.failed = false; item.status = '上传中'; render();
    try {
      const result = await transferSendFile(item, batch, render);
      item.status = result.skipped ? '已跳过' : '已上传';
      if (item.uploadId) saveTransferUploadCheckpoint(item);
      item.row.remove();
      queue.splice(queue.indexOf(item), 1);
    } catch (error) { item.status = error.message; item.failed = !batch.cancelled || !!item.uploadId; }
    render();
  }
  async function worker() {
    while (next < items.length) {
      const item = items[next++];
      const key = item.base + '\n' + item.directory + '\n' + item.name;
      // Preserve selection order for repeated destinations, especially when replacing files.
      const task = (paths.get(key) || Promise.resolve()).then(() => upload(item));
      paths.set(key, task);
      await task;
    }
  }
  try { await Promise.all(Array.from({ length: Math.min(2, items.length) }, () => worker())); }
  finally { transferUploadRuns.delete(queue); render(); }
}
function chooseTransferEntries(entries) {
  if (!entries.length || !transferUploadPath || transferUploading) return;
  for (const entry of entries) transferUploads.push({ ...entry, base: transferComputer.relay, computer: { ...transferComputer }, directory: transferUploadPath, mode: $('transferCollision').value, status: '待上传', pending: true, failed: false });
  renderTransferUploads();
}
async function collectTransferFolder(folder, prefix, entries) {
  let empty = true;
  for await (const entry of folder.values()) {
    empty = false;
    const name = prefix + '/' + entry.name;
    if (entry.kind === 'directory') await collectTransferFolder(entry, name, entries);
    else entries.push({ file: await entry.getFile(), name });
  }
  if (empty) entries.push({ file: new Blob(), name: prefix, kind: 'directory' });
}
$('transferFiles').onclick = () => $('transferFileInput').click();
$('transferFolder').onclick = async () => {
  if (typeof window.showDirectoryPicker !== 'function') {
    transferStatus('此浏览器的目录选择器只提供文件。需要保留空目录时可上传 ZIP。');
    $('transferFolderInput').click();
    return;
  }
  const queue = transferUploads, destination = transferUploadPath;
  try {
    const folder = await window.showDirectoryPicker({ mode: 'read' });
    const entries = [];
    await collectTransferFolder(folder, folder.name, entries);
    if (transferUploads !== queue || transferUploadPath !== destination) return;
    chooseTransferEntries(entries);
  } catch (error) {
    if (error.name !== 'AbortError' && transferUploads === queue) transferStatus(error.message, true);
  }
};
for (const id of ['transferFileInput', 'transferFolderInput']) $(id).onchange = e => {
  chooseTransferEntries(Array.from(e.target.files, file => ({ file, name: file.webkitRelativePath || file.name })));
  e.target.value = '';
};
$('transferStart').onclick = () => runTransferUploads(transferUploads.filter(item => item.pending));
$('transferCancel').onclick = () => {
  const batch = transferUploadRuns.get(transferUploads);
  if (!batch) return;
  batch.cancelled = true;
  for (const xhr of batch.requests) xhr.abort();
};
$('transferRetry').onclick = () => runTransferUploads(transferUploads.filter(item => item.failed));
$('transferCollision').onchange = () => { $('transferCollisionLabel').textContent = '同名文件：' + ({ rename: '另存', skip: '跳过', replace: '覆盖' })[$('transferCollision').value] + ' ›'; };

async function transferFileAction(action, extra = {}) {
  if (transferFileOperation) return;
  const directory = transferCurrentDirectory();
  const source = new SourceRef(transferComputer, 'computer-file', { root: directory.path });
  const link = source.link();
  if (!link) return transferStatus('未连接，文件操作未发送', true);
  const message = { t: 'computerFileAction', requestId: crypto.randomUUID(), action,
    paths: [...transferSelection.keys()], collision: $('transferCollision').value, ...extra, directory: source.root };
  const operation = transferFileOperation = { source, message, request: transferRequest };
  $('transferMore').open = false; renderTransferPage(); transferStatus('正在处理文件…');
  sendDesktopOperation(message, source.computerId, link.socket, { device: source.deviceId, resultType: 'computerFileDone', complete(result) {
    if (transferFileOperation !== operation) return;
    transferFileOperation = null;
    if (action === 'move' && result.ok && transferClipboard?.computer === source.computerId) {
      const moved = new Set(result.results.filter(row => row.ok && !row.skipped).map(row => row.source));
      transferClipboard.paths = transferClipboard.paths.filter(file => !moved.has(file));
      if (!transferClipboard.paths.length) transferClipboard = null;
    }
    const current = transferCurrentDirectory();
    if (transferComputer.id !== source.computerId || transferRequest !== operation.request || current !== directory) {
      updateTransferActions(current);
      return;
    }
    const errors = result.ok ? result.results.filter(row => !row.ok).map(row => row.error) : [result.error];
    if (['copy', 'move', 'zip', 'extract'].includes(action))
      for (const file of message.paths) transferSelection.delete(file);
    renderTransferPage();
    const refresh = transferBrowse(directory.path, !!directory.atRoots);
    const request = transferRequest;
    refresh.then(() => {
      if (transferRequest === request) transferStatus(errors.length ? errors.join('；') : '文件操作已完成', !!errors.length);
    });
  } });
}
for (const [id, action] of [['transferNewFile', 'create-file'], ['transferNewFolder', 'create-folder']]) $(id).onclick = () => {
  const name = window.prompt(action === 'create-file' ? '新建文件名称' : '新建文件夹名称');
  if (name) transferFileAction(action, { name });
};
for (const [id, action] of [['transferCopy', 'copy'], ['transferCut', 'move']]) $(id).onclick = () => {
  transferClipboard = { computer: transferComputer.id, action, paths: [...transferSelection.keys()] };
  $('transferMore').open = false; renderTransferPage(); transferStatus(`已${action === 'copy' ? '复制' : '剪切'} ${transferClipboard.paths.length} 项，选择目标文件夹后粘贴`);
};
$('transferPaste').onclick = () => transferFileAction(transferClipboard.action, { paths: transferClipboard.paths.slice() });
$('transferZip').onclick = () => {
  const name = window.prompt('ZIP 文件名称', (transferSelection.size === 1 ? [...transferSelection.values()][0].name : '压缩文件') + '.zip');
  if (name) transferFileAction('zip', { name: /\.zip$/i.test(name) ? name : name + '.zip' });
};
$('transferExtract').onclick = () => transferFileAction('extract');
