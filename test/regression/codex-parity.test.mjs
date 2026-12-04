import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

assert(path.basename(homedir()).startsWith('.test-'));
const load = name => import(pathToFileURL(path.join(process.env.CANDIDATE, 'server/drivers/codex/app-server', name)).href);
const { codexBinary, CodexClient } = await load('client.mjs');
const { CodexState } = await load('state.mjs');

test('explicit CODEX_BIN validates launch safety and never starts an invalid or missing file', async () => {
  const executable = path.join(homedir(), 'explicit-executable');
  const plain = path.join(homedir(), 'explicit-plain');
  const directory = path.join(homedir(), 'explicit-directory');
  await writeFile(executable, '', { mode: 0o700 });
  await writeFile(plain, '', { mode: 0o600 });
  await mkdir(directory);
  process.env.VSCODE_EXTENSIONS = path.join(homedir(), 'unavailable');
  const miss = path.join(homedir(), 'explicit-missing');
  try {
    process.env.CODEX_BIN = executable;
    assert.equal(await codexBinary(), executable);
    const cases = [['relative-codex', 'EINVAL'], ['', 'EINVAL'], [plain, 'EACCES'], [directory, 'EACCES'], [miss, 'ENOENT']];
    for (const [file, code] of cases) {
      process.env.CODEX_BIN = file;
      await assert.rejects(codexBinary(), { code, path: file, message: /CODEX_BIN/ });
      const spawnProcess = () => assert.fail('invalid override must not start any binary');
      await assert.rejects(new CodexClient({ spawnProcess }).connect(), { code });
      const socket = path.join(homedir(), 'should-not-create', 'codex.sock');
      await assert.rejects(new CodexClient({ socket, spawnProcess }).connect(), { code });
    }
  } finally {
    delete process.env.CODEX_BIN;
    delete process.env.VSCODE_EXTENSIONS;
  }
});

test('official extension discovery still sorts versions and skips unusable programs', async () => {
  const root = path.join(homedir(), '.vscode', 'extensions');
  const platform = { linux: 'linux', darwin: 'darwin', win32: 'windows' }[process.platform];
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  const relative = path.join('bin', platform + '-' + arch, process.platform === 'win32' ? 'codex.exe' : 'codex');
  const candidate = version => path.join(root, 'openai.chatgpt-' + version, relative);
  const v2 = candidate('2'), v10 = candidate('10'), v9 = candidate('9');
  await mkdir(path.dirname(v2), { recursive: true });
  await mkdir(path.dirname(v10), { recursive: true });
  await mkdir(path.dirname(v9), { recursive: true });
  await mkdir(path.join(root, 'openai.chatgpt-11'));
  await writeFile(v2, '', { mode: 0o700 });
  await writeFile(v9, '', { mode: 0o700 });
  await writeFile(v10, '', { mode: 0o600 });
  const options = { env: {}, home: homedir() };
  assert.equal(await codexBinary(options), v9);
  await chmod(v10, 0o700);
  assert.equal(await codexBinary(options), v10);
  await mkdir(candidate('12'), { recursive: true });
  assert.equal(await codexBinary(options), v10);
  await writeFile(path.join(root, 'openai.chatgpt-13'), '');
  await assert.rejects(codexBinary(options), { code: 'ENOTDIR', syscall: 'access', path: candidate('13') });

  const other = path.join(homedir(), 'other-extensions');
  options.env.VSCODE_EXTENSIONS = other;
  await assert.rejects(codexBinary(options), { code: 'ENOENT', syscall: 'scandir', path: other });
  await mkdir(path.join(other, 'different-vendor.codex', path.dirname(relative)), { recursive: true });
  await writeFile(path.join(other, 'different-vendor.codex', relative), '', { mode: 0o700 });
  await assert.rejects(codexBinary(options), /未找到 Codex 后台程序/);
});

test('an unconfigured Codex resolves an executable from PATH or the current user bin', async () => {
  const root = await mkdtemp(path.join(homedir(), 'codex-discovery-'));
  const bin = path.join(root, 'custom-bin'), user = path.join(root, '.local', 'bin');
  await mkdir(bin);
  await mkdir(user, { recursive: true });
  const command = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const discovered = path.join(bin, command), perUser = path.join(user, command);
  await writeFile(perUser, '', { mode: 0o700 });
  await writeFile(discovered, '', { mode: 0o700 });
  const env = { PATH: bin, VSCODE_EXTENSIONS: path.join(root, 'unused') };
  assert.equal(await codexBinary({ env, home: root }), discovered);
  assert.equal(await codexBinary({ env: { ...env, PATH: '' }, home: root }), perUser);
});

test('Codex reports protection only for an App Server it launches from a validated override', async t => {
  const { PassThrough } = await import('node:stream');
  const choice = path.join(homedir(), 'known-codex-launcher');
  await writeFile(choice, '', { mode: 0o700 });
  const spawnProcess = t.mock.fn(() => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { child.emit('exit', 0); } });
    child.stdin.on('data', line => {
      const { id, method } = JSON.parse(String(line));
      if (method === 'initialize') queueMicrotask(() => child.stdout.write(JSON.stringify({ id, result: {} }) + '\n'));
    });
    return child;
  });
  process.env.CODEX_BIN = choice;
  const client = new CodexClient({ spawnProcess });
  try {
    await client.connect();
    assert.equal(client.protected, true);
    assert.equal(spawnProcess.mock.calls[0].arguments[0], choice);
  } finally { client.close(); delete process.env.CODEX_BIN; }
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
