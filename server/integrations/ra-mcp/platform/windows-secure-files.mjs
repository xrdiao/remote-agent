import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { DATA_DIR } from '../../../../lib/auth.mjs';
import { CONFIG } from '../../../config.mjs';
import { fail } from '../../chatgpt/auth.mjs';
import { samePath } from '../../../../lib/platform.mjs';
import { windowsMcpPath } from './windows.mjs';

const source = fileURLToPath(new URL('./windows-secure-files.cs', import.meta.url));
const maxFrame = 2 * 1024 * 1024;
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
let compilation;

// Cold compilation only. A private stdio executable handles every subsequent I/O request.
async function executable() {
  return compilation ||= (async () => {
    const hash = crypto.createHash('sha256').update(await fs.readFile(source)).digest('hex');
    const directory = path.join(DATA_DIR, 'windows-secure-files');
    const target = path.join(directory, hash + '.exe');
    await fs.mkdir(directory, { recursive: true });
    try { await fs.access(target); return target; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const temporary = path.join(directory, hash + '-' + crypto.randomUUID() + '.exe');
    const script = `$ErrorActionPreference='Stop'; Add-Type -Path $env:RA_FILE_SOURCE -ReferencedAssemblies System.Web.Extensions.dll -OutputAssembly $env:RA_FILE_OUTPUT -OutputType ConsoleApplication`;
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
          env: { ...process.env, RA_FILE_SOURCE: source, RA_FILE_OUTPUT: temporary },
          windowsHide: true, stdio: 'ignore',
        });
        const timer = setTimeout(() => { child.kill(); reject(fail('windows_file_helper_unavailable', 503)); }, 30000);
        child.once('error', () => { clearTimeout(timer); reject(fail('windows_file_helper_unavailable', 503)); });
        child.once('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(fail('windows_file_helper_unavailable', 503)); });
      });
      // Unique compiler output; immutable content-keyed artifact. Another relay may have built it too.
      try { await fs.rename(temporary, target); }
      catch (error) { if (!['EEXIST', 'EPERM'].includes(error.code)) throw error; await fs.access(target); }
      return target;
    } finally { await fs.rm(temporary, { force: true }); }
  })();
}

export class WindowsFileAccess {
  constructor(root) {
    this.root = root;
    this.requests = new Map();
    this.sequence = 0;
    this.buffer = '';
    this.ready = this.start().catch(error => { this.close(); throw error; });
  }
  async start() {
    const trusted = await fs.lstat(this.root, { bigint: true });
    if (!trusted.isDirectory() || trusted.isSymbolicLink()) throw fail('workspace_root_changed', 409);
    const bin = await executable();
    const child = this.child = spawn(bin, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child.on('error', () => this.close());
    child.on('exit', () => this.close());
    child.stdin.on('error', () => this.close());
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      this.buffer += chunk;
      if (Buffer.byteLength(this.buffer) > maxFrame) return this.close();
      let at;
      while ((at = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, at); this.buffer = this.buffer.slice(at + 1);
        let message;
        try { message = JSON.parse(line); } catch { return this.close(); }
        const request = this.requests.get(message.id);
        if (!request) return this.close();
        this.requests.delete(message.id); clearTimeout(request.timer);
        if (message.error) request.reject(Object.assign(fail(message.error, 409), { outcomeUnknown: message.outcomeUnknown === true }));
        else request.resolve(message.result);
      }
    });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', () => reject(fail('windows_file_helper_unavailable', 503)));
    });
    this.identity = await this.request({ action: 'init', root: this.root });
    if (BigInt(this.identity.volume) !== trusted.dev || BigInt('0x' + this.identity.file_id) !== trusted.ino) {
      this.close();
      throw fail('workspace_root_changed', 409);
    }
    child.unref(); child.stdin.unref?.(); child.stdout.unref?.();
  }
  request(command) {
    if (this.closed) return Promise.reject(fail('windows_file_helper_unavailable', 503));
    if (this.requests.size >= 16) return Promise.reject(fail('windows_file_helper_busy', 503));
    const id = ++this.sequence, frame = JSON.stringify({ ...command, id }) + '\n';
    if (Buffer.byteLength(frame) > maxFrame) return Promise.reject(fail('invalid_or_oversized_utf8', 413));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(), 15000);
      this.requests.set(id, { resolve, reject, timer, writing: command.action === 'create' || command.action === 'save' });
      try { this.child.stdin.write(frame, error => { if (error) this.close(); }); }
      catch { this.close(); }
    });
  }
  async execute(action, input, content, expected, options) {
    if (process.platform !== 'win32') throw fail('windows_file_helper_unavailable', 503);
    const normalized = windowsMcpPath(input);
    if (action === 'create' || action === 'save') {
      const bytes = Buffer.from(content, 'utf8');
      if (bytes.length > 256 * 1024 || content.includes('\0') || bytes.toString('utf8') !== content)
        throw fail('invalid_or_oversized_utf8', 413);
    }
    await this.ready;
    const value = await this.request({ action, path: normalized, content, expected, options });
    if (action === 'list') value.entries.sort((a, b) => a.name.localeCompare(b.name));
    return value;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.requests.values()) {
      clearTimeout(request.timer);
      request.reject(request.writing
        ? Object.assign(fail('write_outcome_unknown', 502), { outcomeUnknown: true })
        : fail('windows_file_helper_unavailable', 503));
    }
    this.requests.clear();
    this.child?.stdin.destroy(); this.child?.stdout.destroy(); this.child?.kill();
  }
}

let files;
export function windowsFileRoot() {
  const testRoot = process.env.RA_MCP_TEST_ROOT, configured = CONFIG.mcp?.workspaceRoot;
  if (!testRoot && configured !== undefined && (typeof configured !== 'string' || !path.isAbsolute(configured)))
    throw fail('root_unavailable', 409);
  // Keep the authorized spelling: realpath here would authorize a substituted root junction's target.
  return testRoot || configured || os.homedir();
}
export function windowsFileOperation(action, root, input, content, expected, options) {
  // Pin one trusted root for this relay's lifetime. Never silently repin after a crash or root change.
  if (files && !samePath(files.root, root)) throw fail('workspace_root_changed', 409);
  files ||= new WindowsFileAccess(root);
  return files.execute(action, input, content, expected, options);
}
