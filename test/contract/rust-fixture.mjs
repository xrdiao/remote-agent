import { coreDriverCatalogArgs } from '../../server/agents/core-catalog.mjs';
import path from 'node:path';
import net from 'node:net';
import fs from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createFixture as createSeededFixture } from './seeded-fixture.mjs';

export function createFixture({ capacity = 2, driverRequest, extended = false, fixtureHome, historicalUnknown = false, phaseFences = false, cancelConfirmationMs = 10_000, transport = process.env.RA_CONTRACT_TRANSPORT || (process.platform === "win32" ? "stdio" : "socket") } = {}) {
  const binary = process.env.RA_RUST_CORE_BIN;
  if (!binary) throw Error('RA_RUST_CORE_BIN is required for the external contract adapter');
  let executions = 0;
  return createSeededFixture(async ({ data, native, crash }) => {
    const { connectRustCore, connectRustStdio } = await import('../../server/core/rust-client.mjs');
    const socket = path.join(data, 'core.sock'), driver = path.join(data, 'driver.sock');
    function handle(frame) {
      if (crash && frame.params.operation_id === crash.operationId) {
        if (frame.method === 'driver_execute') {
          writeFileSync(crash.journal, JSON.stringify({ state: 'ACCEPTED', native_message_id: 'before-kill', executions: 1 }),
            { flag: 'wx', mode: 0o600 });
          child.kill('SIGKILL');
          return;
        }
        return JSON.parse(readFileSync(crash.journal, 'utf8'));
      }
      if (frame.method === 'driver_execute') executions++;
      return native?.handle?.(frame) ?? (driverRequest ? driverRequest(frame)
        : frame.method === 'driver_report' ? { accepted: true }
        : { state: 'ACCEPTED', native_message_id: 'fixture-message', executions });
    }
    let listener;
    const stdio = transport === 'stdio';
    if (!stdio) {
      listener = net.createServer(connection => {
        let line = '';
        connection.setEncoding('utf8');
        connection.on('error', () => {});
        connection.on('data', text => {
          line += text;
          if (!line.includes('\n')) return;
          const frame = JSON.parse(line.trim());
          void Promise.resolve().then(() => handle(frame)).then(
            result => connection.end(JSON.stringify({ id: frame.id, schema_version: 1, result }) + '\n'),
            error => connection.end(JSON.stringify({ id: frame.id, schema_version: 1, error: { code: error.message } }) + '\n'),
          );
        });
      });
      listener.listen(driver);
      await once(listener, 'listening');
      await fs.chmod(driver, 0o600);
    }
    const child = spawn(binary, [...coreDriverCatalogArgs(), '--database', path.join(data, 'core.sqlite'), '--capacity', String(capacity), '--cancel-confirmation-ms', String(cancelConfirmationMs),
      ...(phaseFences ? ['--driver-phase-fences', 'required'] : []),
      ...(stdio ? ['--transport', 'stdio'] : ['--socket', socket, '--driver-socket', driver])],
    { stdio: stdio ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'ignore', 'pipe'] });
    const exited = once(child, 'exit');
    let log = '';
    child.stderr.on('data', chunk => { log += chunk; });
    const until = Date.now() + 8000;
    let client;
    const stop = async (signal, requireSignal = false) => {
      const signalled = child.exitCode === null && child.signalCode === null && child.kill(signal);
      const [code, received] = await exited;
      if (requireSignal && (!signalled || code !== null || received !== signal)) {
        throw Error('expected actual ' + signal + ', got ' + code + '/' + received + ': ' + log);
      }
    };
    try {
      if (stdio) client = await connectRustStdio(child, async frame => {
        try { return { result: await handle(frame) }; }
        catch (error) { return { error: { code: error.message } }; }
      });
      while (!client && Date.now() < until && child.exitCode === null && child.signalCode === null) {
        try { client = await connectRustCore(socket); }
        catch { await delay(30); }
      }
      if (!client) throw Error('Rust core did not become ready: ' + log);
      return {
        request: client.request,
        async crashAfterNativeAcceptance(attempt) {
          try { await client.request('driver_execute', attempt); }
          catch (error) { if (error.retry !== 'query_original') throw error; }
          const [code, signal] = await exited;
          if (code !== null || signal !== 'SIGKILL') throw Error('expected actual SIGKILL');
        },
        async extraRss() {
          if (process.platform !== 'linux') return 0;
          const status = await fs.readFile('/proc/' + child.pid + '/status', 'utf8');
          return Number(/^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1] || 0);
        },
        async close({ requireSignal } = {}) {
          await stop('SIGKILL', requireSignal);
          client.close();
          if (listener) await new Promise(resolve => listener.close(resolve));
        },
      };
    } catch (error) {
      await stop('SIGKILL');
      if (listener) await new Promise(resolve => listener.close(resolve));
      throw error;
    }
  }, { extended, fixtureHome, historicalUnknown });
}
