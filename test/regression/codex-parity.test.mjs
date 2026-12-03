import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

assert(path.basename(homedir()).startsWith('.test-'));
const load = name => import(pathToFileURL(path.join(process.env.CANDIDATE, 'server/drivers/codex/app-server', name)).href);
const { codexBinary, CodexClient } = await load('client.mjs');
const { CodexState } = await load('state.mjs');

test('explicit CODEX_BIN keeps precedence, access mode and original spawn errors', async () => {
  const executable = path.join(homedir(), 'explicit-executable');
  const plain = path.join(homedir(), 'explicit-plain');
  const directory = path.join(homedir(), 'explicit-directory');
  await writeFile(executable, '', { mode: 0o700 });
  await writeFile(plain, '', { mode: 0o600 });
  await mkdir(directory);
  process.env.VSCODE_EXTENSIONS = path.join(homedir(), 'unavailable');
  try {
    for (const file of [executable, plain, directory]) {
      process.env.CODEX_BIN = file;
      assert.equal(await codexBinary(), file);
    }
    for (const file of [plain, directory]) {
      process.env.CODEX_BIN = file;
      await assert.rejects(new CodexClient().connect(), error =>
        error.code === 'CODEX_RPC_DISCONNECTED' && error.cause?.code === 'EACCES' && error.cause?.path === file);
    }
    const missing = path.join(homedir(), 'explicit-missing');
    process.env.CODEX_BIN = missing;
    await assert.rejects(codexBinary(), { code: 'ENOENT', path: missing, syscall: 'access' });
  } finally {
    delete process.env.CODEX_BIN;
    delete process.env.VSCODE_EXTENSIONS;
  }
});

test('official extension discovery sorts versions numerically and retains original access errors', async () => {
  const root = path.join(homedir(), '.vscode', 'extensions');
  const platform = { linux: 'linux', darwin: 'darwin', win32: 'windows' }[process.platform];
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  const relative = path.join('bin', platform + '-' + arch, process.platform === 'win32' ? 'codex.exe' : 'codex');
  const candidate = version => path.join(root, 'openai.chatgpt-' + version, relative);
  const v2 = candidate('2'), v10 = candidate('10');
  await mkdir(path.dirname(v2), { recursive: true });
  await mkdir(path.dirname(v10), { recursive: true });
  await mkdir(path.join(root, 'openai.chatgpt-11'));
  await writeFile(v2, '', { mode: 0o700 });
  await writeFile(v10, '', { mode: 0o600 });
  assert.equal(await codexBinary(), v10);
  await mkdir(path.dirname(candidate('12')), { recursive: true });
  await mkdir(candidate('12'));
  assert.equal(await codexBinary(), candidate('12'));
  await writeFile(path.join(root, 'openai.chatgpt-13'), '');
  await assert.rejects(codexBinary(), { code: 'ENOTDIR', syscall: 'access', path: candidate('13') });

  const other = path.join(homedir(), 'other-extensions');
  process.env.VSCODE_EXTENSIONS = other;
  try {
    await assert.rejects(codexBinary(), { code: 'ENOENT', syscall: 'scandir', path: other });
    await mkdir(path.join(other, 'different-vendor.codex', path.dirname(relative)), { recursive: true });
    await writeFile(path.join(other, 'different-vendor.codex', relative), '', { mode: 0o700 });
    await assert.rejects(codexBinary(), { message: '未找到 Codex 后台程序，请安装 Codex 扩展或配置 CODEX_BIN' });
  } finally {
    delete process.env.VSCODE_EXTENSIONS;
  }
});

test('catalogue refresh reuses the 5s cache, 3s pages and 8s scan, with immediate retry', async t => {
  let now = 100_000;
  const deadlines = [], calls = [];
  const nativeTimeout = AbortSignal.timeout;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(AbortSignal, 'timeout', ms => {
    deadlines.push(ms);
    return nativeTimeout(ms);
  });

  const client = Object.assign(new EventEmitter(), { ready: true, generation: 1, async connect() {} });
  const state = new CodexState({ client, file: null });
  const row = { id: 'active', cwd: homedir(), name: 'Original' };
  let failLater = false;
  client.request = async (method, args, options) => {
    assert.equal(method, 'thread/list');
    assert.equal(args.useStateDbOnly, false);
    assert.equal(options.timeout, 3000);
    calls.push([args.archived, args.cursor]);
    if (args.archived) return { data: [{ ...row, id: 'archived' }] };
    if (!args.cursor) return { data: [row], nextCursor: 'later' };
    if (failLater) throw Error('later page failed');
    return { data: [row] };
  };

  await state.refreshDirectory();
  const scan = [[false, undefined], [true, undefined], [false, 'later']];
  assert.deepEqual(calls, scan);
  assert.deepEqual([...state.records.keys()], ['active']);
  assert.deepEqual([...state.archivedThreads], ['archived']);
  now += 4999;
  await state.refreshDirectory();
  assert.deepEqual(calls, scan);

  now++;
  failLater = true;
  await assert.rejects(state.refreshDirectory(), /later page failed/);
  assert.equal(state.records.get(row.id).title, 'Original');
  row.name = 'Retried';
  failLater = false;
  await state.refreshDirectory();
  assert.deepEqual(calls, [...scan, ...scan, ...scan]);
  assert.deepEqual(deadlines, [8000, 8000, 8000]);
  assert.equal(state.records.get(row.id).title, 'Retried');
});
