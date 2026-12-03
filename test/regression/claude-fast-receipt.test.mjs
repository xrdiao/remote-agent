import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import test from 'node:test';
import { claudeChat } from '../../server/drivers/claude/chat.mjs';
import { ClaudeState } from '../../server/drivers/claude/state.mjs';
import { changeClaudeSetting } from '../../server/drivers/claude/session-settings.mjs';
import { claudeSettings } from '../../server/drivers/claude/settings.mjs';

const projectPath = homedir();
assert(projectPath.startsWith(import.meta.dirname + '/.test-'));

for (const [nativeState, notice] of [
  ['on', 'Claude 确认本轮 Fast 已开启'],
  ['off', 'Claude 回执显示本轮 Fast 未开启'],
  ['cooldown', 'Claude 回执显示 Fast 冷却中'],
  [undefined, '本轮 Fast 原生状态待确认'],
]) {
  test(`Fast preference uses the exact native turn result (${nativeState ?? 'missing'})`, { timeout: 3000 }, async () => {
    const ref = { app: 'claude', transportId: 'claude:agent-sdk', deviceId: 'fixture', projectPath, threadId: randomUUID() };
    const messageId = randomUUID(), resultId = randomUUID();
    const released = Promise.withResolvers();
    const submitted = [];
    const sdk = {
      getSessionInfo: async () => ({ sessionId: ref.threadId, cwd: projectPath, lastModified: 1, fileSize: 100 }),
      getSessionMessages: async () => [],
      query({ prompt, options }) {
        if (options.persistSession === false) {
          let flags;
          return {
            initializationResult: async () => ({ models: [{ value: 'default', supportsFastMode: true }],
              fast_mode_disabled_reason: 'sdk_opt_in_required' }),
            applyFlagSettings: async settings => { flags = settings; },
            getSettings: async () => ({ effective: flags }),
            close() {},
          };
        }
        assert.equal(options.resume, ref.threadId);
        assert.equal(options.settings.fastMode, true);
        return Object.assign((async function* () {
          const { value } = await prompt.next();
          submitted.push(value);
          const frame = { type: 'result', subtype: 'success', is_error: false, session_id: ref.threadId,
            uuid: resultId, user_message_uuid: messageId };
          yield { ...frame, fast_mode_state: 'on', session_id: randomUUID() };
          yield { ...frame, fast_mode_state: 'on', user_message_uuid: randomUUID() };
          yield { ...frame, fast_mode_state: 'on', parent_tool_use_id: 'toolu_fixture' };
          yield { ...frame, fast_mode_state: nativeState };
        })(), { close() {} });
      },
    };
    const state = new ClaudeState({ loadSdk: async () => ({ sdk }),
      executable: async () => ({ pathToClaudeCodeExecutable: '/fixture/protected' }),
      readAgents: async () => ({ state: 'ready', rows: [] }),
      receipts: { read: async () => null, write: async () => { released.resolve(); } } });
    const menu = await changeClaudeSetting(state, ref, 'fast', 'on');
    assert.equal(menu.value, 'on');
    assert.equal(submitted.length, 0);
    const options = { ...claudeSettings.get(ref.threadId), requestId: messageId, messageId, prompt: 'fixture prompt' };
    const turn = await state.start(ref, options);
    await released.promise;
    assert.deepEqual(submitted.map(row => [row.session_id, row.uuid]), [[ref.threadId, messageId]]);
    assert.equal(turn.snapshot().resultId, resultId);
    assert.equal(turn.snapshot().fastMode, nativeState);
    assert.equal(claudeChat(ref, [], { turn }).items.find(item => item.i === messageId + ':fast')?.t, notice);
    await assert.rejects(state.start(ref, options), { code: 'claude_original_submission_exists' });
    assert.equal(submitted.length, 1);
  });
}
