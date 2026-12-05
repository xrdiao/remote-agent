import { ConversationRef } from '../../../session/binding.mjs';
import { codexBackend } from '../app-server/state.mjs';

const instructionsKey = 'developer_instructions';

async function configuration(binding) {
  await codexBackend.client.connect();
  return (await codexBackend.client.request('config/read', { cwd: binding.nativeProject, includeLayers: false })).config;
}

export async function readCodexSettings(message) {
  const binding = ConversationRef.capture(this);
  const config = await configuration(binding);
  binding.assertCurrent(this);
  this.emit({ t: 'settings', sel: binding.key, requestId: message.requestId, codex: true,
    summary: '模型、速度和会话权限可从会话工具栏调整。',
    instructions: { value: config[instructionsKey] || '' } });
}

export async function saveCodexSetting(message) {
  if (message.id !== instructionsKey || typeof message.value !== 'string')
    throw new Error('此项需在 Codex 桌面设置中修改');
  const binding = ConversationRef.capture(this);
  const previous = await configuration(binding);
  binding.assertCurrent(this);
  if ((previous[instructionsKey] || '') !== message.value) {
    await codexBackend.client.request('config/value/write', {
      keyPath: instructionsKey, value: message.value, mergeStrategy: 'replace',
    });
  }
  const config = await configuration(binding);
  binding.assertCurrent(this);
  if ((config[instructionsKey] || '') !== message.value) throw new Error('App Server 未确认指令已保存');
  this.emit({ t: 'settings', sel: binding.key, requestId: message.requestId, codex: true,
    instructions: { value: config[instructionsKey] || '' } });
}
