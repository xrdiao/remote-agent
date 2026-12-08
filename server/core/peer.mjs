import { AGENT_REGISTRY } from '../agents/registry-access.mjs';
import { PeerError } from '../peer/access.mjs';
export { readPeerNativeJournal, persistPeerNativeJournal, hasRustPeerJournal } from './peer-ledger.mjs';

export async function peerNativeAction(grant, action, args) {
  const driver = Object.values(AGENT_REGISTRY).find(entry => entry.definition.fusion?.peerWorker && entry.peerNative);
  if (!driver) throw new PeerError(503, '远端原生任务驱动未启用');
  const { peerNativeAction: execute } = await driver.peerNative();
  return execute(grant, action, args);
}
