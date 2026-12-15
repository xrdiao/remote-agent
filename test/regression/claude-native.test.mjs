import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

assert.equal(homedir(), process.env.RA_MCP_TEST_ROOT);
const candidate = process.env.RA_QA_CANDIDATE;
const load = relative => import(pathToFileURL(path.join(candidate, relative)));
const { createSdkLoader, cliOption, readClaudeAgents } = await load('server/drivers/claude/sdk.mjs');
const { ClaudeState, ordinaryProjectEdit } = await load('server/drivers/claude/state.mjs');
const { createClaudeReceiptStore } = await load('server/drivers/claude/receipts.mjs');
const { createClaudeTaskAdapter } = await load('server/drivers/claude/task.mjs');
const { agentDefinitions } = await load('server/agents/definitions.mjs');
const { createNativeTaskRoutes } = await load('server/core/native-apps.mjs');

const root = homedir(), config = process.env.CLAUDE_CONFIG_DIR;
const project = await fs.realpath(await fs.mkdtemp(path.join(root, 'project-')));
const foreign = await fs.realpath(await fs.mkdtemp(path.join(root, 'foreign-')));
const sender = { device: { id: 'offline-fixture-owner' }, auth: { scope: 'ra:read ra:control' } };
const ref = id => ({ app: 'claude', transportId: 'claude:agent-sdk', threadId: id, nativeSessionId: id,
  deviceId: sender.device.id, projectPath: project });
const launcher = path.join(root, 'protected-claude');
await fs.writeFile(launcher, [
  '#!/bin/sh',
  'test "$#" -eq 2 && test "$1" = agents && test "$2" = --json || exit 126',
  'printf "%s\\n" "error: unknown option \'--json\'" >&2',
  'exit 1',
].join('\n') + '\n', { mode: 0o700 });
const entry = pathToFileURL(path.join(candidate, 'server/drivers/claude/sdk.mjs')).href;
const checked = (state, timeout = 150) => createClaudeTaskAdapter(agentDefinitions.claude, {
  state, allowWorkspace: row => row.workspace === project, ackTimeoutMs: timeout,
});

test('SDK discovery reads published package identity and selects by API capability', async () => {
  const folder = await fs.mkdtemp(path.join(root, 'sdk-'));
  const main = path.join(folder, 'sdk.mjs');
  await fs.writeFile(path.join(folder, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', version: 'test-capability-build' }));
  await fs.writeFile(main, 'export const query=()=>{}, listSessions=()=>{}, getSessionInfo=()=>{}, getSessionMessages=()=>{};');
  const found = await createSdkLoader(() => pathToFileURL(main).href)();
  assert.equal(found.version, 'test-capability-build');
  assert.equal(typeof found.sdk.query, 'function');
  const partial = path.join(folder, 'partial.mjs');
  await fs.writeFile(partial, 'export const query=()=>{};');
  assert.equal((await createSdkLoader(() => pathToFileURL(partial).href)()).reason, 'claude_sdk_api_unavailable');
  assert.equal((await createSdkLoader(() => { throw Object.assign(Error(), { code: 'ERR_MODULE_NOT_FOUND' }); })()).reason,
    'claude_sdk_missing');
});

test('explicit protected launcher is exclusive, keeps its symlink, and never starts an alternate', async () => {
  const link = path.join(root, 'launcher-link');
  await fs.symlink(launcher, link);
  const resolve = () => assert.fail('explicit launcher tried to resolve bundled CLI');
  const inputs = { PATH: path.dirname(launcher), CLAUDE_BIN: launcher };
  assert.deepEqual(await cliOption({ entry }, { env: { ...inputs, RA_CLAUDE_BIN: link }, home: root, resolve }),
    { pathToClaudeCodeExecutable: link, protected: true });
  const bad = path.join(root, 'missing-protected');
  assert.equal((await cliOption({ entry }, { env: { ...inputs, RA_CLAUDE_BIN: bad }, home: root, resolve })).reason,
    'claude_cli_unavailable');
  assert.equal((await cliOption({ entry }, { env: { ...inputs, RA_CLAUDE_BIN: '' }, home: root, resolve })).reason,
    'claude_cli_path_invalid');
  assert.equal((await cliOption({ entry }, { env: { CLAUDE_CODE_PROCESS_WRAPPER: link }, home: root, resolve })).protected, true);
});

test('PATH and standard current-user launcher are resolved before optional bundled executable', async () => {
  const native = path.join(root, '.local', 'bin', 'claude');
  await fs.mkdir(path.dirname(native), { recursive: true });
  await fs.symlink(launcher, native);
  const bundle = () => launcher;
  const emptyHome = await fs.mkdtemp(path.join(root, 'empty-'));
  assert.equal((await cliOption({ entry }, { env: {}, home: root, resolve: () => assert.fail('found user launcher') })).pathToClaudeCodeExecutable,
    native);
  assert.equal((await cliOption({ entry }, { env: { PATH: path.dirname(native) }, home: emptyHome, resolve: bundle })).pathToClaudeCodeExecutable,
    native);
  assert.equal((await cliOption({ entry }, { env: {}, home: emptyHome, resolve: bundle })).pathToClaudeCodeExecutable, launcher);
  await fs.unlink(native);
  await fs.symlink(path.join(root, 'missing'), native);
  assert.equal((await cliOption({ entry }, { env: {}, home: root, resolve: () => assert.fail('broken launcher must veto') })).reason,
    'claude_cli_unavailable');
  await fs.unlink(native);
});

function harness({ readAgents } = {}) {
  const id = randomUUID(), session = ref(id);
  const rows = new Map(), messages = new Map(), calls = [];
  const finished = Promise.withResolvers(), completion = Promise.withResolvers();
  const sdk = {
    async listSessions(options = {}) {
      calls.push(['list', options]);
      return [...rows.values()];
    },
    async getSessionInfo(key) { return rows.get(key); },
    async getSessionMessages(key, options) {
      calls.push(['read', key, options]);
      return messages.get(key) || [];
    },
    query({ prompt, options }) {
      calls.push(['query', options]);
      return {
        close() {},
        async *[Symbol.asyncIterator]() {
          const input = (await prompt[Symbol.asyncIterator]().next()).value;
          if (!rows.has(id)) rows.set(id, { sessionId: id, cwd: project, lastModified: 1, fileSize: 20 });
          messages.set(id, [input]);
          yield { ...input, isReplay: true };
          await finished.promise;
          yield { type: 'result', session_id: id, uuid: randomUUID(), user_message_uuid: input.uuid,
            subtype: 'success', terminal_reason: 'completed', is_error: false, result: 'Fixture reply is not copied into receipt' };
        },
      };
    },
    async archiveSession(id) {
      calls.push(['archive']);
      rows.get(id).archived = true;
    },
  };
  const receipts = createClaudeReceiptStore(path.join(root, 'receipts-' + id));
  const state = new ClaudeState({ loadSdk: async () => ({ sdk, entry }), readAgents, receipts });
  state.subscribe((_binding, message, terminal) => { if (terminal) completion.resolve(message); });
  return { state, sdk, receipts, id, session, rows, messages, calls, finished, completion };
}

test('official agents JSON is read through the configured executable; failures do not assert idle', async () => {
  const script = path.join(root, 'agents-json-fixture');
  const id = randomUUID();
  const background = [{ kind: 'background', state: 'blocked', sessionId: id, cwd: project }];
  await fs.writeFile(script, [
    '#!/bin/sh', 'test "$#" -eq 2 && test "$1" = agents && test "$2" = --json || exit 126',
    `printf '%s\\n' '${JSON.stringify(background)}'`,
  ].join('\n') + '\n', { mode: 0o700 });
  assert.deepEqual(await readClaudeAgents(script, project), { state: 'ready', rows: background });
  assert.deepEqual(await readClaudeAgents(launcher, project), { state: 'unsupported' });
  for (const body of ['printf "%s" "not JSON"', 'printf "%s" "policy denied" >&2; exit 1']) {
    await fs.writeFile(script, '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
    assert.deepEqual(await readClaudeAgents(script, project), { state: 'unknown' });
  }
});

test('only a native background row for the exact session blocks resume', async () => {
  let nativeRows;
  const { state, id, session, rows, calls, finished, completion } = harness({
    readAgents: async () => ({ state: 'ready', rows: nativeRows }),
  });
  rows.set(id, { sessionId: id, cwd: project, lastModified: 1, fileSize: 20 });
  const unidentified = { kind: 'background', state: 'working', cwd: project };
  nativeRows = [unidentified, { kind: 'background', state: 'blocked', sessionId: id, cwd: project }];
  const adapter = checked(state);
  assert.equal((await adapter.readSession(session, {}, sender)).busy, true);
  const attempt = () => adapter.send(session, { operation_id: randomUUID(), message: 'fixture' }, sender);
  await assert.rejects(attempt(), { code: 'session_busy_or_waiting' });
  assert.equal((await adapter.prepareCancel(session, { task: { task_id: randomUUID() } }, sender)).supported, false);
  assert.equal(calls.filter(([action]) => action === 'query').length, 0);
  nativeRows = [unidentified];
  try {
    // B6: a project-only row does not identify a writer for this session.
    assert.equal((await attempt()).outcome, 'submitted');
    assert.equal(calls.filter(([action]) => action === 'query').length, 1);
  } finally { finished.resolve(); }
  await completion.promise;
});

test('native background refusal after preflight preserves original operation without a fallback query', async () => {
  const { state, sdk, id, session, receipts, rows, calls } = harness({
    readAgents: async () => ({ state: 'ready', rows: [] }),
  });
  rows.set(id, { sessionId: id, cwd: project, lastModified: 1, fileSize: 20 });
  sdk.query = ({ options }) => {
    calls.push(['refused-query', options]);
    return {
      close() {},
      async *[Symbol.asyncIterator]() {
        yield { type: 'result', session_id: id, uuid: randomUUID(), startup_failure_reason: 'session_held_by_background' };
      },
    };
  };
  const adapter = checked(state), taskId = randomUUID();
  const sent = await adapter.send(session, { operation_id: taskId, message: 'fixture' }, { ...sender, taskId });
  assert.equal(sent.outcome, 'unknown');
  assert.equal(sent.reason, 'session_busy_or_waiting');
  assert.equal(sent.nativeRequestId, taskId);
  assert.equal(await receipts.read(session, taskId, taskId), null);
  assert.equal(calls.filter(([action]) => action === 'refused-query').length, 1);
});

test('protected entry failure fences metadata probes, writes and fallback', async () => {
  let touched = false;
  const state = new ClaudeState({ loadSdk: async () => ({ sdk: { listSessions() { touched = true; } }, entry }),
    executable: async () => ({ protected: true, reason: 'claude_cli_unavailable' }) });
  await assert.rejects(state.list(project), { code: 'claude_cli_unavailable' });
  await assert.rejects(state.runtime(), { code: 'claude_cli_unavailable' });
  assert.equal(touched, false);
});

test('list and read canonicalize the requested root and ignore unsolicited sibling worktrees', async () => {
  const { state, id, session, rows, messages, calls } = harness();
  const link = path.join(root, 'project-link');
  await fs.symlink(project, link);
  rows.set(id, { sessionId: id, cwd: link, lastModified: 1 });
  const wrong = randomUUID();
  rows.set(wrong, { sessionId: wrong, cwd: foreign });
  const result = await state.list(link);
  assert.deepEqual(calls[0], ['list', { dir: project, includeWorktrees: false }]);
  assert.deepEqual(result.map(row => [row.sessionId, row.cwd]), [[id, project]]);
  messages.set(id, [{ session_id: wrong }, { session_id: id, agent_id: 'child' }, { session_id: id, uuid: 'own' }]);
  assert.deepEqual(await state.history(session, { dir: foreign }), [{ session_id: id, uuid: 'own' }]);
  assert.deepEqual(calls[1], ['read', id, { dir: project }]);
});

test('an old but live native owner blocks resume and archive without SDK mutations', async () => {
  const { state, id, session, rows, calls } = harness();
  const adapter = checked(state);
  rows.set(id, { sessionId: id, cwd: project, lastModified: 1, fileSize: 20 });
  const marker = path.join(config, 'sessions', process.pid + '.json');
  await fs.writeFile(marker, JSON.stringify({ pid: process.pid, sessionId: id }));
  try {
    await assert.rejects(adapter.send(session, { operation_id: randomUUID(), message: 'fixture' }, sender),
      { code: 'session_busy_or_waiting' });
    await assert.rejects(adapter.manageSession(session, { action: 'manage_session', session_action: 'archive' }, sender),
      { code: 'session_busy_or_waiting' });
  } finally { await fs.unlink(marker); }
  assert(!calls.some(([action]) => ['query', 'archive'].includes(action)));
});

test('an unreadable marker or missing legacy registry does not block an otherwise valid operation', async () => {
  const registry = path.join(config, 'sessions');
  const marker = path.join(registry, process.pid + '.json');
  const { state, id, session, rows, calls } = harness();
  const adapter = checked(state);
  rows.set(id, { sessionId: id, cwd: project, lastModified: 1, fileSize: 20 });
  await fs.writeFile(marker, '{unreadable-json');
  try {
    // B6: a malformed PID marker cannot prove that it belongs to this session.
    await adapter.manageSession(session, { action: 'manage_session', session_action: 'archive' }, sender);
    assert.equal(rows.get(id).archived, true);
    assert.equal(calls.filter(([action]) => action === 'archive').length, 1);
  } finally { await fs.unlink(marker); }

  const resumed = harness();
  resumed.rows.set(resumed.id, { sessionId: resumed.id, cwd: project, lastModified: 1, fileSize: 20 });
  await fs.rmdir(registry);
  try {
    // B6: a missing registry provides no evidence of another writer.
    const sent = await checked(resumed.state).send(resumed.session, { operation_id: randomUUID(), message: 'fixture' }, sender);
    assert.equal(sent.outcome, 'submitted');
    assert.equal(resumed.calls.filter(([action]) => action === 'query').length, 1);
  } finally {
    resumed.finished.resolve();
    await fs.mkdir(registry);
  }
  await resumed.completion.promise;
});

test('explicit continuation uses the protected subprocess with interrupted-turn resume enabled', async t => {
  const flag = 'CLAUDE_CODE_RESUME_INTERRUPTED_TURN';
  const previous = process.env[flag];
  process.env[flag] = '1';
  t.after(() => {
    if (previous === undefined) delete process.env[flag];
    else process.env[flag] = previous;
  });
  const { state, id, session, rows, calls, finished, completion } = harness({
    readAgents: async (entry, cwd) => {
      assert.equal(entry, launcher);
      assert.equal(cwd, project);
      return { state: 'ready', rows: [] };
    },
  });
  rows.set(id, { sessionId: id, cwd: project, lastModified: Date.now(), fileSize: 20 });
  const adapter = checked(state), taskId = randomUUID();
  const sent = await adapter.send(session, { operation_id: taskId, message: 'fixture' }, { ...sender, taskId });
  assert.equal(sent.outcome, 'submitted');
  const [, options] = calls.find(([action]) => action === 'query');
  assert.equal(options.pathToClaudeCodeExecutable, launcher);
  assert.equal(options.resume, id);
  assert.equal(options.sessionId, undefined);
  finished.resolve();
  assert.equal(await completion.promise, taskId);
});

test('an agents CLI failure checks legacy PIDs and resumes a recently updated session exactly once', async () => {
  const script = path.join(root, 'agents-failure-fixture');
  await fs.writeFile(script, '#!/bin/sh\nprintf "%s\\n" "agents unavailable" >&2\nexit 1\n', { mode: 0o700 });
  const { state, id, session, rows, calls, finished, completion } = harness({
    readAgents: (_launcher, cwd) => readClaudeAgents(script, cwd),
  });
  rows.set(id, { sessionId: id, cwd: project, lastModified: Date.now(), fileSize: 20 });
  const adapter = checked(state);
  const taskId = randomUUID(), context = { ...sender, taskId };
  const send = () => adapter.send(session, { operation_id: taskId, message: 'fixture' }, context);
  const marker = path.join(config, 'sessions', process.pid + '.json');
  await fs.writeFile(marker, JSON.stringify({ pid: process.pid, sessionId: id }));
  try {
    await assert.rejects(send(), { code: 'session_busy_or_waiting' });
    assert(!calls.some(([action]) => action === 'query'));
  } finally { await fs.unlink(marker); }
  try {
    const sent = await send();
    assert.equal(sent.outcome, 'submitted');
    assert.equal(sent.nativeMessageId, taskId);
  } finally { finished.resolve(); }
  assert.equal(await completion.promise, taskId);
  await assert.rejects(send(), { code: 'claude_original_submission_exists' });
  assert.deepEqual(calls.filter(([action]) => action === 'query').map(([, options]) => options.resume), [id]);
});

test('owned background query continues without a view and cold recovery requires the original recorded result', async () => {
  const { state, sdk, id, session, receipts, rows, messages, calls, finished, completion } = harness();
  rows.set(id, { sessionId: id, cwd: project, lastModified: 1, fileSize: 20 });
  const taskId = randomUUID(), adapter = checked(state), tracked = { ...sender, taskId };
  const args = { operation_id: taskId, message: 'original fixture input' };
  assert.equal((await adapter.send(session, args, tracked)).outcome, 'submitted');
  assert.equal(state.busy(id), true);
  const task = { task_id: taskId, native_message_id: taskId, native_request_id: taskId, native_turn_id: taskId };
  const cold = checked(new ClaudeState({ loadSdk: async () => ({ sdk, entry }), receipts }));
  assert.equal((await cold.readProgress(session, { task }, sender)).state, 'unknown');
  assert.equal(await cold.reconcile(session, { args: { operation_id: taskId } }, sender), null);
  assert.equal((await cold.prepareCancel(session, { task }, sender)).supported, false);
  finished.resolve();
  assert.equal(await completion.promise, taskId);
  assert.equal(state.busy(id), false);
  const recovered = await cold.readProgress(session, { task }, sender);
  assert.equal(recovered.state, 'completed');
  assert.equal(recovered.nativeMessageId, taskId);
  assert.equal(recovered.output, undefined);
  assert(recovered.proof.exactIds.resultId);
  const routes = createNativeTaskRoutes(() => ({ claude: { definition: agentDefinitions.claude, task: cold } }));
  const progress = await routes.readTaskNativeProgress(sender.device, { ...task, app: 'claude', project, thread_id: id });
  assert.equal(progress.confirmedCompletion, true);
  assert.equal(progress.adapterResultId, recovered.proof.exactIds.resultId);
  assert.equal((await cold.readProgress(session, { task, options: { terminalOnly: true } }, sender)).state, 'unknown');
  const differentOwner = { ...sender, device: { id: 'different-fixture-owner' } };
  assert.equal((await cold.readProgress({ ...session, deviceId: differentOwner.device.id }, { task }, differentOwner)).state, 'unknown');
  const foreignTask = { ...task, task_id: randomUUID() };
  assert.equal((await cold.readProgress(session, { task: foreignTask }, sender)).state, 'unknown');
  const receiptDirectory = path.join(root, 'receipts-' + id);
  const [filename] = await fs.readdir(receiptDirectory);
  const receipt = await fs.readFile(path.join(receiptDirectory, filename), 'utf8');
  assert(!receipt.includes(args.message) && !receipt.includes('Fixture reply'));
  assert.equal(calls.filter(([action]) => action === 'query').length, 1);
  assert(messages.has(id));
  messages.delete(id);
  await assert.rejects(cold.send(session, args, tracked), { code: 'claude_original_submission_exists' });
  assert.equal(calls.filter(([action]) => action === 'query').length, 1);
});

test('Claude refuses an ambiguous launcher failure even with an unsupported-option diagnostic', async () => {
  const script = path.join(root, 'launcher-policy-denied');
  await fs.writeFile(script, '#!/bin/sh\nprintf "%s\\n" "error: unknown option \'--json\'" "policy: access denied" >&2\nexit 1\n',
    { mode: 0o700 });
  assert.deepEqual(await readClaudeAgents(script, project), { state: 'unknown' });
});

test('Claude validates the selected profile before SDK readers and exact submission', async () => {
  const { state, calls, session } = harness();
  const previous = process.env.CLAUDE_CONFIG_DIR;
  const profile = await fs.mkdtemp(path.join(root, 'restricted-profile-'));
  const sessions = path.join(profile, 'sessions');
  await fs.mkdir(sessions, { mode: 0o700 });
  try {
    for (const [selection, code] of [['relative-profile', 'claude_profile_path_invalid'],
      [profile, 'claude_profile_unavailable']]) {
      process.env.CLAUDE_CONFIG_DIR = selection;
      // Admission follows actual OS access, including a changed profile in a warm process.
      if (selection === profile) await fs.chmod(sessions, 0o000);
      await assert.rejects(state.list(project), { code });
      await assert.rejects(state.info(session), { code });
      await assert.rejects(state.history(session), { code });
      await assert.rejects(state.start(session, { created: true }), { code });
      assert.deepEqual(calls, []);
    }
    await fs.chmod(sessions, 0o700);
    await state.history(session);
    assert.equal(calls.filter(([action]) => action === 'read').length, 1);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    await fs.chmod(sessions, 0o700);
  }
});

test('Claude list and read honor the requester ACL and do not read a denied transcript', async () => {
  const { state, rows, id, calls } = harness()
  const adapter = checked(state);;
  rows.set(id, { sessionId: id, cwd: project, lastModified: 1, fileSize: 20 });
  const device = { id: 'offline-different-owner' };
  const blocked = { device, auth: { scope: 'ra:read', allowSession: row => row.threadId !== id } };
  assert.equal((await adapter.listSessions(blocked, {})).sessions.length, 0);
  await assert.rejects(adapter.readSession({ ...ref(id), deviceId: device.id }, {}, blocked),
    { code: 'native_project_context_mismatch' });
  assert(calls.every(([kind]) => kind !== 'read'));
});

test('the Claude edit opt-in covers ordinary project files only', async () => {
  const filename = path.join(project, 'ra-new-edit.txt');
  assert.equal(await ordinaryProjectEdit(project, 'Write', { file_path: filename }), true);
  assert.equal(await ordinaryProjectEdit(project, 'Edit', { file_path: filename }), false);
  await fs.writeFile(filename, 'fixture');
  assert.equal(await ordinaryProjectEdit(project, 'Edit', { file_path: filename }), true);
  assert.equal(await ordinaryProjectEdit(project, 'Bash', { file_path: filename }), false);
  assert.equal(await ordinaryProjectEdit(project, 'Write', { file_path: filename }, { defaultToNo: true }), false);
  assert.equal(await ordinaryProjectEdit(project, 'Write', { file_path: path.join(project, '.claude', 'settings.json') }), false);
  assert.equal(await ordinaryProjectEdit(project, 'Write', { file_path: path.join(foreign, 'write.txt') }), false);
  const symlink = path.join(project, 'ra-outside-link');
  await fs.symlink(foreign, symlink, 'dir');
  assert.equal(await ordinaryProjectEdit(project, 'Write', { file_path: path.join(symlink, 'write.txt') }), false);
  const hardlink = path.join(foreign, 'ra-hardlink-target');
  await fs.link(filename, hardlink);
  assert.equal(await ordinaryProjectEdit(project, 'Edit', { file_path: filename }), false);
});
