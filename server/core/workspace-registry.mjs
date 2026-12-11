import fs from 'node:fs';
import os from 'node:os';
import { findBin, IS_WIN } from '../../lib/platform.mjs';
import { AGENT_REGISTRY } from '../agents/registry.mjs';
import { filePlatform } from '../http/transfer.mjs';
import { phoneTargets } from '../phone/control.mjs';
import { terminalService } from '../terminal-service.mjs';

function access(file, mode) {
  try { fs.accessSync(file, mode); return true; }
  catch { return false; }
}

function localCapabilities(deviceId) {
  const live = new Set();
  for (const { id, lifecycle } of Object.values(AGENT_REGISTRY))
    if (lifecycle?.ready?.()) live.add(id);
  const { phones, conversations } = phoneTargets(deviceId);
  const phoneReady = phones.some(phone => phone.conversation) || conversations.some(row => row.state === 'ready');
  const canStartTerminal = access(IS_WIN ? findBin('bash') : terminalService.shell, fs.constants.X_OK);
  return [
    ...Object.values(AGENT_REGISTRY).filter(agent => agent.ui?.discover).map(({ id: app }) =>
      ({ id: 'agent:' + app, availability: live.has(app) ? 'ready' : 'unavailable' })),
    { id: 'files', availability: access(filePlatform.localPath('.', os.homedir()), fs.constants.R_OK) ? 'ready' : 'unavailable' },
    { id: 'terminal', availability: terminalService.list().some(row => !row.exited) ? 'ready' : canStartTerminal ? 'unverified' : 'unavailable' },
    { id: 'phone', availability: phoneReady ? 'ready' : 'unavailable' },
  ];
}

export function createNodeRegistry(computerId) {
  return { list: deviceId => [{ id: computerId, kind: 'local', capabilities: localCapabilities(deviceId) }] };
}
