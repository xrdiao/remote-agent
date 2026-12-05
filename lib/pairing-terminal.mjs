import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { consumePairing } from './auth.mjs';

const printable = value => String(value || '未提供').replace(/\p{C}/gu, '?');

export async function runPairingTerminal(pairing, port, { once = false } = {}) {
  const controller = new AbortController(), { signal } = controller;
  const stop = () => controller.abort();
  const interrupt = () => { process.exitCode = 130; stop(); };
  const prompt = once ? null : createInterface({ input: process.stdin, output: process.stdout });
  prompt?.once('SIGINT', interrupt);
  prompt?.once('close', stop);
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', stop);
  const expiration = setTimeout(stop, Math.max(0, pairing.expires - Date.now()));
  const request = async (action, data, active) => {
    const timeout = AbortSignal.timeout(4000);
    const response = await fetch(`http://127.0.0.1:${port}/api/approval/${action}`, {
      ...(data !== undefined && { method: 'POST', body: JSON.stringify(data) }),
      headers: { authorization: 'Approval ' + pairing.approval, 'content-type': 'application/json' },
      redirect: 'error', signal: active ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (response.status === 401) return null;
    const body = await response.json();
    if (!response.ok) throw Error(body.error || `审批请求失败（HTTP ${response.status}）`);
    return body;
  };
  try {
    while (!signal.aborted) {
      const body = await request('requests', undefined, true);
      if (!body) break;
      const [entry] = body.requests;
      if (!entry) { await delay(350, undefined, { signal }); continue; }
      console.log(`\n设备：${printable(entry.name)}\n入口：${printable(entry.origin)}\n验证码：${entry.code}`);
      const approve = once || /^y$/i.test((await prompt.question('核对后允许连接？[y/N] ', { signal })).trim());
      const receipt = await request('decide', { selections: [{ id: entry.id, code: entry.code }], approve }, true);
      if (!receipt) break;
      console.log(approve ? '已批准入口。' : '已拒绝入口。');
      if (once) break;
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    clearTimeout(expiration);
    prompt?.close();
    try { await request('close', {}, false); }
    catch {} // The relay may have stopped. Invalidate the same batch locally too.
    finally {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', stop);
      consumePairing(pairing.approval);
    }
  }
}
