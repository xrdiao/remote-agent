import { parentPort } from 'node:worker_threads';
import { connectKernel } from './ipc.mjs';

let connection;

parentPort.on('message', async ({ method, params, memory }) => {
  const state = new Int32Array(memory, 0, 2);
  const bytes = new Uint8Array(memory, 8);
  let response, delivered = false;
  try {
    if (!connection?.open) connection = await connectKernel({ timeoutMs: 900 });
    delivered = true;
    response = { value: await connection.request(method, params) };
  } catch (error) {
    response = { error: error.code || error.message, delivered };
    if (!connection?.open || error.message === 'invalid_kernel_reply') {
      connection?.close();
      connection = undefined;
    }
  }
  let output = Buffer.from(JSON.stringify(response));
  if (output.length > bytes.length) output = Buffer.from('{"error":"kernel_reply_too_large","delivered":true}');
  bytes.set(output);
  Atomics.store(state, 1, output.length);
  Atomics.store(state, 0, 1);
  Atomics.notify(state, 0);
});
