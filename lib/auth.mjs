import { spawnSync } from 'node:child_process';
// Device pairing, device tokens and optional TOTP (authenticator app); shared by the relay and the CLI scripts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { removeDeviceUploads } from './uploads.mjs';
import { pathKey } from './platform.mjs';

export const DATA_DIR = path.join(os.homedir(), '.agent-remote');
const PAIR_TTL = 3 * 60 * 1000;

const file = name => path.join(DATA_DIR, name);
const readJson = (name, fallback) => {
  try { return JSON.parse(fs.readFileSync(file(name), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
};
const writeJson = (name, value) => {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file(name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
};
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const sameHash = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/* ---------- url.json encryption ---------- */

// A random key rather than a password: the public url.json then gives nothing to brute-force offline.
export function urlKey() {
  try {
    const k = Buffer.from(fs.readFileSync(file('url-key'), 'utf8').trim(), 'base64url');
    if (k.length === 32) return k;
    throw new Error('电脑身份密钥无效，请检查 url-key 文件');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const k = crypto.randomBytes(32);
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file('url-key'), k.toString('base64url'), { mode: 0o600 });
  return k;
}

export function computerId() {
  return crypto.createHash('sha256').update(urlKey()).digest().subarray(0, 8).toString('hex');
}

export function computerName() {
  return os.hostname().replace(/\.local$/, '').slice(0, 40) || '电脑';
}

export function encryptUrl(url) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', urlKey(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify({ url }), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { v: 2, iv: iv.toString('base64'), data: data.toString('base64'), updated: new Date().toISOString() };
}

export function opensEntry(entry) {
  try {
    const iv = Buffer.from(entry.iv, 'base64');
    const raw = Buffer.from(entry.data, 'base64');
    if (raw.length < 17) return false;
    const decipher = crypto.createDecipheriv('aes-256-gcm', urlKey(), iv);
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    decipher.update(raw.subarray(0, raw.length - 16));
    decipher.final();
    return true;
  } catch { return false; }
}

// One public url.json holds every computer. Each entry is encrypted with that computer's own key.
export function publishRecord(url) {
  const slot = encryptUrl(url);
  const pairing = readJson('pairing.json', null);
  return { id: computerId(), name: computerName(), iv: slot.iv, data: slot.data, updated: slot.updated,
    ...(pairing?.expires > Date.now() ? { pairing: pairing.bootstrap } : {}) };
}

/* ---------- pairing ---------- */

// The link carries the url key and an expiring request code in the #fragment, which browsers never send to any server.
export function createPairing(appBase, { headless = false, once = false } = {}) {
  return withStateWrite(() => newPairing(appBase, { headless, once }));
}

function newPairing(appBase, { headless, once }) {
  const existing = readJson('pairing.json', null);
  const replacing = Boolean(existing && existing.expires > Date.now());
  const code = crypto.randomBytes(16).toString('base64url');
  const approval = crypto.randomBytes(32).toString('base64url');
  const expires = Date.now() + PAIR_TTL;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update(code).digest(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify({ key: urlKey().toString('base64url'), id: computerId() })), cipher.final(), cipher.getAuthTag()]);
  const link = `${appBase}#pair=${urlKey().toString('base64url')}.${code}`, pairingCode = `${computerId()}.${code}`;
  writeStateJson('pairing.json', { hash: sha256(code), approvalHash: sha256(approval), expires, link, pairingCode,
    ...(headless && { headless }), ...(once && { once }),
    groupId: crypto.randomBytes(8).toString('hex'), groupNumber: 1, groupName: '设备 1',
    bootstrap: { iv: iv.toString('base64'), data: data.toString('base64'), expires } });
  return { link, pairingCode, approval, expires, minutes: PAIR_TTL / 60000, replacing };
}

export function consumePairing(approval) {
  return withStateWrite(() => {
    const p = readJson('pairing.json', null);
    if (!p || !approval || !sameHash(p.approvalHash, sha256(approval))) return false;
    fs.rmSync(file('pairing.json'), { force: true });
    return true;
  });
}

export function pairingSession(code, approval = false) {
  const p = readJson('pairing.json', null);
  const hash = approval ? p?.approvalHash : p?.hash;
  return p?.expires > Date.now() && hash && typeof code === 'string' && sameHash(hash, sha256(code))
    ? { id: p.hash, expires: p.expires, groupId: p.groupId, groupName: p.groupName,
      ...(p.headless && { headless: true }), ...(p.once && { once: true }) } : null;
}
export function pairingDetails(approval, nextDevice = false) {
  const read = () => {
    const p = readJson('pairing.json', null);
    if (!p || typeof approval !== 'string' || p.expires <= Date.now() || !sameHash(p.approvalHash, sha256(approval)))
      throw new Error('电脑授权窗口已失效，请重新运行 npm run pair');
    if (nextDevice) {
      p.groupId = crypto.randomBytes(8).toString('hex');
      p.groupName = '设备 ' + ++p.groupNumber;
      writeStateJson('pairing.json', p);
    }
    const { link, pairingCode, expires, groupName } = p;
    return { link, pairingCode, expires, groupName };
  };
  return nextDevice ? withStateWrite(read) : read();
}
export function pairingSessionActive(id) {
  const p = readJson('pairing.json', null);
  return p?.hash === id && p.expires > Date.now();
}

/* ---------- devices ---------- */

// Legacy bearer-only records are no longer authorized. Re-pairing registers an entry key.
const readDeviceRecords = () => readJson('devices.json', []).filter(d => d.publicKey);
export const listDevices = () => readDeviceRecords().filter(d => !d.keyImport);
const saveDevices = list => {
  const now = Date.now();
  writeStateJson('devices.json', list.filter(d => !d.keyImport || d.keyImport.expires > now));
};

// Group presentation only: credentials and revocation remain per entry.
export function deviceGrouping(list = listDevices()) {
  const parents = list.map((_, i) => i), identities = new Map();
  const root = i => parents[i] === i ? i : (parents[i] = root(parents[i]));
  for (const [i, d] of list.entries()) {
    const keys = ['group:' + (d.groupId || d.id)];
    if (d.apns?.url && d.apns.pushId && d.apns.secret) keys.push('apns:' + sha256(JSON.stringify([d.apns.url, d.apns.pushId, d.apns.secret])));
    if (d.push?.endpoint && d.push.keys?.p256dh && d.push.keys.auth) keys.push('push:' + sha256(JSON.stringify([d.push.endpoint, d.push.keys.p256dh, d.push.keys.auth])));
    for (const key of keys) {
      if (identities.has(key)) {
        const a = root(i), b = root(identities.get(key));
        parents[Math.max(a, b)] = Math.min(a, b);
      } else identities.set(key, i);
    }
  }
  return new Map(list.map((d, i) => {
    const owner = list[root(i)];
    return [d.id, { groupId: owner.groupId || owner.id, groupName: owner.groupName || owner.name }];
  }));
}

function newDevice(name, group) {
  const publicKey = entryPublicKey(group.publicKey);
  const token = crypto.randomBytes(32).toString('base64url');
  const device = {
    id: crypto.randomBytes(4).toString('hex'),
    name: String(name || '未命名设备').slice(0, 60),
    tokenHash: sha256(token),
    publicKey,
    origin: String(group.origin || '').slice(0, 300),
    created: Date.now(),
    lastSeen: Date.now(),
    verifiedAt: Date.now(),
  };
  device.groupId = group.groupId || device.id;
  device.groupName = String(group.groupName || device.name).slice(0, 60);
  device.entryName = String(group.entryName || device.name).slice(0, 60);
  return { device, token };
}

export function addDevice(name, group = {}) {
  const added = newDevice(name, group);
  withStateWrite(() => saveDevices([...readDeviceRecords(), added.device]));
  return added;
}

export function entryPublicKey(value) {
  if (typeof value !== 'string' || value.length > 200) throw new Error('入口公钥无效，请刷新后重新申请');
  const key = crypto.createPublicKey({ key: Buffer.from(value, 'base64url'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('入口密钥必须使用 P-256');
  return key.export({ format: 'der', type: 'spki' }).toString('base64url');
}

export function findDevice(token) {
  if (!token) return null;
  const h = sha256(token);
  return listDevices().find(d => sameHash(d.tokenHash, h)) || null;
}

export function createTrustedEntry(name, publicKey, origin) {
  if (typeof publicKey !== 'string' || !/^[A-Za-z0-9_-]+$/.test(publicKey)) throw Error('入口公钥必须为 base64url P-256 SPKI');
  const target = new URL(origin);
  if (target.origin !== origin || target.protocol !== 'https:') throw Error('导入入口需要配置 HTTPS 地址');
  const { device, token } = newDevice(name, { publicKey, origin });
  const secret = crypto.randomBytes(32), code = secret.toString('base64url'), expires = Date.now() + PAIR_TTL;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secret, iv);
  const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  device.keyImport = { hash: sha256(code), expires, iv: iv.toString('base64url'), data: data.toString('base64url') };
  withStateWrite(() => saveDevices([...readDeviceRecords(), device]));
  return { id: device.id, code, expires };
}

export function redeemTrustedEntry({ code, signature, origin, totp }) {
  const invalid = () => Error('导入码无效、已使用或已过期，或与当前入口密钥不匹配');
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code)
      || typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature) || !origin) throw invalid();
  return withStateWrite(() => {
    const devices = readDeviceRecords();
    const hash = sha256(code), index = devices.findIndex(row => row.keyImport?.hash === hash);
    const record = devices[index], keyImport = record?.keyImport;
    if (!keyImport || keyImport.expires <= Date.now() || record.origin !== origin) throw invalid();
    const key = crypto.createPublicKey({ key: Buffer.from(record.publicKey, 'base64url'), format: 'der', type: 'spki' });
    const message = JSON.stringify(['ra-entry-import-v1', computerId(), origin, code]);
    if (!crypto.verify('sha256', Buffer.from(message), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')))
      throw invalid();
    if (totpConfig() && !verifyTotp(totp)) return { needTotp: true };
    const data = Buffer.from(keyImport.data, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(code, 'base64url'), Buffer.from(keyImport.iv, 'base64url'));
    decipher.setAuthTag(data.subarray(-16));
    const token = Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString('utf8');
    if (!sameHash(record.tokenHash, sha256(token))) throw invalid();
    const { keyImport: consumed, ...device } = record;
    devices[index] = { ...device, verifiedAt: Date.now() };
    saveDevices(devices);
    return { token, device: device.id };
  });
}

export function updateDevice(id, fields) {
  withStateWrite(() => saveDevices(readDeviceRecords().map(d => d.id === id ? { ...d, ...fields } : d)));
}

export function removeDevice(id) {
  const removed = withStateWrite(() => {
    const devices = readDeviceRecords();
    const paired = devices.some(device => device.id === id);
    if (paired) saveDevices(devices.filter(device => device.id !== id));
    updateRecoveryIndex(entries => { delete entries[id]; });
    return paired;
  });
  revalidateConnections();
  removeDeviceUploads(path.join(DATA_DIR, 'uploads'), id);
  return removed;
}

// Entry credentials stay independent even when the user groups them as one device.
export function groupDevices(ids, groupId, name) {
  return withStateWrite(() => {
    const records = readDeviceRecords();
    const list = records.filter(d => !d.keyImport);
    const target = list.find(d => (d.groupId || d.id) === groupId);
    if (groupId && !target) return false;
    const nextId = target ? groupId : crypto.randomBytes(8).toString('hex');
    const groupName = String(name || (target ? target.groupName || target.name : '')).trim().slice(0, 60);
    if (!groupName || !ids.length || ids.some(id => !list.some(d => d.id === id))) return false;
    saveDevices(records.map(d => ids.includes(d.id) ? { ...d, groupId: nextId, groupName } : d));
    return true;
  });
}

const connections = new Set();
let authorizationTimer;
function revalidateConnections() {
  const devices = listDevices();
  for (const connection of connections) {
    const device = devices.find(d => d.id === connection.deviceId);
    if (device && !needsTotp(device)) continue;
    connection.valid = false;
    connection.release();
    connection.close();
  }
}
export function bindDeviceConnection(deviceId, close) {
  const connection = { deviceId, valid: true, close, release() {
    connections.delete(connection);
    if (!connections.size) {
      clearInterval(authorizationTimer); authorizationTimer = null;
      fs.unwatchFile(file('devices.json'), revalidateConnections);
    }
  } };
  connections.add(connection);
  if (!authorizationTimer) {
    // Observe CLI removals too; periodic checks also enforce an elapsed 2FA interval.
    fs.watchFile(file('devices.json'), { interval: 1000, persistent: false }, revalidateConnections);
    authorizationTimer = setInterval(revalidateConnections, 20000);
    authorizationTimer.unref();
  }
  revalidateConnections();
  return connection;
}

/* ---------- TOTP (RFC 6238) ---------- */

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32(buf) {
  let bits = '', out = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}

function unbase32(s) {
  let bits = '';
  for (const c of s.replace(/=+$/, '').toUpperCase()) bits += B32.indexOf(c).toString(2).padStart(5, '0');
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function hotp(secret, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', unbase32(secret)).update(msg).digest();
  const off = h[h.length - 1] & 15;
  return String((h.readUInt32BE(off) & 0x7fffffff) % 1e6).padStart(6, '0');
}

export const totpConfig = () => readJson('totp.json', null);
export const newTotpSecret = () => base32(crypto.randomBytes(20));
export const totpUri = (secret, label) =>
  `otpauth://totp/${encodeURIComponent('Remote Agent:' + label)}?secret=${secret}&issuer=${encodeURIComponent('Remote Agent')}`;

// Accepts the previous/current/next 30 s step; with `persist`, a step can't be used twice.
export function checkTotp(secret, code, persist = false) {
  code = String(code || '').replace(/\D/g, '');
  if (code.length !== 6) return false;
  const now = Math.floor(Date.now() / 30000);
  const cfg = persist ? totpConfig() : null;
  for (const step of [now - 1, now, now + 1]) {
    if (cfg && step <= (cfg.lastStep || 0)) continue;
    if (sameHash(hotp(secret, step), code)) {
      if (cfg) writeJson('totp.json', { ...cfg, lastStep: step });
      return true;
    }
  }
  return false;
}

export function verifyTotp(code) {
  const cfg = totpConfig();
  return Boolean(cfg && checkTotp(cfg.secret, code, true));
}

export function enableTotp(secret, everyDays) {
  writeJson('totp.json', { secret, everyDays, lastStep: 0, enabled: Date.now() });
  // Devices paired before 2FA was switched on count as verified now, rather than all being challenged at once.
  withStateWrite(() => saveDevices(readDeviceRecords().map(d => d.keyImport ? d : { ...d, verifiedAt: Date.now() })));
}

export const disableTotp = () => fs.rmSync(file('totp.json'), { force: true });

export function needsTotp(device) {
  const cfg = totpConfig();
  if (!cfg || !device) return false;
  if (!cfg.everyDays) return false;
  return Date.now() - (device.verifiedAt || 0) > cfg.everyDays * 86400000;
}

/* ---------- relay state, for the CLI ---------- */


function writerStart(pid) {
  if (process.platform !== 'linux') return '';
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    return fields[0] === 'Z' ? 'exited' : fields[19];
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
    return '';
  }
}

function writerAlive(pid, start) {
  try { process.kill(pid, 0); }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code !== 'EPERM') throw error;
  }
  const current = writerStart(pid);
  return current !== 'exited' && (!start || !current || current === start);
}

function releaseWriter(lock, owner) {
  if (owner) fs.rmSync(path.join(lock, owner), { force: true });
  try { fs.rmdirSync(lock); }
  catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

function reclaimWriter(lock) {
  let owners;
  try { owners = fs.readdirSync(lock); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const owner = owners[0], identity = owner && /^([1-9][0-9]*)-([0-9]*)-[a-zA-Z0-9]+$/.exec(owner);
  if (owners.length > 1 || owner && !identity) throw new Error('设备状态写锁无法识别');
  if (!owner || !writerAlive(Number(identity[1]), identity[2])) releaseWriter(lock, owner);
}

function withStateWrite(action) {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const lock = file('state-writer.lock'), pending = fs.mkdtempSync(file('.state-writer-'));
  const owner = `${process.pid}-${writerStart(process.pid)}-${crypto.randomBytes(12).toString('hex')}`;
  let acquired = false;
  try {
    fs.writeFileSync(path.join(pending, owner), '', { mode: 0o600 });
    const deadline = performance.now() + 2000;
    while (!acquired) {
      try {
        // Publish a non-empty directory atomically. A stale observer can
        // remove its exact owner, but cannot remove a new non-empty lock.
        fs.renameSync(pending, lock);
        acquired = true;
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST', 'EACCES', 'EPERM'].includes(error.code)) throw error;
        reclaimWriter(lock);
        if (performance.now() >= deadline) throw new Error('设备状态写锁繁忙，请重试', { cause: error });
        // A separate maintenance command can hold the writer briefly.
        // Sleep off-CPU on contention while preserving the synchronous API.
        if (process.platform === 'win32') spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 10)'], { windowsHide: true });
        else spawnSync('/bin/sleep', ['0.01']);
      }
    }
    return action();
  } finally {
    releaseWriter(acquired ? lock : pending, owner);
  }
}

function writeStateJson(name, value) {
  const dest = file(name), tmp = dest + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, dest);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export const saveState = state => withStateWrite(() => writeStateJson('state.json', { ...readState(), ...state }));
export const readState = () => readJson('state.json', {});
export const readConfig = () => readJson('config.json', {});
export const saveConfig = config => writeJson('config.json', config);

function updateRecoveryIndex(update) {
  const id = computerId(), state = readState(), index = state.entrySelections || {};
  const entries = { ...index[id] }, before = JSON.stringify(entries);
  update(entries);
  if (JSON.stringify(entries) !== before) writeStateJson('state.json', { ...state, entrySelections: { ...index, [id]: entries } });
}

// The stored window is a navigation hint. Native thread identity includes its host
// and project, so a local deletion never matches a homonymous remote thread.
export function recoveryScope(selection) {
  if (!selection?.app || !selection.threadId || !selection.project?.root) return null;
  const host = selection.project.host || '';
  return JSON.stringify([selection.app, host, pathKey(selection.project.root, !host), selection.threadId]);
}

export function recoverySnapshot(deviceId, app) {
  if (!listDevices().some(device => device.id === deviceId)) return { last: null, app: null };
  const entry = readState().entrySelections?.[computerId()]?.[deviceId];
  return { last: entry?.last || null, app: entry?.apps?.[app] || null };
}

export const lastSelection = (deviceId, app) => {
  const snapshot = recoverySnapshot(deviceId, app);
  return app ? snapshot.app : snapshot.last;
};

export function rememberSelection(deviceId, selection) {
  withStateWrite(() => {
    if (!listDevices().some(device => device.id === deviceId)) return;
    updateRecoveryIndex(entries => {
      const entry = entries[deviceId];
      entries[deviceId] = { ...entry, last: selection, apps: { ...entry?.apps, [selection.app]: selection } };
    });
  });
}

const unchangedSelection = (current, expected) => JSON.stringify(current || null) === JSON.stringify(expected || null);

export function invalidateSelection(selection, pending) {
  const scope = recoveryScope(selection);
  if (!scope) return;
  withStateWrite(() => updateRecoveryIndex(entries => {
    for (const [deviceId, entry] of Object.entries(entries)) {
      if (pending && pending.deviceId !== deviceId) continue;
      const match = (current, field) => recoveryScope(current) === scope
        && (!pending || unchangedSelection(current, pending.snapshot[field]));
      const last = match(entry.last, 'last'), app = match(entry.apps?.[selection.app], 'app');
      if (!last && !app) continue;
      const apps = { ...entry.apps };
      if (app) delete apps[selection.app];
      if (last && !Object.keys(apps).length) delete entries[deviceId];
      else entries[deviceId] = { ...entry, last: last ? null : entry.last, apps };
    }
  }));
}

function authoritativeDeviceIds() {
  try {
    const rows = readJson('devices.json', undefined);
    if (rows === undefined) {
      console.warn('[recovery] 未读取到设备注册表，已保留恢复索引');
      return null;
    }
    if (!Array.isArray(rows)) throw new Error('invalid registry');
    const ids = new Set();
    for (const row of rows) {
      if (typeof row?.id !== 'string' || !/^[\da-f]{8}$/i.test(row.id)
          || typeof row.tokenHash !== 'string' || !/^[\da-f]{64}$/i.test(row.tokenHash) || ids.has(row.id))
        throw new Error('invalid device entry');
      // Older registry entries may not have a signing key. Their IDs still
      // exist and must not be mistaken for revoked devices.
      if (row.publicKey !== undefined) entryPublicKey(row.publicKey);
      ids.add(row.id);
    }
    return ids;
  } catch (error) {
    console.warn(`[recovery] 无法核验设备注册表，已保留恢复索引（${error.code || error.name}）`);
    return null;
  }
}

export function pruneRevokedSelections() {
  if (!readState().entrySelections) return;
  withStateWrite(() => {
    const paired = authoritativeDeviceIds();
    if (!paired) return;
    updateRecoveryIndex(entries => {
      for (const id of Object.keys(entries)) if (!paired.has(id)) delete entries[id];
    });
  });
}

// Normalizes a configured app address: https only, forced trailing slash, or null.
export function normalizeAppUrl(u) {
  try {
    const url = new URL(String(u || '').trim());
    if (url.protocol !== 'https:') return null;
    url.hash = '';
    return url.href.replace(/\/?$/, '/');
  } catch { return null; }
}

// Where the phone app lives: a configured fixed address, the GitHub Pages copy if configured, else the relay itself.
export function resolveAppEntry(cfg, relayUrl = '') {
  const fixed = normalizeAppUrl(cfg.appUrl);
  if (fixed) return fixed;
  const repo = cfg.publishRepo;
  if (repo) {
    const [owner, name] = repo.split('/');
    return `https://${owner.toLowerCase()}.github.io/${name}/`;
  }
  return relayUrl ? relayUrl.replace(/\/?$/, '/') : null;
}

export function appBase() {
  return resolveAppEntry(readConfig(), readState().relayUrl);
}
