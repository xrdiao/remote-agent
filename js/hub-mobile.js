/* Hub management credentials belong to this phone entry, independently of computer pairing. */
function loadMobileHub() {
  try {
    const value = JSON.parse(store.get('mobile-hub') || 'null');
    return value?.url && /^[A-Za-z0-9_-]{32}$/.test(value.id) ? value : null;
  } catch { return null; }
}
let mobileHub = loadMobileHub(), mobileHubStatus = null, mobileHubError = '', mobileHubRead = null, mobileHubAt = 0;
let mobileHubRows = [];
let mobileHubRevision = 0, mobileHubTrailing = null;
function mobileHubRefreshDue() {
  const live = mobileHubSocket?.readyState === 1 && mobileHubStatus && !mobileHubError;
  return Date.now() - mobileHubAt >= (live ? 30000 : 8000);
}
let mobileHubSocket = null, mobileHubSocketRetry = null, mobileHubSocketEpoch = 0;
let mobileHubEvents = [], mobileHubEventCursor = 0, mobileHubEventEpoch = null;
const mobileHubMetadata = new Map();

function defaultMobileHubLabel() {
  const ua = navigator.userAgent || '';
  const platform = navigator.userAgentData?.platform || navigator.platform || '';
  const os = /iPad|iPhone|iPod/i.test(ua) || platform === 'iPhone' || platform === 'iPad'
    || platform === 'MacIntel' && navigator.maxTouchPoints > 1 ? 'iOS'
    : /Android/i.test(ua) || /Android/i.test(platform) ? 'Android'
    : /Win/i.test(platform) || /Windows/i.test(ua) ? 'Windows'
    : /Mac/i.test(platform) || /Mac OS/i.test(ua) ? 'macOS'
    : /Linux/i.test(platform) || /Linux/i.test(ua) ? 'Linux' : '设备';
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /SamsungBrowser\//.test(ua) ? 'Samsung Internet'
    : /Firefox\//.test(ua) ? 'Firefox'
    : /CriOS\//.test(ua) ? 'Chrome'
    : /FxiOS\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) && !/Chromium\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) && !/Chrome\//.test(ua) ? 'Safari'
    : 'Browser';
  return (browser + ' · ' + os).slice(0, 80);
}
function mobileHubUrl(value) {
  const url = new URL(value.trim());
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw Error('请输入 Hub 的 HTTPS 根地址');
  return url.origin;
}
function parseMobileHubAuthorization(hash) {
  const params = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  if (!params.has('hub-authorize')) return null;
  try {
    const url = mobileHubUrl(params.get('hub-authorize'));
    const kind = params.get('kind') || 'owner';
    if (!['owner','node','agent'].includes(kind)) return null;
    return {url,kind};
  } catch { return null; }
}
function mergeHubComputers(direct, viaHub) {
  const ids = new Set(direct.map(row => row.id).filter(Boolean));
  return [...direct, ...viaHub.filter(row => {
    if (!/^[a-f0-9]{16}$/.test(row.id) || ids.has(row.id)) return false;
    ids.add(row.id);
    return true;
  })];
}
// Do not sign or queue control frames for read-only Hub nodes.
const hubDisplayCommands = new Set(['ping', 'latency', 'visible', 'operationLookup', 'windows',
  'connAgents', 'compatibility', 'projectWindows', 'sessionActions']);
function hubDisplayAllowed(computer, message) {
  return !computer?.hubReadOnly || hubDisplayCommands.has(message?.t);
}
function hubComputerPath(computer, path) { return '/c/' + computer.id + path; }
function updateHubComputerRecord(computer, update) {
  const next = { ...mobileHubMetadata.get(computer.id), ...update };
  mobileHubMetadata.set(computer.id, next);
  mobileHubRows = mobileHubRows.map(row => row.id === computer.id ? { ...row, ...next } : row);
}
function hubGraphSnapshot() {
  if (!mobileHub || !mobileHubStatus) return null;
  return {
    id: mobileHub.url, name: mobileHubStatus.name || 'RD Hub', url: mobileHub.url,
    mailbox: mobileHubStatus.agent_graph,
    computers: mobileHubStatus.devices.map(row => ({ id: row.computer_id, name: row.alias || row.name, online: row.online, inbound: row.inbound, effective_access: row.effective_access })),
  };
}
async function mobileHubProof(hub, scope, body) {
  const ts = Date.now(), nonce = authB64(crypto.getRandomValues(new Uint8Array(16)));
  const input = JSON.stringify(['ra-hub-admin-v1', hub.url, location.origin, hub.id, scope, ts, nonce, body ?? null]);
  return authB64(new TextEncoder().encode(JSON.stringify({ ts, nonce, body, signature: await signEntry(input) })));
}
async function mobileHubHeaders(hub, scope, digest) {
  const proof = await mobileHubProof(hub, scope, digest);
  return { 'x-ra-hub-proof': proof, ...(hub.id && { authorization: 'Bearer ' + hub.id }) };
}
async function mobileHubRequest(hub, action, data) {
  const path = '/api/hub-window/' + action, method = data === undefined ? 'GET' : 'POST';
  const body = data === undefined ? undefined : JSON.stringify(data);
  const headers = await mobileHubHeaders(hub, method + ' ' + path, body === undefined ? undefined : await entryBodyDigest(path, body));
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(hub.url + path, { method, body, headers,
    signal: AbortSignal.timeout(8000), cache: 'no-store', credentials: 'omit', redirect: 'error' });
  let result;
  try { result = await response.json(); }
  catch { throw Object.assign(Error('Hub 返回非 JSON 响应'), { httpStatus: response.status }); }
  if (!response.ok) throw Object.assign(Error(result.error || 'Hub 请求失败'), { httpStatus: response.status });
  return result;
}
async function authorizeMobileHub(address, entryLabel = '', onPending = () => {}, signal) {
  const url = mobileHubUrl(address);
  const nonce = authB64(crypto.getRandomValues(new Uint8Array(16)));
  const response = await fetch(url + '/api/hub-window/identity?nonce=' + nonce,
    { cache: 'no-store', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw Error('无法读取 Hub 身份');
  const { issuer, hub_key, proof } = await response.json();
  const text = new TextEncoder();
  if (issuer !== url || !/^[A-Za-z0-9_-]{59}$/.test(hub_key)
      || !/^[A-Za-z0-9_-]{86}$/.test(proof)) throw Error('Hub 身份响应无效');
  if (mobileHub?.url === url && mobileHub.hubKey && mobileHub.hubKey !== hub_key)
    throw Error('Hub 身份已变更，请核对服务器身份后重新配对');
  let key;
  try { key = await crypto.subtle.importKey('spki', b64u(hub_key), 'Ed25519', false, ['verify']); }
  catch (error) {
    if (error.name === 'NotSupportedError') throw Error('当前浏览器不支持验证 Hub 的 Ed25519 签名，请升级浏览器或系统 WebView');
    throw error;
  }
  if (!await crypto.subtle.verify('Ed25519', key, b64u(proof),
    text.encode(JSON.stringify([3, 'admin_identity', nonce, { issuer, hub_key }])))) throw Error('Hub 身份签名无效');
  const applicant = { url, id: '' };
  const public_key = (await entryKey()).publicKey;
  const code_verifier = authB64(crypto.getRandomValues(new Uint8Array(32)));
  const code_challenge = authB64(new Uint8Array(await crypto.subtle.digest('SHA-256', text.encode(code_verifier))));
  const intent = { public_key, code_challenge, label: (entryLabel.trim() || defaultMobileHubLabel()).slice(0,80) };
  const deadline = Date.now() + 600000;
  let result, authorization = await mobileHubRequest(applicant, 'authorize', intent);
  while (authorization.state === 'pending' && Date.now() < deadline) {
    signal?.throwIfAborted();
    onPending(authorization.id);
    await new Promise(resolve => setTimeout(resolve,1500));
    signal?.throwIfAborted();
    authorization = await mobileHubRequest(applicant,'authorize',{...intent,request_id:authorization.id});
  }
  signal?.throwIfAborted();
  if (authorization.state !== 'approved') throw Error('Hub 授权未获批准或已过期');
  if (authorization.device) result = { admin_id: authorization.device };
  else result = await mobileHubRequest(applicant,'enrollment-token',{ public_key, code_challenge,
    request_id:authorization.id, code:authorization.code, code_verifier });
  signal?.throwIfAborted();
  if (!/^[A-Za-z0-9_-]{32}$/.test(result.admin_id)) throw Error('Hub 配对回执无效');
  stopMobileHubEvents();
  mobileHubEvents = []; mobileHubEventCursor = 0; mobileHubEventEpoch = null;
  for (const row of mobileHubRows) dropComputerSocket(row.key);
  mobileHubRows = [];
  mobileHubMetadata.clear();
  mobileHubRead = mobileHubTrailing = mobileHubStatus = null;
  mobileHub = { url, id: result.admin_id, hubKey: hub_key };
  store.set('mobile-hub', JSON.stringify(mobileHub));
  return refreshMobileHub(true);
}
function projectMobileHub(hub, result) {
  if (!result || !Array.isArray(result.devices)) throw Error('Hub 目录响应无效');
  const qualified = result.devices.filter(row => /^[a-f0-9]{16}$/.test(row.computer_id)
    && (row.pwa === 'enabled' || row.pwa === 'unavailable' && mobileHubRows.some(computer => computer.id === row.computer_id)));
  const old = mobileHubRows;
  mobileHubRows = qualified.map(row => ({
    ...mobileHubMetadata.get(row.computer_id), id: row.computer_id, name: row.alias || row.name || row.computer_id,
    key: 'hub:' + hub.id + ':' + row.computer_id, token: hub.id, hub, hubOnline: row.online && row.pwa === 'enabled' && row.effective_access !== 'none' && row.inbound !== 'off',
    hubReadOnly: row.inbound === 'read' || row.effective_access === 'read',
    relay: hub.url + '/c/' + row.computer_id,
  }));
  for (const row of old) if (!mobileHubRows.some(next => next.key === row.key && next.hubOnline && next.hubReadOnly === row.hubReadOnly)) dropComputerSocket(row.key);
}

function applyMobileHubSnapshot(hub, result) {
  if (mobileHub !== hub || !result || !Array.isArray(result.devices)) return;
  projectMobileHub(hub, result);
  mobileHubStatus = result;
  mobileHubRevision++;
  mobileHubAt = Date.now();
  const visible = new Set(result.devices.filter(row => row.inbound !== 'off' && row.effective_access !== 'none').map(row => row.computer_id));
  mobileHubEvents = mobileHubEvents.filter(event => visible.has(event.computer_id));
  mobileHubError = '';
  window.dispatchEvent(new CustomEvent('ra-hub-update', { detail: { status: result, events: mobileHubEvents } }));
}
function stopMobileHubEvents() {
  mobileHubSocketEpoch++;
  clearTimeout(mobileHubSocketRetry);
  mobileHubSocketRetry = null;
  const socket = mobileHubSocket;
  mobileHubSocket = null;
  socket?.close();
}
function connectMobileHubEvents() {
  const hub = mobileHub;
  if (!hub || mobileHubSocket && mobileHubSocket.readyState < 2) return;
  clearTimeout(mobileHubSocketRetry);
  const epoch = ++mobileHubSocketEpoch;
  let socket;
  try { socket = new WebSocket(hub.url.replace(/^https:/, 'wss:') + '/api/hub-window/events'); }
  catch { mobileHubSocketRetry = setTimeout(connectMobileHubEvents, 3000); return; }
  mobileHubSocket = socket;
  socket.onopen = async () => {
    try {
      const cursor = mobileHubEventCursor, eventEpoch = mobileHubEventEpoch;
      const scope = 'WS /api/hub-window/events\n' + JSON.stringify([cursor, eventEpoch]);
      const proof = await mobileHubProof(hub, scope);
      if (mobileHub !== hub || epoch !== mobileHubSocketEpoch || socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ type: 'auth', token: hub.id, proof, cursor, epoch: eventEpoch }));
    } catch (error) {
      if (mobileHub === hub && epoch === mobileHubSocketEpoch) mobileHubError = error.message;
      socket.close();
    }
  };
  socket.onmessage = message => {
    if (mobileHub !== hub || epoch !== mobileHubSocketEpoch) return;
    let value;
    try { value = JSON.parse(message.data); } catch { return; }
    if (value.type === 'snapshot') {
      if (typeof value.epoch === 'string' && Number.isSafeInteger(value.cursor)) {
        if (value.reset || mobileHubEventEpoch !== value.epoch) {
          mobileHubEvents = [];
          mobileHubEventCursor = 0;
        }
        mobileHubEventEpoch = value.epoch;
        for (const event of value.events || []) {
          if (Number.isSafeInteger(event.event_seq) && event.event_seq > mobileHubEventCursor)
            mobileHubEvents.push(event);
        }
        mobileHubEventCursor = Math.max(mobileHubEventCursor, value.cursor);
        mobileHubEvents = mobileHubEvents.slice(-80);
      }
      applyMobileHubSnapshot(hub, value.status);
    }
    else if (value.type === 'event' && value.epoch === mobileHubEventEpoch && value.event &&
        Number.isSafeInteger(value.event.event_seq) && value.event.event_seq > mobileHubEventCursor) {
      mobileHubEventCursor = value.event.event_seq;
      mobileHubEvents.push(value.event);
      if (mobileHubEvents.length > 80) mobileHubEvents.splice(0, mobileHubEvents.length - 80);
      window.dispatchEvent(new CustomEvent('ra-hub-update', { detail: { status: mobileHubStatus, event: value.event, events: mobileHubEvents } }));
    }
  };
  socket.onclose = event => {
    if (mobileHubSocket === socket) mobileHubSocket = null;
    if (mobileHub !== hub || epoch !== mobileHubSocketEpoch) return;
    if ([4401, 4403].includes(event.code)) {
      mobileHubRevision++;
      mobileHubError = '机主授权已失效，请重新配对';
      for (const row of mobileHubRows) dropComputerSocket(row.key);
      mobileHubRows = [];
      mobileHubStatus = null;
      mobileHubEvents = []; mobileHubEventCursor = 0; mobileHubEventEpoch = null;
      window.dispatchEvent(new CustomEvent('ra-hub-update', { detail: { status: null, events: [] } }));
      return;
    }
    mobileHubSocketRetry = setTimeout(connectMobileHubEvents, 2500);
  };
  socket.onerror = () => {};
}
async function refreshMobileHub(force = false) {
  const hub = mobileHub;
  if (!hub) return null;
  if (mobileHubRead) {
    if (!force) return mobileHubRead;
    // Mutations may land during a read. Share one follow-up for this burst.
    if (!mobileHubTrailing) {
      const next = mobileHubRead.catch(() => {}).then(() => {
        if (mobileHub !== hub || mobileHubTrailing !== next) return null;
        mobileHubTrailing = null;
        return refreshMobileHub(true);
      });
      mobileHubTrailing = next;
    }
    return mobileHubTrailing;
  }
  if (!force && !mobileHubRefreshDue()) return mobileHubStatus;
  const revision = mobileHubRevision;
  const job = mobileHubRequest(hub, 'status').then(result => {
    if (mobileHub !== hub) return null;
    // A socket snapshot or revocation supersedes an earlier HTTP request.
    if (revision !== mobileHubRevision) return mobileHubStatus;
    applyMobileHubSnapshot(hub, result);
    connectMobileHubEvents();
    return result;
  }).catch(error => {
    if (mobileHub === hub && revision !== mobileHubRevision && ![401,403].includes(error.httpStatus))
      return mobileHubStatus;
    if (mobileHub === hub) {
      mobileHubError = error.message;
      if ([401, 403].includes(error.httpStatus)) {
        stopMobileHubEvents();
        for (const row of mobileHubRows) dropComputerSocket(row.key);
        mobileHubRows = mobileHubRows.map(row => ({ ...row, hubOnline: false }));
        mobileHubStatus = null;
        mobileHubEvents = []; mobileHubEventCursor = 0; mobileHubEventEpoch = null;
        window.dispatchEvent(new CustomEvent('ra-hub-update', { detail: { status: null, events: [] } }));
      }
    }
    throw error;
  }).finally(() => {
    if (mobileHubRead === job) { mobileHubRead = null; mobileHubAt = Date.now(); }
  });
  mobileHubRead = job;
  return job;
}
async function disconnectMobileHub() {
  const hub = mobileHub;
  if (!hub) return;
  const selected = currentComputer()?.hub;
  let disconnectError;
  try { await mobileHubRequest(hub, 'disconnect', {}); }
  catch (error) { if (![401, 403].includes(error.httpStatus)) disconnectError = error; }
  stopMobileHubEvents();
  for (const row of mobileHubRows) dropComputerSocket(row.key);
  mobileHub = mobileHubStatus = mobileHubRead = mobileHubTrailing = null;
  mobileHubRows = [];
  mobileHubMetadata.clear();
  mobileHubError = '';
  mobileHubEvents = []; mobileHubEventCursor = 0; mobileHubEventEpoch = null;
  store.set('mobile-hub', null);
  if (selected) {
    saveComputers(loadDirectComputers(), loadDirectComputers()[0]?.key || '');
    boot();
  } else ovPoll();
  if (disconnectError) throw disconnectError;
}
async function hubMediaUrl(computer, path) {
  const result = await mobileHubRequest(computer.hub, 'media', { computer_id: computer.id, path });
  if (!/^\/c\/[a-f0-9]{16}\/api\/hub-media\/[A-Za-z0-9_-]{32}$/.test(result.url)) throw Error('Hub 媒体回执无效');
  return computer.hub.url + result.url;
}
