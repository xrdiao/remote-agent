import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const [candidate, readerEntry, foreignDirectory] = process.argv.slice(2);
const home = homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
assert(path.basename(home).startsWith('.test-'));
assert.equal(process.platform, 'linux');
assert.notEqual(process.getuid(), 0);

const load = name => import(pathToFileURL(path.join(candidate, 'server/drivers/claude', name)));
const { claudeProfileReason, createSdkLoader } = await load('sdk.mjs');
const { ClaudeState } = await load('state.mjs');
const loadSdk = createSdkLoader(() => pathToFileURL(readerEntry).href);
assert.equal((await loadSdk()).version, '0.3.334');

const project = path.join(home, 'workspace');
const other = path.join(home, 'other-workspace');
const root = path.join(home, 'custom profile');
const sessions = path.join(root, 'sessions');
const projects = path.join(root, 'projects');
const projectData = path.join(projects, project.replace(/[^a-zA-Z0-9-]/g, '-'));
const threadId = randomUUID();
const transcript = path.join(projectData, threadId + '.jsonl');
const prompt = 'lihe profile fixture';
for (const directory of [project, other, projectData]) await fs.mkdir(directory, { recursive: true });
await fs.writeFile(transcript, JSON.stringify({
  type: 'user', uuid: randomUUID(), parentUuid: null, isSidechain: false, sessionId: threadId,
  cwd: project, version: '2.1.334', timestamp: new Date().toISOString(), message: { role: 'user', content: prompt },
}) + '\n');
await fs.symlink(foreignDirectory, sessions, 'dir');
assert.notEqual((await fs.stat(sessions)).uid, process.geteuid());

const state = new ClaudeState({ loadSdk, readAgents: async () => ({ state: 'unknown' }) });
const ref = { app: 'claude', transportId: 'claude:agent-sdk', deviceId: 'offline-fixture',
  threadId, projectPath: project };

test('absolute custom profile with an OS-readable directory under a different UID can read its native session', async () => {
  const link = path.join(home, 'profile-link');
  await fs.symlink(root, link, 'dir');
  process.env.CLAUDE_CONFIG_DIR = link;
  await fs.chmod(root, 0o100);
  try {
    assert.equal(await claudeProfileReason(), undefined);
    assert.deepEqual((await state.list(project)).map(row => row.sessionId), [threadId]);
    assert.equal((await state.info(ref)).cwd, project);
    assert((await state.history(ref)).some(row => row.message.content === prompt));
    assert.deepEqual(await state.list(other), []);
    await assert.rejects(state.info({ ...ref, projectPath: other }), { code: 'native_session_missing' });
  } finally {
    await fs.chmod(root, 0o700);
  }
});

test('relative, empty and non-directory profile selections fail before native reads', async () => {
  for (const selection of ['', 'relative-profile']) {
    process.env.CLAUDE_CONFIG_DIR = selection;
    await assert.rejects(state.list(project), { code: 'claude_profile_path_invalid' });
  }
  process.env.CLAUDE_CONFIG_DIR = transcript;
  await assert.rejects(state.list(project), { code: 'claude_profile_unavailable' });
});

test('existing directories require native read and search permission', async () => {
  process.env.CLAUDE_CONFIG_DIR = root;
  await fs.unlink(sessions);
  const privateSessions = path.join(home, 'restricted sessions');
  await fs.mkdir(privateSessions);
  await fs.symlink(privateSessions, sessions, 'dir');
  for (const directory of [root, projects, privateSessions]) {
    try {
      const deniedModes = directory === root ? [0o400] : [0o100, 0o400];
      for (const mode of deniedModes) {
        await fs.chmod(directory, mode);
        assert.equal(await claudeProfileReason(), 'claude_profile_unavailable');
      }
    } finally {
      await fs.chmod(directory, 0o700);
    }
  }
});

test('SDK still cannot read an OS-denied transcript inside an admitted profile', async () => {
  process.env.CLAUDE_CONFIG_DIR = root;
  await fs.chmod(transcript, 0);
  try {
    await assert.rejects(fs.readFile(transcript), { code: 'EACCES' });
    assert.equal(await claudeProfileReason(), undefined);
    assert.deepEqual(await state.history(ref), []);
  } finally {
    await fs.chmod(transcript, 0o600);
  }
});

test('an absent profile and absent native subdirectories receive no RA-created fallback', async () => {
  const absent = path.join(home, 'not-created', 'new-profile');
  const empty = path.join(home, 'empty-profile');
  await fs.mkdir(empty);
  process.env.CLAUDE_CONFIG_DIR = absent;
  assert.equal(await claudeProfileReason(), undefined);
  await assert.rejects(fs.lstat(path.dirname(absent)), { code: 'ENOENT' });
  process.env.CLAUDE_CONFIG_DIR = empty;
  assert.equal(await claudeProfileReason(), undefined);
  assert.deepEqual(await fs.readdir(empty), []);
});
