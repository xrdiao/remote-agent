import { spawn } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { IS_WIN } from '../../lib/platform.mjs';

const maxOutput = 64 * 1024;
const maxConcurrent = 8;
let active = 0;

function capture(stream) {
  const chunks = [];
  let size = 0, truncated = false;
  stream.on('data', chunk => {
    const remaining = maxOutput - size;
    if (chunk.length > remaining) truncated = true;
    if (remaining <= 0) return;
    const retained = chunk.subarray(0, remaining);
    chunks.push(retained);
    size += retained.length;
  });
  return () => {
    const decoder = new StringDecoder('utf8');
    const text = decoder.write(Buffer.concat(chunks, size)) + (truncated ? '' : decoder.end());
    return { text, truncated };
  };
}

function killTree(child) {
  if (!child.pid) return;
  if (!IS_WIN) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
      if (error.code !== 'ESRCH') child.kill('SIGKILL');
    }
    return;
  }
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
  const killer = spawn(taskkill, ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' });
  killer.once('error', () => child.kill());
  killer.once('exit', code => { if (code) child.kill(); });
}

export async function runShortCommand(shell, env, { cwd, command, timeoutMs = 15000, signal }) {
  signal?.throwIfAborted();
  if (active >= maxConcurrent) throw Error('terminal_command_busy');
  active++;
  const started = performance.now();
  try {
    const { BASH_ENV, ENV, ...quietEnv } = env;
    const child = spawn(shell, ['--noprofile', '--norc', '-c', command], {
      cwd, env: quietEnv, detached: !IS_WIN, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = capture(child.stdout), stderr = capture(child.stderr);
    return await new Promise((resolve, reject) => {
      let timer, cleanupTimer, timedOut = false, aborted = false, finished = false;
      const finish = (exitCode, error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(cleanupTimer);
        signal?.removeEventListener('abort', abort);
        if (aborted) return reject(Object.assign(Error('request_cancelled'), { outcomeUnknown: !!child.pid }));
        if (error) return reject(Error('terminal_command_unavailable', { cause: error }));
        const out = stdout(), err = stderr();
        resolve({ stdout: out.text, stderr: err.text, exit_code: exitCode, timed_out: timedOut,
          duration_ms: Math.round(performance.now() - started), stdout_truncated: out.truncated, stderr_truncated: err.truncated });
      };
      const terminate = () => {
        if (cleanupTimer) return;
        killTree(child);
        cleanupTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish(child.exitCode);
        }, 250);
      };
      const abort = () => { aborted = true; terminate(); };
      timer = setTimeout(() => { timedOut = true; terminate(); }, timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      child.once('error', error => finish(null, error));
      child.once('close', code => finish(code));
      if (signal?.aborted) abort();
    });
  } finally { active--; }
}
