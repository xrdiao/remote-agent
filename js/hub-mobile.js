/* Hub management credentials belong to this phone entry, independently of computer pairing. */
function loadMobileHub() {
  try {
    const value = JSON.parse(store.get('mobile-hub') || 'null');
    return value?.url && /^[A-Za-z0-9_-]{32}$/.test(value.id) ? value : null;
  } catch { return null; }
}
let mobileHub = loadMobileHub(), mobileHubStatus = null, mobileHubError = '', mobileHubRead = null, mobileHubAt = 0;
let mobileHubRows = [];
const mobileHubMetadata = new Map();

function mobileHubUrl(value) {
  const url = new URL(value.trim());
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw Error('请输入 Hub 的 HTTPS 根地址');
  return url.origin;
}
function mergeHubComputers(direct, viaHub) {
  const ids = new Set(direct.map(row => row.id).filter(Boolean));
  return [...direct, ...viaHub.filter(row => {
    if (!/^[a-f0-9]{16}$/.test(row.id) || ids.has(row.id)) return false;
    ids.add(row.id);
    return true;
  })];
}
function hubComputerPath(computer, path) { return '/c/' + computer.id + path; }
function updateHubComputerRecord(computer, update) {
  const next = { ...mobileHubMetadata.get(computer.id), ...update };
  mobileHubMetadata.set(computer.id, next);
  mobileHubRows = mobileHubRows.map(row => row.id === computer.id ? { ...row, ...next } : row);
}
function hubGraphSnapshot() {
  if (!mobileHub || !mobileHubStatus || mobileHubError) return null;
  return {
    id: mobileHub.url, name: mobileHubStatus.name || 'RA Hub', url: mobileHub.url,
    computers: mobileHubStatus.devices.filter(row => row.online).map(row => ({ id: row.computer_id, name: row.name })),
    peerGrants: mobileHubStatus.peer_grants || [],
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
  const path = '/api/hub-admin/' + action, method = data === undefined ? 'GET' : 'POST';
  const body = data === undefined ? undefined : JSON.stringify(data);
  const headers = await mobileHubHeaders(hub, method + ' ' + path, body === undefined ? undefined : await entryBodyDigest(path, body));
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(hub.url + path, { method, body, headers,
    signal: AbortSignal.timeout(8000), cache: 'no-store', credentials: 'omit', redirect: 'error' });
  const result = await response.json();
  if (!response.ok) throw Object.assign(Error(result.error || 'Hub 请求失败'), { httpStatus: response.status });
  return result;
}
async function pairMobileHub(address, code) {
  const url = mobileHubUrl(address);
  const pin = /^([a-f0-9]{64})\.[A-Za-z0-9_-]{32}$/.exec(code.trim())?.[1];
  if (!pin) throw Error('请输入有效的 Hub 机主配对码');
  const nonce = authB64(crypto.getRandomValues(new Uint8Array(16)));
  const response = await fetch(url + '/api/hub-admin/identity?nonce=' + nonce,
    { cache: 'no-store', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw Error('无法读取 Hub 身份');
  const { issuer, hub_key, proof } = await response.json();
  const text = new TextEncoder();
  if (issuer !== url || !/^[A-Za-z0-9_-]{59}$/.test(hub_key)
      || !/^[A-Za-z0-9_-]{86}$/.test(proof)) throw Error('Hub 身份响应无效');
  const fingerprint = await crypto.subtle.digest('SHA-256', text.encode(hub_key));
  if (Array.from(new Uint8Array(fingerprint), byte => byte.toString(16).padStart(2, '0')).join('') !== pin)
    throw Error('Hub 身份与机主配对码不符');
  let key;
  try { key = await crypto.subtle.importKey('spki', b64u(hub_key), 'Ed25519', false, ['verify']); }
  catch (error) {
    if (error.name === 'NotSupportedError') throw Error('当前浏览器不支持验证 Hub 的 Ed25519 签名，请升级浏览器或系统 WebView');
    throw error;
  }
  if (!await crypto.subtle.verify('Ed25519', key, b64u(proof),
    text.encode(JSON.stringify([2, 'admin_identity', nonce, { issuer, hub_key }])))) throw Error('Hub 身份签名无效');
  const result = await mobileHubRequest({ url, id: '' }, 'pair', {
    code: code.trim(), public_key: (await entryKey()).publicKey, label: 'RA 手机管理入口',
  });
  if (!/^[A-Za-z0-9_-]{32}$/.test(result.admin_id)) throw Error('Hub 配对回执无效');
  mobileHub = { url, id: result.admin_id };
  store.set('mobile-hub', JSON.stringify(mobileHub));
  return refreshMobileHub(true);
}
function projectMobileHub(hub, result) {
  if (!result || !Array.isArray(result.devices)) throw Error('Hub 目录响应无效');
  const qualified = result.devices.filter(row => /^[a-f0-9]{16}$/.test(row.computer_id)
    && (row.pwa === 'enabled' || row.pwa === 'unavailable' && mobileHubRows.some(computer => computer.id === row.computer_id)));
  const old = mobileHubRows;
  mobileHubRows = qualified.map(row => ({
    ...mobileHubMetadata.get(row.computer_id), id: row.computer_id, name: row.name,
    key: 'hub:' + hub.id + ':' + row.computer_id, token: hub.id, hub, hubOnline: row.online && row.pwa === 'enabled',
    relay: hub.url + '/c/' + row.computer_id,
  }));
  for (const row of old) if (!mobileHubRows.some(next => next.key === row.key && next.hubOnline)) dropComputerSocket(row.key);
}
async function refreshMobileHub(force = false) {
  const hub = mobileHub;
  if (!hub) return null;
  if (mobileHubRead) return force ? mobileHubRead.catch(() => {}).then(() => refreshMobileHub(true)) : mobileHubRead;
  if (!force && Date.now() - mobileHubAt < 8000) return mobileHubStatus;
  const job = mobileHubRequest(hub, 'status').then(result => {
    if (mobileHub !== hub) return null;
    projectMobileHub(hub, result);
    mobileHubStatus = result;
    mobileHubError = '';
    return result;
  }).catch(error => {
    if (mobileHub === hub) {
      mobileHubError = error.message;
      for (const row of mobileHubRows) if (row.hubOnline) dropComputerSocket(row.key);
      mobileHubRows = mobileHubRows.map(row => ({ ...row, hubOnline: false }));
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
  try { await mobileHubRequest(hub, 'disconnect', {}); }
  catch (error) { if (error.httpStatus !== 401) throw error; }
  for (const row of mobileHubRows) dropComputerSocket(row.key);
  mobileHub = mobileHubStatus = mobileHubRead = null;
  mobileHubRows = [];
  mobileHubMetadata.clear();
  mobileHubError = '';
  store.set('mobile-hub', null);
  if (selected) {
    saveComputers(loadDirectComputers(), loadDirectComputers()[0]?.key || '');
    boot();
  } else ovPoll();
}
async function hubMediaUrl(computer, path) {
  const result = await mobileHubRequest(computer.hub, 'media', { computer_id: computer.id, path });
  if (!/^\/c\/[a-f0-9]{16}\/api\/hub-media\/[A-Za-z0-9_-]{32}$/.test(result.url)) throw Error('Hub 媒体回执无效');
  return computer.hub.url + result.url;
}
