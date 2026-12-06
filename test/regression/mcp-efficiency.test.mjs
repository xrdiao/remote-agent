import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { addDevice, DATA_DIR } from '../../lib/auth.mjs';
import { dispatchCompact } from '../../server/integrations/ra-mcp/compact.mjs';
import { unknownArchivePath } from '../../lib/task-retention.mjs';
import { buildFilePreview } from '../../server/file-preview.mjs';
import { ROUTES } from '../../server/routes.mjs';
import { terminalService } from '../../server/terminal-service.mjs';

const home = os.homedir();
assert.equal(home, process.env.RA_MCP_TEST_ROOT);
assert(path.basename(home).startsWith('.test-'));
const cwd = fs.mkdtempSync(path.join(home, 'efficiency-'));
const dir = path.basename(cwd);
const publicKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
const { device } = addDevice('MCP efficiency fixture', { publicKey });

function write(file, contents) {
  const target = path.join(cwd, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
  return dir + '/' + file;
}

async function rpc(side, action, params, scope = 'ra:read ra:control') {
  const packet = await dispatchCompact({ device, scope, client: 'mcp-efficiency' }, 'ra_' + side, { action, params });
  return { error: !!packet.isError, result: JSON.parse(packet.content[0].text) };
}

async function good(...args) {
  const { error, result } = await rpc(...args);
  assert(!error, JSON.stringify(result));
  return result;
}

test('read_file retains legacy metadata and slices inclusive lines with a UTF-8 byte cap', async () => {
  const file = write('lines.txt', 'first\r\n甲乙\r\nlast');
  const full = await good('read', 'read_file', { path: file });
  assert.equal(full.text, 'first\r\n甲乙\r\nlast');
  assert.equal(full.total_lines, 3);
  assert.equal(full.truncated, false);
  assert.equal(full.editable, true);
  const slice = await good('read', 'read_file', { path: file, start_line: 2, end_line: 2, max_bytes: 5 });
  assert.equal(slice.text, '甲');
  assert.equal(slice.total_lines, 3);
  assert.equal(slice.truncated, true);
  assert.equal(slice.editable, false);
  assert.equal(slice.sha256, full.sha256);
  assert.equal(slice.size, full.size);
  assert.equal((await good('read', 'read_file', { path: file, start_line: 4 })).text, '');
  assert.equal((await rpc('read', 'read_file', { path: file, start_line: 3, end_line: 2 })).result.error, 'invalid_end_line');
  const big = write('big.txt', 'x'.repeat(300000) + '\nlast\n');
  assert.equal((await rpc('read', 'read_file', { path: big })).result.error, 'file_too_large');
  const last = await good('read', 'read_file', { path: big, start_line: 2, end_line: 2 });
  assert.equal(last.text, 'last\n');
  assert.equal(last.total_lines, 2);
  assert.equal(last.editable, false);
});

test('grep_files applies regex, glob and match caps without traversing forbidden paths or links', { skip: process.platform === 'win32' }, async () => {
  write('grep/nested/search.js', 'skip\nneedle.+\nneedle123\n');
  write('grep/notes.md', 'needle.+\n');
  write('grep/.git/hidden.js', 'needle.+\n');
  write('grep/node_modules/hidden.js', 'needle.+\n');
  write('grep/blob.js', Buffer.from([0, 255, 78]));
  write('outside.js', 'needle.+\n');
  fs.symlinkSync('../outside.js', path.join(cwd, 'grep', 'linked.js'));
  fs.linkSync(path.join(cwd, 'outside.js'), path.join(cwd, 'grep', 'hardlinked.js'));
  fs.symlinkSync('nested', path.join(cwd, 'grep', 'linked-dir'));
  const base = { path: dir + '/grep', pattern: 'needle.+' };
  const literal = await good('read', 'grep_files', { ...base, glob: '**/*.js' });
  assert.deepEqual(literal.matches, [{ file: dir + '/grep/nested/search.js', line: 2, text: 'needle.+' }]);
  const regex = await good('read', 'grep_files', { ...base, regex: true, glob: '*.js', max_matches: 1 });
  assert.deepEqual(regex.matches, literal.matches);
  assert.equal(regex.truncated, true);
  for (const invalid of ['../', dir + '/grep/../', dir + '/grep/linked-dir', dir + '/grep/.git'])
    assert((await rpc('read', 'grep_files', { ...base, path: invalid })).error, invalid);
  assert.equal((await rpc('read', 'grep_files', { ...base, regex: true, pattern: '(' })).result.error, 'invalid_pattern');
  write('grep/slow.txt', 'a'.repeat(10000) + '!');
  assert.equal((await rpc('read', 'grep_files', { ...base, regex: true, pattern: '(a+)+$', glob: 'slow.txt' })).result.error, 'grep_regex_timeout');
});

test('run_command isolates stdout and stderr, preserves exit code, and never replays the same request', { skip: process.platform === 'win32' }, async () => {
  const args = { cwd: dir, command: "printf 'one\\n'; printf 'error\\n' >&2; printf x >> marker; exit 7", client_request_id: 'short-once' };
  const first = await good('control', 'run_command', args);
  assert.deepEqual({ ...first.result, duration_ms: 0 }, { stdout: 'one\n', stderr: 'error\n', exit_code: 7,
    timed_out: false, duration_ms: 0, stdout_truncated: false, stderr_truncated: false });
  assert(first.result.duration_ms >= 0);
  const same = await good('control', 'run_command', args);
  assert.equal(same.operation_id, first.operation_id);
  assert.equal(fs.readFileSync(path.join(cwd, 'marker'), 'utf8'), 'x');
  assert.equal((await rpc('control', 'run_command', { ...args, command: 'exit 0' })).result.error, 'operation_id_conflict');
  assert.equal((await rpc('control', 'run_command', args, 'ra:read')).result.error, 'scope_required');
  assert.equal((await rpc('control', 'run_command', { cwd: '..', command: 'exit 0' })).result.error, 'invalid_terminal_directory');
});

test('run_command returns partial output and terminates the process group on timeout', { skip: process.platform === 'win32' }, async () => {
  const result = (await good('control', 'run_command', { cwd, timeout_ms: 250,
    command: "(sleep 1; printf late > after-timeout) & printf 'started'; wait" })).result;
  assert.equal(result.stdout, 'started');
  assert.equal(result.stderr, '');
  assert.equal(result.exit_code, null);
  assert.equal(result.timed_out, true);
  assert(result.duration_ms >= 200 && result.duration_ms < 2000);
  await new Promise(resolve => setTimeout(resolve, 900));
  assert(!fs.existsSync(path.join(cwd, 'after-timeout')));
});

test('read_terminal uses the original sequence and returns only new output with an optional tail', { skip: process.platform === 'win32' }, async t => {
  let data, exit;
  t.mock.method(terminalService, 'spawn', () => ({ pid: 4242, onData: fn => { data = fn; queueMicrotask(() => data('\x1b]777;RA;ready\x07')); },
    onExit: fn => { exit = fn; } }));
  const { result: { terminal_id } } = await good('control', 'open_terminal', { cwd });
  t.after(async () => {
    exit({ exitCode: 0 });
    await good('control', 'close_terminal', { terminal_id });
  });
  data('old\r\n');
  const first = await good('read', 'read_terminal', { terminal_id });
  assert.match(first.output, /old/);
  data('new\r\n');
  data('last\r\n');
  const delta = await good('read', 'read_terminal', { terminal_id, since_seq: first.seq });
  assert.equal(delta.output, 'new\r\nlast\r\n');
  assert.equal(delta.truncated, false);
  assert.equal((await good('read', 'read_terminal', { terminal_id, since_seq: delta.seq })).output, '');
  const tail = await good('read', 'read_terminal', { terminal_id, since_seq: first.seq, tail_lines: 1 });
  assert.equal(tail.output, 'last\r\n');
  assert.equal(tail.truncated, true);
  assert.equal((await rpc('read', 'read_terminal', { terminal_id, since_seq: delta.seq + 1 })).result.error, 'invalid_since_seq');
  assert.match((await good('read', 'read_terminal', { terminal_id, tail_lines: 2 })).output, /last/);
  for (let i = 0; i < 260; i++) data(`line ${i}\r\n`);
  const expired = await good('read', 'read_terminal', { terminal_id, since_seq: delta.seq });
  assert.equal(expired.truncated, true);
  assert(!expired.output.startsWith('line 0\r\n'));
  assert(expired.output.endsWith('line 259\r\n'));
});

test('grep searches UTF-8 beyond 256 KiB and reports complete or partial absence', async () => {
  const large = write('wide/search.txt', '中'.repeat(100000) + '\nlate-match\n');
  const query = { path: dir + '/wide', pattern: 'late-match' };
  const found = await good('read', 'grep_files', query);
  assert.deepEqual(found.matches, [{ file: large, line: 2, text: 'late-match' }]);
  assert.equal(found.complete, true);
  const blank = await good('read', 'grep_files', { ...query, pattern: 'absent' });
  assert.deepEqual(blank.matches, []);
  assert.equal(blank.complete, true);
  const oversized = write('wide/oversized.txt', 'a'.repeat(found.file_max_bytes + 5));
  const partial = await good('read', 'grep_files', { ...query, pattern: 'absent' });
  assert.deepEqual(partial.matches, []);
  assert.equal(partial.complete, false);
  assert.equal(partial.truncated, true);
  assert.equal(partial.skipped_count, 1);
  assert.deepEqual(partial.skipped, [{ file: oversized, reason: 'file_too_large' }]);
  assert.deepEqual(partial.budget_reached, ['file_bytes']);
  const bounded = await good('read', 'grep_files', { ...query, glob: 'search.txt', pattern: 'late', max_matches: 1 });
  assert.equal(bounded.complete, true, 'exactly one result at the end is complete');
});

test('MCP and PWA share file versions and stale PWA saves keep the newer content', async () => {
  const file = write('edit.txt', 'opened in browser\n'), target = path.join(home, file);
  const preview = await buildFilePreview({ path: target }, device.id, () => 'dark-plus');
  assert.equal(preview.editable, true);
  const fromMcp = await good('read', 'read_file', { path: file });
  assert.equal(preview.sha256, fromMcp.sha256);
  const mcp = await good('control', 'save_file', { path: file, content: 'new from MCP\n',
    expected_sha256: fromMcp.sha256, client_request_id: 'fixture-save-version-one' });
  const packets = [], ui = { emit: packet => packets.push(packet) }, route = ROUTES.saveComputerFile;
  const submit = async message => {
    try { await route.fastRun(ui, message); } catch (error) { route.fail(ui, message, error); }
    return packets.at(-1);
  };
  const stale = await submit({ path: target, text: 'browser draft', expected_sha256: preview.sha256, requestId: 1 });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'file_version_conflict');
  assert.equal(fs.readFileSync(target, 'utf8'), 'new from MCP\n');
  const latest = await buildFilePreview({ path: target }, device.id, () => 'dark-plus');
  assert.equal(mcp.state, 'SUCCEEDED');
  assert.equal(mcp.result.sha256, latest.sha256);
  const fresh = await submit({ path: target, text: 'browser saved', expected_sha256: latest.sha256, requestId: 2 });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.sha256, (await good('read', 'read_file', { path: file })).sha256);
  assert.equal((await submit({ path: target, text: 'missing version', requestId: 3 })).code, 'file_version_required');
  assert.equal(fs.readFileSync(target, 'utf8'), 'browser saved');
});


test('conditional file reads keep range semantics and still authorize and read the file', async () => {
  const file = write('conditional.txt', 'one\n二三\nlast\n');
  const args = { path: file, start_line: 2, end_line: 2, max_bytes: 4 };
  const first = await good('read', 'read_file', args);
  assert.equal(first.text, '二');
  assert.equal(first.truncated, true);
  const unchanged = await good('read', 'read_file', { ...args, if_sha256: first.sha256 });
  assert.deepEqual(unchanged, { path: file, sha256: first.sha256, size: first.size, unchanged: true });
  assert.equal((await rpc('read', 'read_file', { ...args, if_sha256: 'invalid' })).result.error, 'invalid_if_sha256');
  assert.equal((await rpc('read', 'read_file', { path: '../conditional.txt', if_sha256: first.sha256 })).error, true);
  assert.equal((await rpc('read', 'read_file', { ...args, if_sha256: first.sha256 }, 'ra:metadata')).result.error, 'scope_required');
  write('conditional.txt', 'one\n改动\nlast\n');
  const changed = await good('read', 'read_file', { ...args, if_sha256: first.sha256 });
  assert.equal(changed.text, '改');
  assert.equal(changed.truncated, true);
  assert.notEqual(changed.sha256, first.sha256);
  fs.unlinkSync(path.join(cwd, 'conditional.txt'));
  assert.equal((await rpc('read', 'read_file', { ...args, if_sha256: changed.sha256 })).result.error, 'path_not_found');
});

test('task summary and capacity reuse the ledger and keep owner, paging and native evidence boundaries', async () => {
  const ledger = path.join(DATA_DIR, 'ra-mcp-tasks-v1');
  fs.mkdirSync(ledger, { recursive: true });
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  const id = n => 'decaf001-0000-4000-8000-' + String(n).padStart(12, '0');
  const owner = addDevice('Other task owner', { publicKey }).device;
  const task = (n, state, fields = {}) => ({ task_id: id(n), project: cwd, project_scope: cwd, app: 'codex',
    device: device.id, state, prompt: 'private prompt preview', created: n, updated: n + 10, ...fields });
  const store = (row, archived = false) => {
    const file = archived ? unknownArchivePath(ledger, row.task_id) : path.join(ledger, row.task_id + '.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(row));
    return file;
  };
  const output = '成'.repeat(16000);
  const queued = store(task(1, 'QUEUED', { progress: 'retained progress', operation_id: id(11) }));
  const finished = store(task(2, 'COMPLETED', { output }));
  store(task(3, 'UNKNOWN', { device: owner.id, output }));
  store(task(4, 'UNKNOWN', { output: 'archived output' }), true);
  const before = fs.readFileSync(queued, 'utf8');
  const summary = await good('read', 'list_tasks', { project_path: cwd, app: 'codex', view: 'summary', limit: 1, include_capacity: true });
  assert.equal(summary.tasks[0].task_id, id(1));
  assert.equal(summary.tasks[0].next_action, 'start_task');
  assert.equal(summary.tasks[0].operation_id, id(11));
  for (const field of ['progress', 'output', 'prompt_preview', 'prompt_sha256'])
    assert(!Object.hasOwn(summary.tasks[0], field), field);
  assert.equal(summary.active, 1);
  assert.equal(summary.matched, 2);
  assert.equal(summary.fresh, false);
  assert.equal(summary.state_source, 'task_ledger');
  assert.equal(summary.capacity[0].app, 'codex');
  assert(Number.isFinite(summary.capacity[0].observed_at));
  assert(!Object.hasOwn(summary.capacity[0], 'holders'));
  const detail = await good('read', 'list_tasks', { project_path: cwd, app: 'codex', limit: 1, cursor: summary.next_cursor });
  assert.equal(detail.tasks[0].task_id, id(2));
  assert.equal(detail.tasks[0].output, output);
  assert.equal(detail.next_cursor, null);
  assert.equal(fs.readFileSync(queued, 'utf8'), before);

  const full = await good('read', 'read_task_output', { task_id: id(2) });
  assert.equal(full.output, output);
  assert.equal(full.output_at_limit, true);
  assert.equal(full.stored_char_limit, 16000);
  const conditional = { task_id: id(2), if_version: full.version };
  const unchanged = await good('read', 'read_task_output', conditional);
  assert.equal(unchanged.unchanged, true);
  assert(!Object.hasOwn(unchanged, 'output'));
  assert(!Object.hasOwn(unchanged, 'progress'));
  const initial = JSON.parse(fs.readFileSync(finished, 'utf8'));
  store({ ...initial, updated: initial.updated + 99 });
  const updated = await good('read', 'read_task_output', conditional);
  assert.equal(updated.unchanged, true);
  assert.equal(updated.updated, initial.updated + 99);
  store({ ...initial, output: 'new proof', updated: initial.updated + 99 });
  const changed = await good('read', 'read_task_output', conditional);
  assert.equal(changed.output, 'new proof');
  assert.notEqual(changed.version, full.version);
  assert.equal((await rpc('read', 'read_task_output', { task_id: id(3), if_version: full.version })).result.error, 'task_not_found');
  assert.equal((await rpc('read', 'read_task_output', { task_id: id(2), if_version: 'x' })).result.error, 'invalid_if_version');
  const archived = await good('read', 'read_task_output', { task_id: id(4) });
  assert.equal(archived.archived, true);
  assert.equal(archived.state_source, 'task_archive');
  assert.equal(archived.next_action, 'review_archived_task');
  assert.equal(archived.output, 'archived output');

  const results = await good('control', 'cancel_task', { task_id: id(1), client_request_id: 'conditional-read-fixture-cancel' });
  assert.equal(results.state, 'CANCELLED');
  const stale = await rpc('read', 'list_tasks', { project_path: cwd, app: 'codex', limit: 1, cursor: summary.next_cursor });
  assert.equal(stale.result.error, 'task_cursor_stale');
});
