import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { computerId } from '../../../lib/auth.mjs';
import { insidePath, samePath } from '../../../lib/platform.mjs';
import { publishLedgerRecord } from './ledger-file.mjs';
import { configuredWorkspace, workspaceRoot } from './workspace.mjs';

const ttl = 60 * 60 * 1000;
const domain = Buffer.from('remote-agent-operation-receipt-v1');
const invalid = () => new Error('operation_not_found');
export const writeTicketReference = ticket => createHash('sha256').update(ticket).digest('hex');

export function createReceiptTickets({ storeDir, issuer, canDispatch }) {
  const file = path.join(storeDir, 'ra-mcp-receipt-ticket-v1.json');
  function key(create) {
    try {
      const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!/^[a-f0-9]{64}$/.test(stored?.key)) throw Error('invalid_receipt_signing_key');
      return Buffer.from(stored.key, 'hex');
    } catch (error) {
      if (error.code !== 'ENOENT' || !create) throw error;
    }
    try { publishLedgerRecord(file, { key: randomBytes(32).toString('hex') }, true); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    return key(false);
  }
  function seal(claims) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key(true), nonce);
    cipher.setAAD(domain);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(claims)), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
  }
  function issue(access, { action, client_request_id, task_id, intent, workspace_path }) {
    const owner = { device: access.device.id, client: access.client };
    if (!canDispatch(owner)) throw Error('scope_required');
    const exp = Date.now() + ttl, target = computerId();
    const claims = { ...owner, action, client_request_id, exp, target, issuer, workspace: workspaceRoot(),
      ...(task_id && { task_id }), ...(workspace_path && { workspace_path }) };
    const write_ticket = intent && seal({ ...claims, purpose: 'write', intent });
    return { receipt_ticket: seal({ ...claims, ...(write_ticket && { intent, write_ref: writeTicketReference(write_ticket) }) }),
      computer_id: target, expires_at: exp, ...(write_ticket && { write_ticket }),
      ...(task_id && { cancel_ticket: seal({ ...claims, purpose: 'cancel' }) }) };
  }
  function valid(claims, routeRoot = workspaceRoot()) {
    if (claims.exp <= Date.now() || claims.target !== computerId() || claims.issuer !== issuer
        || !canDispatch(claims) || !samePath(configuredWorkspace(), claims.workspace)) return false;
    if (samePath(routeRoot, claims.workspace)) return true;
    if (!claims.workspace_path || !insidePath(claims.workspace, routeRoot)) return false;
    try { return insidePath(routeRoot, fs.realpathSync(claims.workspace_path)); }
    catch { return false; }
  }
  function open(ticket, purpose = 'receipt') {
    try {
      const packed = Buffer.from(ticket, 'base64url');
      if (packed.length <= 28 || packed.toString('base64url') !== ticket) throw invalid();
      const decipher = createDecipheriv('aes-256-gcm', key(false), packed.subarray(0, 12));
      decipher.setAAD(domain);
      decipher.setAuthTag(packed.subarray(12, 28));
      const claims = JSON.parse(Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString());
      if ((claims.purpose ?? 'receipt') !== purpose || !valid(claims)) throw invalid();
      return claims;
    } catch {
      throw invalid();
    }
  }
  return { issue, open, valid };
}
