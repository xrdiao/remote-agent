import { seedExistingLedger } from '../contract/sqlite-fixture.mjs';
import { toolPayload } from '../../lib/mcp-tool-result.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { addDevice, computerId, DATA_DIR } from '../../lib/auth.mjs';
import { dispatchCompact } from '../../server/integrations/ra-mcp/compact.mjs';
import { unknownArchivePath } from '../../server/core/retention-policy.mjs';
import { buildFilePreview } from '../../server/file-preview.mjs';
import { ROUTES } from '../../server/routes.mjs';
import { terminalService } from '../../server/terminal-service.mjs';
import { startRustExecutionCore } from '../../server/core/rust-runtime.mjs';
import { createRustMcpTaskPort } from '../../server/core/rust-mcp.mjs';
import { codexBackend } from '../../server/drivers/codex/app-server/state.mjs';
import { preflightCodexCreate } from '../../server/drivers/codex/task/task-settings.mjs';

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

async function rpc(side, action, params, scope = 'ra:read ra:control', taskPort) {
  if (side === 'control' && params.operation_id === undefined && params.client_request_id === undefined)
    params = { ...params, client_request_id: randomUUID() };
  const packet = await dispatchCompact({ device, scope, client: 'mcp-efficiency' }, 'ra_' + side, { action, params }, { taskPort });
  return { error: !!packet.isError, result: JSON.parse(packet.content[0].text) };
}

async function good(...args) {
  const { error, result } = await rpc(...args);
  assert(!error, JSON.stringify(result));
  return result;
}

async function bootCore(t, seed) {
  const directory = fs.mkdtempSync(path.join(home, 'efficiency-core-'));
  if (seed) seedExistingLedger(directory, seed);
  const core = await startRustExecutionCore(directory, { binary: process.env.RA_RUST_CORE_BIN,
    transport: 'stdio', capacity: 10, authorizeDispatch: authority => authority.device_id === device.id
      && authority.principal_id === 'mcp-efficiency' });
  t.after(() => core.close());
  return { ...core, fixtureDirectory: directory };
}

function coreRead(core, action, payload) {
  return core.request(action, { ...payload, mcp_v3: true,
    authority: { principal_id: 'mcp-efficiency', device_id: device.id,
      computer_id: computerId(), authorization_ref: 'mcp-oauth', action } });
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
  const absolute = await rpc('read', 'read_file', { path: path.join(cwd, 'lines.txt') });
  assert.equal(absolute.error, false);
  assert.equal(absolute.result.sha256, full.sha256);
  assert.equal(absolute.result.path, file);
  const outside = await rpc('read', 'read_file', { path: path.resolve(home, '..', 'outside.txt') });
  assert.equal(outside.result.error, 'workspace_escape');
  assert.match(outside.result.hint, /root returned by list_devices/);
});

test('grep_files applies regex, glob and match caps without traversing forbidden paths or links', { skip: process.platform === 'win32' }, async () => {
  write('grep/nested/search.js', 'skip\nneedle.+\nneedle123\n');
  write('grep/notes.md', 'needle.+\n');
  write('grep/.hidden.md', 'needle.+\n');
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
  const suffix = await good('read', 'grep_files', { ...base, glob: '*.md' });
  assert.deepEqual(suffix.matches, [{ file: dir + '/grep/notes.md', line: 1, text: 'needle.+' }]);
  for (const invalid of ['../', dir + '/grep/../', dir + '/grep/linked-dir', dir + '/grep/.git'])
    assert((await rpc('read', 'grep_files', { ...base, path: invalid })).error, invalid);
  assert.equal((await rpc('read', 'grep_files', { ...base, regex: true, pattern: '(' })).result.error, 'invalid_pattern');
  write('grep/slow.txt', 'a'.repeat(10000) + '!');
  assert.equal((await rpc('read', 'grep_files', { ...base, regex: true, pattern: '(a+)+$', glob: 'slow.txt' })).result.error, 'grep_regex_timeout');
});

test('grep ignores build trees and binary candidates before reading and can prune custom globs', async () => {
  const file = write('noise/docs/how.md', 'unique_marker\n');
  write('noise/docs/generated.md', 'unique_marker\n');
  write('noise/vendor/notes.md', 'unique_marker\n');
  for (const name of ['target', 'dist', 'build', '_shots', 'node_modules'])
    write('noise/' + name + '/nested/notes.md', 'unique_marker\n');
  write('noise/docs/artifact.o', 'unique_marker\n');
  write('noise/docs/artifact.bin', 'x'.repeat(1200000));
  const query = { path: dir + '/noise', pattern: 'unique_marker', glob: '**/*.md' };
  const sources = await good('read', 'grep_files', query);
  assert.equal(sources.complete, true);
  assert.equal(sources.matches.length, 3);
  const one = await good('read', 'grep_files', { ...query, glob: 'how.md', exclude_glob: 'vendor' });
  assert.equal(one.complete, true);
  assert.deepEqual(one.matches, [{ file, line: 1, text: 'unique_marker' }]);
  const withoutFilter = await good('read', 'grep_files', { path: query.path, pattern: query.pattern });
  assert.equal(withoutFilter.complete, true);
  assert.deepEqual(withoutFilter.matches.map(row => row.file).sort(), sources.matches.map(row => row.file).sort());
  const withoutVendor = await good('read', 'grep_files', { ...query, exclude_glob: 'vendor' });
  assert.equal(withoutVendor.matches.length, 2);
  assert(withoutVendor.matches.every(row => !row.file.includes('/vendor/')));
});

test('patch_file edits a large file once, keeps its encoding and permissions, and rejects stale or ambiguous matches', async () => {
  const prefix = '\ufeff' + '字'.repeat(100000) + '\r\n';
  const file = write('patch-large.txt', prefix + 'unique line\r\nbanana\r\nfinal\r\n');
  const target = path.join(home, file);
  if (process.platform !== 'win32') fs.chmodSync(target, 0o640);
  const { sha256 } = await good('read', 'read_file', { path: file, start_line: 2, end_line: 2 });
  const args = { path: file, old_text: 'unique line\r\n', new_text: '新内容\r\n',
    expected_sha256: sha256, client_request_id: 'patch-large-one' };
  const found = await good('control', 'patch_file', args);
  assert.equal(found.state, 'SUCCEEDED');
  const replay = await good('control', 'patch_file', args);
  assert.equal(replay.operation_id, found.operation_id);
  assert.equal(replay.result.sha256, found.result.sha256);
  assert.equal((await good('read', 'operation_status', { action: 'patch_file',
    client_request_id: args.client_request_id })).operation_id, found.operation_id);
  const { next_call, error } = (await rpc('control', 'patch_file', { ...args, client_request_id: 'patch-stale' })).result;
  assert.equal(error, 'expected_sha256_mismatch');
  assert.equal(next_call.arguments.params.path, file);
  const live = { path: file, new_text: '', expected_sha256: found.result.sha256 };
  assert.equal((await rpc('control', 'patch_file', { ...live, old_text: 'missing' })).result.error, 'patch_text_not_found');
  assert.equal((await rpc('control', 'patch_file', { ...live, old_text: 'ana' })).result.error, 'patch_text_ambiguous');
  assert.equal((await rpc('control', 'patch_file', { ...live, path: cwd + '/../../outside.txt', old_text: 'final' })).result.error, 'relative_path_required');
  assert.equal(fs.readFileSync(target, 'utf8'), prefix + '新内容\r\nbanana\r\nfinal\r\n');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(target).mode & 0o777, 0o640);
    const link = path.join(cwd, 'patch-link.txt');
    fs.symlinkSync(target, link);
    assert.equal((await rpc('control', 'patch_file', { ...live, path: link, old_text: 'final' })).result.error, 'symlink_or_invalid_path');
  }
  assert.equal((await good('control', 'patch_file', { ...live, old_text: 'final\r\n' })).state, 'SUCCEEDED');
  assert.equal(fs.readFileSync(target, 'utf8'), prefix + '新内容\r\nbanana\r\n');
});

test('run_command isolates stdout and stderr, preserves exit code, and never replays the same request', { skip: process.platform === 'win32' }, async () => {
  const args = { cwd: dir, command: "printf 'one\\n'; printf 'error\\n' >&2; printf x >> marker; exit 7", client_request_id: 'short-once' };
  const first = await good('control', 'run_command', args);
  assert.deepEqual({ ...first.result, duration_ms: 0 }, { stdout: 'one\n', stderr: 'error\n', exit_code: 7,
    tracking_scope: 'shell', shell_exit_observed: true, exit_signal: null, termination_reason: 'exit',
    timed_out: false, duration_ms: 0, stdout_truncated: false, stderr_truncated: false, process_state: 'failed' });
  assert(first.result.duration_ms >= 0);
  const same = await good('control', 'run_command', args);
  assert.equal(same.operation_id, first.operation_id);
  const selector = { action: 'run_command', client_request_id: args.client_request_id };
  const recovered = await good('read', 'operation_status', selector, 'ra:read');
  assert.equal(recovered.operation_id, first.operation_id);
  assert.deepEqual(recovered.result, first.result);
  assert.equal(recovered.result.exit_code, 7);
  const lookup = async (access, params) => toolPayload(await dispatchCompact(access, 'ra_read', { action: 'operation_status', params }));
  for (const access of [{ device, client: 'another-client' }, { device: addDevice('Other receipt owner', { publicKey }).device, client: 'mcp-efficiency' }]) {
    const different = await lookup({ ...access, scope: 'ra:read' }, selector);
    assert.equal(different.error, 'operation_not_found');
    assert.equal(different.state, 'UNKNOWN');
    assert.equal(different.operation_id, undefined);
  }
  const wrongAction = (await rpc('read', 'operation_status', { ...selector, action: 'open_terminal' })).result;
  assert.equal(wrongAction.error, 'operation_not_found');
  assert.equal((await rpc('read', 'operation_status', { ...selector, operation_id: first.operation_id })).result.error, 'invalid_receipt_reference');
  assert.equal(fs.readFileSync(path.join(cwd, 'marker'), 'utf8'), 'x');
  assert.equal((await rpc('control', 'run_command', { ...args, command: 'exit 0' })).result.error, 'operation_id_conflict');
  assert.equal((await rpc('control', 'run_command', args, 'ra:read')).result.error, 'scope_required');
  assert.equal((await rpc('control', 'run_command', { cwd: '..', command: 'exit 0' })).result.error, 'workspace_escape');
});

test('a globbed source hit past the line preview cap retains the match in a single search call', async () => {
  const file = write('minified.txt', `${'x'.repeat(850)}exportAuditValue42${'y'.repeat(600)}\n`);
  for (const query of [{ pattern: 'exportAuditValue42' }, { pattern: 'exportAuditValue[0-9]+', regex: true }]) {
    const result = await good('read', 'grep_files', { path: dir, glob: 'minified.txt', ...query });
    const [hit] = result.matches;
    assert.equal(hit.file, file);
    assert.equal(hit.line, 1);
    assert.equal(hit.match_column, 851);
    assert.equal(hit.text_truncated, true);
    const offset = hit.match_column - hit.text_start_column;
    assert.equal(hit.text.slice(offset, offset + 18), 'exportAuditValue42');
    assert(hit.text.length <= 512);
    assert.equal(result.complete, true);
  }
});

test('attention order brings waiting and running work past a page of old UNKNOWN tasks', async t => {
  const project = fs.mkdtempSync(path.join(home, 'attention-'));
  const id = n => 'acced001-0000-4000-8000-' + String(n).padStart(12, '0');
  const states = [...Array(5).fill('UNKNOWN'), 'RUNNING', 'WAITING', 'ACKNOWLEDGED', 'QUEUED', 'COMPLETED'];
  const core = await bootCore(t, ledger => states.forEach((state, n) => ledger.task({
    task_id: id(n), device: device.id, app: 'codex', state, created: n,
    project, project_scope: project, prompt: 'isolated fixture',
  })));
  const list = args => coreRead(core, 'list_tasks', args);
  const query = { limit: 3, app: 'codex', project_path: project };
  const ledger = await list(query);
  const attention = await list({ ...query, order: 'attention' });
  assert.deepEqual(ledger.tasks.map(row => row.state), ['UNKNOWN', 'UNKNOWN', 'UNKNOWN']);
  assert.deepEqual(attention.tasks.map(row => row.state), ['WAITING', 'RUNNING', 'ACKNOWLEDGED']);
  assert.equal(attention.active, ledger.active);
  assert.equal(attention.matched, ledger.matched);
  await assert.rejects(list({ ...query, cursor: attention.next_cursor }), { message: 'task_cursor_stale' });
  const second = await list({ ...query, order: 'attention', cursor: attention.next_cursor });
  assert.deepEqual(second.tasks.map(row => row.state), ['QUEUED', 'UNKNOWN', 'UNKNOWN']);
});

test('run_command returns partial output and terminates the process group on timeout', { skip: process.platform === 'win32' }, async () => {
  const result = (await good('control', 'run_command', { cwd, timeout_ms: 250,
    command: "(sleep 1; printf late > after-timeout) & printf 'started'; wait" })).result;
  assert.equal(result.stdout, 'started');
  assert.equal(result.stderr, '');
  assert.equal(result.exit_code, null);
  assert.equal(result.timed_out, true);
  assert.equal(result.timeout_ms, 250);
  assert.deepEqual(result.timeout_parameter, { name: 'timeout_ms', minimum: 1, maximum: 60000 });
  assert(result.duration_ms >= 200 && result.duration_ms < 2000);
  await new Promise(resolve => setTimeout(resolve, 900));
  assert(!fs.existsSync(path.join(cwd, 'after-timeout')));
});

test('run_command discovers the relay Node and home toolchain without a login PATH', { skip: process.platform === 'win32' }, async () => {
  const cargoBin = path.join(home, '.cargo', 'bin');
  fs.mkdirSync(cargoBin, { recursive: true });
  fs.writeFileSync(path.join(cargoBin, 'ra-test-toolchain'), '#!/bin/bash\nprintf toolchain', { mode: 0o755 });
  const { result } = await good('control', 'run_command', { cwd,
    command: 'node -p process.execPath && ra-test-toolchain' });
  assert.equal(result.exit_code, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), [process.execPath, 'toolchain']);
});

test('read_terminal uses the original sequence and returns only new output with an optional tail', { skip: process.platform === 'win32' }, async t => {
  let data, exit;
  t.mock.method(terminalService, 'spawn', () => ({ pid: 4242, onData: fn => { data = fn; queueMicrotask(() => data('\x1b]777;RA;ready\x07')); },
    onExit: fn => { exit = fn; } }));
  const { result: { terminal_id, terminal } } = await good('control', 'open_terminal', { cwd });
  assert.equal(terminal.id, terminal_id);
  assert.equal(terminal.pid, 4242);
  assert.equal(terminal.cwd, cwd);
  assert.deepEqual([terminal.cols, terminal.rows], [120, 50]);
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


test('list_files honors limit and create_file distinguishes a missing parent', async () => {
  for (const name of ['a', 'b', 'c']) write('limit-files/' + name, '');
  const limited = await good('read', 'list_files', { path: dir + '/limit-files', limit: 2 });
  assert.equal(limited.entries.length, 2);
  assert.equal(limited.truncated, true);
  assert.equal((await good('read', 'list_files', { path: dir + '/limit-files' })).entries.length, 3);
  const invalid = (await rpc('read', 'list_files', { path: dir + '/limit-files', limit: 0 })).result;
  assert.deepEqual(invalid.field_rules.limit, { type: 'integer', minimum: 1, maximum: 512, default: 128 });
  const missing = await rpc('control', 'create_file', { path: dir + '/absent-parent/new.txt', content: 'proof' });
  assert.equal(missing.result.error, 'parent_not_found');
  assert.match(missing.result.hint, /parent directory is missing/i);
  const outside = await rpc('control', 'create_file', { path: '../outside/forbidden.txt', content: 'proof' });
  assert.equal(outside.result.error, 'relative_path_required');
});

test('run_command and file paths share the paired starting root and create_parents preserves exclusivity', async () => {
  const file = dir + '/first-missing/also-missing/proof.txt';
  const input = { path: file, content: 'fixture proof', client_request_id: 'with-missing-parent' };
  const missing = (await rpc('control', 'create_file', input)).result;
  assert.equal(missing.error, 'parent_not_found');
  assert(missing.next_call.arguments.params.create_parents);
  assert.equal(missing.next_call.arguments.params.content, input.content);
  const created = await good('control', 'create_file', missing.next_call.arguments.params);
  assert.equal(created.state, 'SUCCEEDED');
  assert.equal((await good('control', 'create_file', missing.next_call.arguments.params)).operation_id, created.operation_id);
  assert.equal((await rpc('control', 'create_file', { ...input, create_parents: true,
    client_request_id: 'already-created-parents' })).result.error, 'file_already_exists');
  const grep = (await rpc('read', 'grep_files', { path: file, pattern: 'fixture' })).result;
  assert.equal(grep.error, 'path_not_directory');
  assert.match(grep.hint, /directory/);
  const rejected = (await rpc('control', 'run_command', { cwd: path.dirname(os.homedir()), command: 'pwd',
    client_request_id: 'reject-cwd-outside' })).result;
  assert.equal(rejected.error, 'workspace_escape');
  assert.match(rejected.hint, /authorize/);
  assert.equal((await good('read', 'operation_status', { operation_id: rejected.operation_id })).state, 'FAILED');
  const link = dir + '/cwd-link';
  fs.symlinkSync(path.dirname(os.homedir()), path.join(os.homedir(), link), 'dir');
  assert.equal((await rpc('control', 'run_command', { cwd: link, command: 'pwd' })).result.error, 'workspace_escape');
  assert.equal((await rpc('control', 'create_file', { path: link + '/forbidden-parent/never.txt',
    content: 'must not escape', create_parents: true })).result.error, 'symlink_or_invalid_path');
  assert.equal((await good('control', 'run_command', { cwd: '.', command: 'pwd' })).state, 'SUCCEEDED');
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

test('task summary and capacity reuse the ledger and keep owner, paging and native evidence boundaries', async t => {
  const ledger = path.join(DATA_DIR, 'ra-mcp-tasks-v1');
  fs.mkdirSync(ledger, { recursive: true });
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  const id = n => 'decaf001-0000-4000-8000-' + String(n).padStart(12, '0');
  const owner = addDevice('Other task owner', { publicKey }).device;
  const task = (n, state, fields = {}) => ({ task_id: id(n), project: cwd, project_scope: cwd, app: 'codex',
    device: device.id, state, prompt: 'private prompt preview', created: n, updated: n + 10, ...fields });
  const rows = [];
  const store = (row, archived = false) => {
    rows.push([row, archived]);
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
  const core = await bootCore(t, ledger => rows.forEach(args => ledger.task(...args)));
  const taskPort = createRustMcpTaskPort(core, computerId);
  const invoke = (side, action, params) => rpc(side, action, params, undefined, taskPort);
  const success = async (...args) => {
    const { error, result } = await invoke(...args);
    assert(!error, JSON.stringify(result));
    return result;
  };
  const database = new DatabaseSync(path.join(core.fixtureDirectory, 'core.sqlite'));
  t.after(() => database.close());
  database.exec('PRAGMA busy_timeout = 1000');
  const seedSnapshot = row => database.prepare('UPDATE tasks SET payload=? WHERE id=?').run(JSON.stringify(row), row.task_id);
  const before = fs.readFileSync(queued, 'utf8');
  const removedView = (await invoke('read', 'list_tasks', { response_view: 'agent' })).result;
  assert.deepEqual([removedView.error, removedView.fields], ['invalid_args', ['response_view']]);
  const summary = await success('read', 'list_tasks', { project_path: cwd, app: 'codex', order: 'ledger', limit: 1 });
  assert.equal(summary.tasks[0].task_id, id(1));
  assert.equal(summary.tasks[0].next_action, 'review_staged_task');
  assert.equal(summary.tasks[0].operation_id, undefined);
  const queuedDetail = await success('read', 'get_task', { task_id: id(1), detail: true });
  assert.equal(queuedDetail.task_id, id(1));
  const { task: stored } = await coreRead(core, 'get_task', { task_id: id(1), observe: false });
  assert.equal(stored.operation_id, id(11));
  for (const field of ['progress', 'output', 'prompt_preview', 'prompt_sha256'])
    assert(!Object.hasOwn(summary.tasks[0], field), field);
  assert.equal(summary.active, 0);
  assert.equal(summary.counts.awaiting_start, 1);
  assert.equal(summary.counts.finished, 1);
  assert.equal(summary.matched, 2);
  assert.equal(summary.fresh, undefined);
  assert.equal(summary.state_source, undefined);
  assert.equal((await success('read', 'list_tasks', { limit: 1 })).capacity, undefined);
  assert.equal((await success('read', 'list_tasks', { app: 'codex', include_capacity: false })).capacity, undefined);
  assert((await success('read', 'list_tasks', { include_capacity: true })).capacity.length > 1);
  assert.equal(summary.capacity[0].app, 'codex');
  assert.equal(summary.capacity[0].observed_at, undefined);
  assert(!Object.hasOwn(summary.capacity[0], 'holders'));
  const detail = await success('read', 'list_tasks', { project_path: cwd, app: 'codex', order: 'ledger', detail: true, limit: 1, cursor: summary.next_cursor });
  assert.equal(detail.state_source, 'task_ledger');
  assert(Number.isFinite(detail.capacity[0].observed_at));
  assert.equal(detail.tasks[0].task_id, id(2));
  assert.equal(detail.tasks[0].state, 'COMPLETED');
  assert.equal(detail.tasks[0].output, undefined);
  assert.equal(detail.next_cursor, null);
  assert.equal(fs.readFileSync(queued, 'utf8'), before);

  const full = await success('read', 'read_task_output', { task_id: id(2) });
  assert.equal(full.output, output);
  assert.equal(full.output_at_limit, true);
  assert.equal(full.stored_char_limit, 16000);
  const conditional = { task_id: id(2), if_version: full.version };
  const unchanged = await success('read', 'read_task_output', conditional);
  assert.equal(unchanged.unchanged, true);
  assert(!Object.hasOwn(unchanged, 'output'));
  assert(!Object.hasOwn(unchanged, 'progress'));
  const initial = JSON.parse(fs.readFileSync(finished, 'utf8'));
  seedSnapshot({ ...initial, updated: initial.updated + 99 });
  const updated = await success('read', 'read_task_output', conditional);
  assert.equal(updated.unchanged, true);
  assert.equal(updated.updated, initial.updated + 99);
  seedSnapshot({ ...initial, output: 'new proof', updated: initial.updated + 99 });
  const changed = await success('read', 'read_task_output', conditional);
  assert.equal(changed.output, 'new proof');
  assert.notEqual(changed.version, full.version);
  assert.equal((await invoke('read', 'read_task_output', { task_id: id(3), if_version: full.version })).result.error, 'task_not_found');
  assert.equal((await invoke('read', 'read_task_output', { task_id: id(2), if_version: 'x' })).result.error, 'invalid_if_version');
  const archived = await success('read', 'read_task_output', { task_id: id(4) });
  assert.equal(archived.archived, true);
  assert.equal(archived.state_source, undefined);
  const archivedDetail = await success('read', 'read_task_output', { task_id: id(4), detail: true });
  assert.equal(archivedDetail.state_source, 'task_archive');
  assert.equal(archived.next_action, 'review_archived_task');
  assert.equal(archived.output, 'archived output');

  const results = await success('control', 'cancel_task', { task_id: id(1), client_request_id: 'conditional-read-fixture-cancel' });
  assert.equal(results.state, 'CANCELLED');
  const stale = await invoke('read', 'list_tasks', { project_path: cwd, app: 'codex', order: 'ledger', detail: true, limit: 1, cursor: summary.next_cursor });
  assert.equal(stale.result.error, 'task_cursor_stale');
});

test('native speed preflight exposes its observed value without starting a native turn', async t => {
  const project = path.join(cwd, 'native-settings');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  const native = { readConfig: async () => ({ model: 'fixture-model' }),
    readModels: async () => [{ id: 'fixture-model', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
    readSpeed: async () => [{ id: null, label: 'Standard' }, { id: 'fixture-speed', label: 'Other' }] };
  const { client } = codexBackend;
  const wasReady = client.ready;
  client.ready = true;
  t.after(() => { client.ready = wasReady; });
  t.mock.method(client, 'connect', async () => {});
  t.mock.method(codexBackend, 'create', () => assert.fail('must not create a native session'));
  const reads = [];
  t.mock.method(client, 'request', async method => {
    reads.push(method);
    if (method === 'config/read') return { config: await native.readConfig() };
    if (method === 'model/list') return { data: (await native.readModels()).map(model => ({
      ...model, serviceTiers: [{ id: 'fixture-speed', name: 'Other' }],
    })) };
    if (method === 'configRequirements/read') return {};
    assert.fail('must not send: ' + method);
  });
  const core = await bootCore(t);
  const taskPort = createRustMcpTaskPort(core, computerId);
  const packet = await dispatchCompact({ device, client: 'mcp-efficiency', scope: 'ra:read ra:control' }, 'ra_control',
    { action: 'submit_task', params: { app: 'codex', project_path: project, session_policy: 'new',
      client_request_id: 'native-speed-preflight', fast: 'unadvertised-speed', effort: 'high',
      prompt: 'synthetic settings preflight', detail: true } }, { taskPort });
  const result = toolPayload(packet);
  assert.equal(result.state, 'FAILED', JSON.stringify(result));
  assert.equal(result.result.error, 'native_setting_not_available');
  const { task: start } = await coreRead(core, 'get_task', { task_id: result.task_id, observe: false });
  assert.equal(start.native_message_id ?? '', '');
  assert.equal(start.dispatch_boundary.phase, 'submit_preflight');
  assert.deepEqual(reads, ['config/read', 'model/list', 'configRequirements/read']);
  const expected = { kind: 'fast', use_native_value: true, available_values: ['default', 'fixture-speed'], available_count: 2 };
  assert.deepEqual(start.setting_feedback, expected);
  const page = await coreRead(core, 'list_tasks', { project_path: project });
  assert.deepEqual(page.tasks[0].setting_feedback, expected);
  await preflightCodexCreate({ project, fast: 'default', effort: 'high' }, native);
});
