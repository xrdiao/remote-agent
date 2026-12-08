import path from 'node:path';
import net from 'node:net';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createFixture as createSeededFixture } from './js-fixture.mjs';

export function createFixture({ capacity = 2, driverRequest } = {}) {
  const binary = process.env.RA_RUST_CORE_BIN;
  if (!binary) throw Error('RA_RUST_CORE_BIN is required for the external contract adapter');
  let executions = 0;
  return createSeededFixture(async ({ data }) => {
    const { connectRustCore } = await import('../../server/core/index.mjs');
    const socket = path.join(data, 'core.sock'), driver = path.join(data, 'driver.sock');
    const listener = net.createServer(connection => {
      let line = '';
      connection.setEncoding('utf8');
      connection.on('error', () => {});
      connection.on('data', text => {
        line += text;
        if (!line.includes('\n')) return;
        const frame = JSON.parse(line.trim());
        if (frame.method === 'driver_execute') executions++;
        const result = driverRequest ? driverRequest(frame)
          : frame.method === 'driver_report' ? { accepted: true }
          : { state: 'ACCEPTED', native_message_id: 'fixture-message', executions };
        connection.end(JSON.stringify({ id: frame.id, schema_version: 1, result }) + '\n');
      });
    });
    listener.listen(driver);
    await once(listener, 'listening');
    await fs.chmod(driver, 0o600);
    const child = spawn(binary, ['--database', path.join(data, 'core.sqlite'), '--socket', socket,
      '--capacity', String(capacity), '--driver-socket', driver],
      { stdio: ['ignore', 'ignore', 'pipe'] });
    const exited = once(child, 'exit');
    let log = '';
    child.stderr.on('data', chunk => { log += chunk; });
    const until = Date.now() + 8000;
    let client;
    const stop = async signal => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      await exited;
    };
    try {
      while (!client && Date.now() < until && child.exitCode === null && child.signalCode === null) {
        try { client = await connectRustCore(socket); }
        catch { await delay(30); }
      }
      if (!client) throw Error('Rust core did not become ready: ' + log);
      return {
        request: client.request,
        async extraRss() {
          if (process.platform !== 'linux') return 0;
          const status = await fs.readFile('/proc/' + child.pid + '/status', 'utf8');
          return Number(/^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1] || 0);
        },
        async close() {
          client.close();
          await stop('SIGKILL');
          await new Promise(resolve => listener.close(resolve));
        },
      };
    } catch (error) {
      await stop('SIGKILL');
      await new Promise(resolve => listener.close(resolve));
      throw error;
    }
  });
}
