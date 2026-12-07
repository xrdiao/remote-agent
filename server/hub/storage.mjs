import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { entryPublicKey } from '../../lib/auth.mjs';
import { deviceInvitePin, hubDigest, hubKeyPair, hubSecret, validComputerId, validHubSecret, validPeerScope } from './protocol.mjs';

function checkPrivateFile(file, directory) {
  const stat = fs.lstatSync(file);
  if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
      || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))))
    throw Error('hub_private_storage_required');
}
export function hubPrivateDirectory(dir) {
  if (!dir || !path.isAbsolute(dir)) throw Error('hub_data_dir_must_be_absolute');
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  checkPrivateFile(dir, true);
}
const order = value => Array.isArray(value) ? value.map(order)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, order(value[k])])) : value;

export function openHubStore(dir, { initialize = false } = {}) {
  hubPrivateDirectory(dir);
  const file = path.join(dir, 'hub.sqlite');
  if (initialize && !fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'wx', 0o600));
  checkPrivateFile(file, false);
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=3000;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), private TEXT, public TEXT, recovery TEXT);
    CREATE TABLE IF NOT EXISTS invitations (digest TEXT PRIMARY KEY, kind TEXT, expires INTEGER);
    CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, kind TEXT, subject TEXT, public TEXT, label TEXT, scope TEXT,
      state TEXT, expires INTEGER);
    CREATE TABLE IF NOT EXISTS computers (id TEXT PRIMARY KEY, public TEXT UNIQUE, label TEXT);
    CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, client TEXT, scope TEXT);
    CREATE TABLE IF NOT EXISTS admins (id TEXT PRIMARY KEY, public TEXT UNIQUE NOT NULL, label TEXT NOT NULL,
      origin TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS peer_grants (
      source TEXT NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
      target TEXT NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
      scope TEXT NOT NULL CHECK(scope IN ('ra:read', 'ra:read ra:control')),
      created INTEGER NOT NULL,
      PRIMARY KEY(source, target),
      CHECK(source<>target)
    );
    CREATE INDEX IF NOT EXISTS peer_grants_target ON peer_grants(target);
    CREATE TABLE IF NOT EXISTS peer_revocations (
      source TEXT NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
      target TEXT NOT NULL REFERENCES computers(id) ON DELETE CASCADE,
      PRIMARY KEY(source, target)
    );
    CREATE TABLE IF NOT EXISTS receipts (id INTEGER PRIMARY KEY, computer TEXT, client TEXT, action TEXT,
      op TEXT, request TEXT, digest TEXT, created INTEGER);
    CREATE UNIQUE INDEX IF NOT EXISTS receipt_operation ON receipts(computer,op) WHERE op IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS receipt_request ON receipts(computer,client,action,request) WHERE request IS NOT NULL;`);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const atomic = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const owner = () => get('SELECT private,public,recovery FROM owner WHERE id=1');
  const computer = id => get('SELECT * FROM computers WHERE id=?', id);
  const peerGrant = (source, target) => get('SELECT * FROM peer_grants WHERE source=? AND target=?', source, target);
  const prune = () => {
    const now = Date.now();
    run('DELETE FROM invitations WHERE expires<=?', now);
    run('DELETE FROM requests WHERE expires<=?', now);
  };
  const createOwner = () => {
    const recovery = hubSecret();
    const key = hubKeyPair();
    run('INSERT INTO owner VALUES(1,?,?,?)', key.privateKey, key.publicKey, hubDigest(recovery));
    return recovery;
  };
  let initialRecovery;
  try {
    if (initialize) initialRecovery = atomic(() => {
      if (owner()) throw Error('hub_already_initialized');
      return createOwner();
    });
    if (!owner()) throw Error('hub_not_initialized');
  } catch (error) { db.close(); throw error; }
  return {
    initialRecovery,
    key: owner,
    close: () => db.close(),
    createInvite(kind) {
      if (!['device', 'oauth', 'admin'].includes(kind)) throw Error('invalid_invite_kind');
      return atomic(() => {
        prune();
        if (get('SELECT count(*) AS n FROM invitations').n >= 24) throw Error('hub_invites_full');
        const code = kind === 'oauth' ? hubSecret() : hubDigest(owner().public) + '.' + hubSecret();
        run('INSERT INTO invitations VALUES(?,?,?)', hubDigest(code), kind, Date.now() + 180000);
        return code;
      });
    },
    computer,
    admin: id => get('SELECT * FROM admins WHERE id=?', id),
    admins: () => all('SELECT id,label,origin,created FROM admins ORDER BY created,id'),
    adminIds: () => all('SELECT id FROM admins ORDER BY id').map(row => row.id),
    adminInviteValid: code => Boolean(deviceInvitePin(code) && get(
      "SELECT 1 FROM invitations WHERE digest=? AND kind='admin' AND expires>?", hubDigest(code), Date.now())),
    registerAdmin(code, publicKey, origin, label) {
      if (!deviceInvitePin(code) || typeof label !== 'string' || !label.trim() || label.length > 80
          || /[\x00-\x1f\x7f]/.test(label)) throw Error('invalid_admin_pairing');
      try { publicKey = entryPublicKey(publicKey); } catch { throw Error('invalid_admin_key'); }
      return atomic(() => {
        prune();
        if (!run("DELETE FROM invitations WHERE digest=? AND kind='admin'", hubDigest(code)).changes)
          throw Error('invalid_admin_invitation');
        const old = get('SELECT id,origin FROM admins WHERE public=?', publicKey);
        if (old) {
          if (old.origin !== origin) throw Error('invalid_admin_pairing');
          run('UPDATE admins SET label=? WHERE id=?', label, old.id);
          return old.id;
        }
        if (get('SELECT count(*) AS n FROM admins').n >= 16) throw Error('hub_admins_full');
        const id = hubSecret();
        run('INSERT INTO admins VALUES(?,?,?,?,?)', id, publicKey, label, origin, Date.now());
        return id;
      });
    },
    computers: () => all('SELECT id,label FROM computers ORDER BY label,id'),
    grant: id => get('SELECT * FROM grants WHERE id=?', id),
    grants: () => all('SELECT * FROM grants ORDER BY id'),
    peerGrant,
    peerRevoked: (source, target) => Boolean(get('SELECT 1 FROM peer_revocations WHERE source=? AND target=?', source, target)),
    listPeerGrants: source => source === undefined
      ? all('SELECT * FROM peer_grants ORDER BY source,target')
      : all('SELECT * FROM peer_grants WHERE source=? ORDER BY target', source),
    grantPeer(source, target, scope) {
      if (!validComputerId(source) || !validComputerId(target) || source === target) throw Error('invalid_peer_pair');
      if (!validPeerScope(scope)) throw Error('invalid_peer_scope');
      return atomic(() => {
        if (!computer(source) || !computer(target)) throw Error('unknown_computer');
        run(`INSERT INTO peer_grants VALUES(?,?,?,?) ON CONFLICT(source,target) DO UPDATE SET scope=excluded.scope`,
          source, target, scope, Date.now());
        run('DELETE FROM peer_revocations WHERE source=? AND target=?', source, target);
        return peerGrant(source, target);
      });
    },
    revokePeer(source, target) {
      if (!validComputerId(source) || !validComputerId(target) || source === target) throw Error('invalid_peer_pair');
      return atomic(() => {
        if (!computer(source) || !computer(target)) return false;
        const removed = run('DELETE FROM peer_grants WHERE source=? AND target=?', source, target).changes;
        const denied = run('INSERT OR IGNORE INTO peer_revocations VALUES(?,?)', source, target).changes;
        return Boolean(removed || denied);
      });
    },
    pending: () => all("SELECT id,kind,subject,label,scope,public FROM requests WHERE state='pending' AND expires>? ORDER BY expires", Date.now()),
    request(kind, subject, { code, key = '', label, scope = '' }) {
      return atomic(() => {
        prune();
        if (kind === 'device') {
          const bound = get('SELECT public FROM computers WHERE id=?', subject);
          if (bound) return { state: bound.public === key ? 'approved' : 'denied' };
          const pending = get('SELECT public,state FROM requests WHERE kind=? AND subject=?', kind, subject);
          if (pending) return { state: pending.public === key ? pending.state : 'denied' };
        }
        if (kind === 'device' ? !deviceInvitePin(code) : !validHubSecret(code))
          return { state: 'denied' };
        const digest = hubDigest(code);
        if (!get('SELECT 1 FROM invitations WHERE digest=? AND kind=?', digest, kind)) return { state: 'denied' };
        if (get("SELECT count(*) AS n FROM requests WHERE state='pending'").n >= 24) throw Error('hub_requests_full');
        run('DELETE FROM invitations WHERE digest=?', digest);
        const id = hubSecret();
        run("INSERT INTO requests VALUES(?,?,?,?,?,?,'pending',?)", id, kind, subject, key, label, scope, Date.now() + 600000);
        return { id, state: 'pending', code: id.slice(0, 8) };
      });
    },
    status(id) {
      const row = get('SELECT state,expires FROM requests WHERE id=?', id);
      if (!row || row.expires <= Date.now()) throw Error('hub_request_expired');
      return { state: row.state, device: id };
    },
    decide(id, approve) {
      return atomic(() => {
        prune();
        const row = get("SELECT * FROM requests WHERE id=? AND state='pending'", id);
        if (!row) throw Error('hub_request_not_pending');
        if (approve) {
          if (row.kind === 'device') run('INSERT INTO computers VALUES(?,?,?)', row.subject, row.public, row.label);
          else run('INSERT INTO grants VALUES(?,?,?)', row.id, row.subject, row.scope);
        }
        run('UPDATE requests SET state=? WHERE id=?', approve ? 'approved' : 'denied', id);
      });
    },
    revoke(kind, id) {
      if (kind === 'device' && validComputerId(id)) {
        return atomic(() => {
          run("DELETE FROM requests WHERE kind='device' AND subject=?", id);
          return run('DELETE FROM computers WHERE id=?', id).changes > 0;
        });
      }
      if (kind === 'oauth') return run('DELETE FROM grants WHERE id=?', id).changes > 0;
      if (kind === 'admin') return run('DELETE FROM admins WHERE id=?', id).changes > 0;
      throw Error('invalid_revoke_target');
    },
    recover(code) {
      return atomic(() => {
        if (!timingSafeEqual(Buffer.from(hubDigest(code)), Buffer.from(owner().recovery))) throw Error('invalid_recovery_code');
        db.exec('DELETE FROM invitations; DELETE FROM requests; DELETE FROM grants; DELETE FROM admins; DELETE FROM computers; DELETE FROM owner;');
        return createOwner();
      });
    },
    findOperation(computer, client, action, operationId, requestId) {
      if (operationId) return get('SELECT * FROM receipts WHERE computer=? AND client=? AND op=?', computer, client, operationId);
      return get('SELECT * FROM receipts WHERE computer=? AND client=? AND action=? AND request=?', computer, client, action, hubDigest(requestId));
    },
    bindOperation(row, operationId) {
      return atomic(() => {
        const current = get('SELECT * FROM receipts WHERE id=? AND computer=? AND client=? AND action=? AND request=?',
          row.id, row.computer, row.client, row.action, row.request);
        if (!current || current.digest !== row.digest || current.created !== row.created) return false;
        if (current.op) return current.op === operationId;
        return run('UPDATE receipts SET op=? WHERE id=?', operationId, current.id).changes === 1;
      });
    },
    releaseUnapplied(row) {
      return run('DELETE FROM receipts WHERE id=? AND computer=? AND client=? AND digest=? AND created=? AND op IS ?',
        row.id, row.computer, row.client, row.digest, row.created, row.op).changes === 1;
    },
    reserve(computer, client, action, operationId, requestId, params, canDispatch) {
      return atomic(() => {
        const request = requestId ? hubDigest(requestId) : null;
        const digest = createHmac('sha256', owner().private).update(JSON.stringify(order([action, params]))).digest('hex');
        const byOp = operationId && get('SELECT * FROM receipts WHERE computer=? AND op=?', computer, operationId);
        const byRequest = request && get('SELECT * FROM receipts WHERE computer=? AND client=? AND action=? AND request=?', computer, client, action, request);
        const seen = byOp || byRequest;
        if (seen) {
          if (seen.client !== client || seen.digest !== digest || seen.request !== request
              || (operationId !== undefined && seen.op !== operationId)) throw Error('operation_id_conflict');
          return { row: seen, fresh: false };
        }
        if (!canDispatch) return null;
        if (get('SELECT count(*) AS n FROM receipts').n >= 10000) throw Error('hub_receipt_capacity');
        const row = get('INSERT INTO receipts(computer,client,action,op,request,digest,created) VALUES(?,?,?,?,?,?,?) RETURNING *',
          computer, client, action, operationId || null, request, digest, Date.now());
        return { row, fresh: true };
      });
    },
  };
}
