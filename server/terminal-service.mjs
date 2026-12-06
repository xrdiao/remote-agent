import crypto from 'node:crypto';
import path from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { stripVTControlCharacters } from 'node:util';
import { IS_WIN, localFilePath } from '../lib/platform.mjs';
import { runShortCommand } from './terminal/short-command.mjs';
import headless from '@xterm/headless';
import serialize from '@xterm/addon-serialize';

export const TERMINAL_SIZE = { cols: 120, rows: 50 };
export const TERMINAL_SCROLLBACK = 1000;
const shellMarker = '\x1b]777;RA;';
const INPUT_QUERY_TIMEOUT = 5000;
const SHELL_READY_TIMEOUT = 15000;
const OUTPUT_HISTORY_BYTES = 64 * 1024;
const MAX_OUTPUT_EVENTS = 256;
const runtime = await import(IS_WIN ? './terminal/windows.mjs' : './terminal/posix.mjs');

function terminalSize(cols, rows) {
  if (!Number.isInteger(cols) || cols < 2 || !Number.isInteger(rows) || rows < 2)
    throw new Error('终端列数和行数必须是大于 1 的整数');
  return { cols, rows };
}

// The relay owns shells. A phone Session owns only a subscription to one of them.
export class TerminalService {
  constructor({ spawn = runtime.spawnPty, shell = runtime.defaultShell, env = process.env } = {}) {
    this.spawn = spawn;
    this.shell = shell;
    this.env = env;
    this.terminals = new Map();
    this.commandStop = new AbortController();
  }

  get(id) {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new Error('这个 RA 终端已经不在了');
    return terminal;
  }

  metadata(terminal) {
    return { id: terminal.id, title: `${terminal.title} · ${terminal.process.pid}`, cwd: terminal.cwd, pid: terminal.process.pid,
      cols: terminal.screen.cols, rows: terminal.screen.rows, exited: terminal.exited,
      exitCode: terminal.exitCode, signal: terminal.signal };
  }

  list() { return [...this.terminals.values()].map(terminal => this.metadata(terminal)); }

  publish(terminal, message) {
    const event = { ...message, id: terminal.id, seq: ++terminal.seq };
    if (message.t === 'termData') {
      let bytes = Buffer.from(message.data);
      if (bytes.length > OUTPUT_HISTORY_BYTES) {
        let start = bytes.length - OUTPUT_HISTORY_BYTES;
        while ((bytes[start] & 0xc0) === 0x80) start++;
        bytes = Buffer.from(bytes.subarray(start));
        terminal.outputDropped = event.seq;
      }
      terminal.outputHistory.push({ seq: event.seq, bytes });
      terminal.outputBytes += bytes.length;
      while (terminal.outputBytes > OUTPUT_HISTORY_BYTES || terminal.outputHistory.length > MAX_OUTPUT_EVENTS) {
        const dropped = terminal.outputHistory.shift();
        terminal.outputBytes -= dropped.bytes.length;
        terminal.outputDropped = Math.max(terminal.outputDropped, dropped.seq);
      }
    }
    for (const receive of terminal.listeners) receive(event);
  }

  shellOutput(terminal, data) {
    terminal.shellBuffer += data;
    let output = '';
    while (terminal.shellBuffer) {
      const start = terminal.shellBuffer.indexOf(shellMarker);
      if (start < 0) {
        let tail = Math.min(shellMarker.length - 1, terminal.shellBuffer.length);
        while (tail && !terminal.shellBuffer.endsWith(shellMarker.slice(0, tail))) tail--;
        output += terminal.shellBuffer.slice(0, terminal.shellBuffer.length - tail);
        terminal.shellBuffer = terminal.shellBuffer.slice(terminal.shellBuffer.length - tail);
        break;
      }
      output += terminal.shellBuffer.slice(0, start);
      terminal.shellBuffer = terminal.shellBuffer.slice(start);
      const end = terminal.shellBuffer.indexOf('\x07', shellMarker.length);
      if (end < 0) break;
      const [kind, encoded] = terminal.shellBuffer.slice(shellMarker.length, end).split(';');
      terminal.shellBuffer = terminal.shellBuffer.slice(end + 1);
      if (kind === 'ready') terminal.shellReady();
      else if (kind === 'prompt' || kind === 'run') {
        terminal.prompt = kind === 'prompt';
        if (terminal.prompt) terminal.cwd = localFilePath(Buffer.from(encoded, 'base64').toString());
        if (terminal.prompt) {
          terminal.timedOutQuery = null;
          terminal.query?.finish(new Error('Shell 补全或历史读取已被中断'));
        }
        this.publish(terminal, { t: 'termShell', prompt: terminal.prompt, cwd: terminal.cwd });
      } else if (terminal.query?.kind === kind) {
        terminal.query.finish(null, Buffer.from(encoded, 'base64').toString());
      } else if (terminal.timedOutQuery === kind) terminal.timedOutQuery = null;
    }
    return output;
  }

  inputAction(terminal, action) {
    const result = terminal.inputPending.then(action);
    terminal.inputPending = result.then(() => undefined, () => undefined);
    return result;
  }

  queryInput(terminal, kind, keys) {
    if (terminal.closed || terminal.exited) throw new Error('终端已经退出，无法继续输入');
    if (!terminal.prompt) throw new Error('终端正在运行程序，请先结束程序后读取命令补全或历史');
    // Shell replies have no request ID. Drain a timed-out reply before issuing another query.
    if (terminal.timedOutQuery) throw new Error('Shell 尚未回应上一次查询，请先执行命令或回到提示符');
    return new Promise((resolve, reject) => {
      const finish = (error, value) => {
        clearTimeout(timer);
        terminal.query = null;
        if (error) reject(error);
        else resolve(value);
      };
      const timer = setTimeout(() => {
        terminal.timedOutQuery = kind;
        terminal.inputLine = null;
        finish(new Error('Shell 补全或历史读取超时'));
      }, INPUT_QUERY_TIMEOUT);
      terminal.query = { kind, finish };
      try { terminal.process.write(keys); }
      catch (error) { finish(error); }
    });
  }

  complete(id, text, caret) {
    const terminal = this.get(id);
    return this.inputAction(terminal, async () => {
      const left = [...text.slice(caret)].length;
      const same = terminal.inputLine?.text === text && terminal.inputLine.caret === caret;
      // Reading READLINE_LINE is itself a key binding. A repeated Tab must still list ambiguous candidates.
      const keys = same ? '\t\t\x1b[99~'
        : '\x1b[97~\x1b[200~' + text + '\x1b[201~' + '\x1b[D'.repeat(left) + '\t\x1b[99~';
      const result = await this.queryInput(terminal, 'input', keys);
      const separator = result.indexOf('\0'), value = result.slice(separator + 1);
      return terminal.inputLine = { text: value, caret: [...value].slice(0, Number(result.slice(0, separator))).join('').length };
    });
  }

  history(id) {
    const terminal = this.get(id);
    return this.inputAction(terminal, async () => {
      const history = await this.queryInput(terminal, 'history', '\x1b[98~');
      const entries = [...history.matchAll(/(?:^|\n)[ \t]*\d+\*?[ \t]+\x1e/g)];
      return entries.map((entry, index) => history.slice(entry.index + entry[0].length,
        entries[index + 1]?.index ?? history.length - 1));
    });
  }

  submit(id, text) {
    const terminal = this.get(id);
    return this.inputAction(terminal, () => this.write(id, terminal.prompt
      ? '\x1b[97~\x1b[200~' + text + '\x1b[201~\r' : text + '\r'));
  }

  schedule(terminal, action) {
    const result = terminal.pending.then(action);
    // Return failures to the caller; the next independent request still gets its turn.
    terminal.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  async create({ cwd, host = '', cols = TERMINAL_SIZE.cols, rows = TERMINAL_SIZE.rows } = {}) {
    if (host) throw new Error('请在目标机器的 Remote Agent 上打开 RA 终端');
    const { shell, args, options, env } = runtime.command(this.shell, this.env);
    cwd = localFilePath(cwd);
    if (!path.isAbsolute(cwd || '')) throw new Error('新建终端需要明确的本机绝对目录');
    cwd = localFilePath(await realpath(cwd));
    if (!(await stat(cwd)).isDirectory()) throw new Error('终端初始路径不是文件夹');
    const size = terminalSize(cols, rows);
    const screen = new headless.Terminal({ ...size, scrollback: TERMINAL_SCROLLBACK, allowProposedApi: true });
    const serializer = new serialize.SerializeAddon();
    screen.loadAddon(serializer);
    let process;
    try {
      process = this.spawn(shell, args, { ...size, name: 'xterm-256color', cwd, ...options, env });
    } catch (error) { screen.dispose(); throw error; }
    const terminal = { id: crypto.randomUUID(), title: path.basename(shell), cwd, process, screen, serializer,
      seq: 0, pending: Promise.resolve(), inputPending: Promise.resolve(), shellBuffer: '', prompt: false,
      listeners: new Set(), exited: false, closed: false, outputHistory: [], outputBytes: 0, outputDropped: 0 };
    let exitedBeforeReady;
    const shellReady = new Promise((resolve, reject) => { terminal.shellReady = resolve; exitedBeforeReady = reject; });
    let confirmExit;
    terminal.exit = new Promise(resolve => { confirmExit = resolve; });
    // A single terminal screen answers protocol queries, including when no phone is watching.
    screen.onData(data => { if (!terminal.closed && !terminal.exited) process.write(data); });
    process.onData(data => {
      if (terminal.closed) return;
      this.schedule(terminal, () => new Promise(resolve => {
        data = this.shellOutput(terminal, data);
        if (!data) return resolve();
        screen.write(data, () => {
          this.publish(terminal, { t: 'termData', data });
          resolve();
        });
      }));
    });
    process.onExit(({ exitCode, signal }) => {
      exitedBeforeReady(new Error('Shell 在输入就绪前退出：' + exitCode));
      terminal.exited = true;
      terminal.exitCode = exitCode;
      terminal.signal = signal;
      confirmExit();
      terminal.query?.finish(new Error('终端已经退出'));
      if (!terminal.closed) this.schedule(terminal, () => {
        this.publish(terminal, { t: 'termExit', exitCode, signal });
      });
    });
    const timer = setTimeout(() => exitedBeforeReady(new Error('Shell 尚未完成终端初始化')), SHELL_READY_TIMEOUT);
    try {
      await shellReady;
      this.terminals.set(terminal.id, terminal);
    } catch (error) {
      terminal.closed = true;
      try { if (!terminal.exited) await runtime.closePty(terminal); }
      finally { await terminal.pending; screen.dispose(); }
      throw error;
    } finally { clearTimeout(timer); }
    return this.metadata(terminal);
  }

  async subscribe(id, receive) {
    const terminal = this.get(id);
    let subscribed = true;
    await this.schedule(terminal, () => {
      if (terminal.closed) throw new Error('这个 RA 终端已经关闭');
      terminal.listeners.add(receive);
      receive({ t: 'termSnapshot', ...this.metadata(terminal), prompt: terminal.prompt, seq: terminal.seq,
        data: terminal.serializer.serialize() });
    });
    return () => { if (subscribed) terminal.listeners.delete(receive); subscribed = false; };
  }

  runCommand(args) {
    const { shell, env } = runtime.command(this.shell, this.env);
    const signals = [this.commandStop.signal, args.signal].filter(Boolean);
    return runShortCommand(shell, env, { ...args, signal: AbortSignal.any(signals) });
  }

  snapshot(id, { sinceSeq, tailLines } = {}) {
    const terminal = this.get(id);
    return this.schedule(terminal, () => {
      if (terminal.closed) throw new Error('这个 RA 终端已经关闭');
      const metadata = { ...this.metadata(terminal), prompt: terminal.prompt, seq: terminal.seq };
      if (sinceSeq !== undefined) {
        if (sinceSeq > terminal.seq) throw Error('invalid_since_seq');
        let output = stripVTControlCharacters(terminal.outputHistory.filter(row => row.seq > sinceSeq)
          .map(row => row.bytes.toString()).join(''));
        let truncated = sinceSeq < terminal.outputDropped;
        if (tailLines !== undefined) {
          const lines = output.match(/[^\n]*\n|[^\n]+$/g) || [];
          truncated ||= lines.length > tailLines;
          output = lines.slice(-tailLines).join('');
        }
        return { ...metadata, output, truncated };
      }
      const buffer = terminal.screen.buffer.active;
      const end = buffer.type === 'alternate' ? buffer.length : buffer.baseY + buffer.cursorY + 1;
      let start = Math.max(0, end - 100);
      if (tailLines !== undefined) {
        let count = 0;
        for (start = end; start > 0; start--) if (!buffer.getLine(start - 1)?.isWrapped && ++count === tailLines) { start--; break; }
      }
      let output = '';
      for (let index = start; index < end; index++) {
        const line = buffer.getLine(index);
        output += (index > start && !line.isWrapped ? '\n' : '') + line.translateToString(!buffer.getLine(index + 1)?.isWrapped);
      }
      const cap = tailLines === undefined ? 8192 : OUTPUT_HISTORY_BYTES;
      return { ...metadata, output: output.slice(-cap), truncated: start > 0 || output.length > cap };
    });
  }

  write(id, data) {
    const terminal = this.get(id);
    return this.schedule(terminal, () => {
      if (terminal.closed || terminal.exited) throw new Error('终端已经退出，无法继续输入');
      terminal.inputLine = null;
      terminal.process.write(data);
    });
  }

  resize(id, cols, rows) {
    const size = terminalSize(cols, rows), terminal = this.get(id);
    return this.schedule(terminal, () => {
      if (terminal.closed || terminal.exited) throw new Error('终端已经退出，无法调整尺寸');
      terminal.screen.resize(size.cols, size.rows);
      terminal.process.resize(size.cols, size.rows);
      this.publish(terminal, { t: 'termSize', ...size });
      return this.metadata(terminal);
    });
  }

  async close(id) {
    const terminal = this.get(id);
    this.terminals.delete(id);
    terminal.closed = true;
    terminal.query?.finish(new Error('终端已经关闭'));
    if (!terminal.exited) {
      await runtime.closePty(terminal);
    }
    await this.schedule(terminal, () => {
      this.publish(terminal, { t: 'termClosed' });
      terminal.listeners.clear();
      terminal.screen.dispose();
    });
  }

  dispose() {
    this.commandStop.abort();
    for (const terminal of this.terminals.values()) {
      terminal.closed = true;
      terminal.query?.finish(new Error('终端已经关闭'));
      if (!terminal.exited) terminal.process.kill();
      terminal.listeners.clear();
      terminal.screen.dispose();
    }
    this.terminals.clear();
  }
}

export const terminalService = new TerminalService();
