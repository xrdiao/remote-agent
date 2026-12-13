import http from 'node:http';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { once } from 'node:events';
import { getValidDevice } from './operation-receipt.mjs';

export async function listenWorkerMail(requestCore, authorizeDispatch, dataDir, socketPath) {
  const server = http.createServer({ requestTimeout: 5000 }, async (req, res) => {
    const match = /^\/worker-mail\/([a-f0-9-]{36})$/.exec(req.url);
    const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1];
    if (req.method !== 'POST' || req.headers.origin || !match || !token) {
      res.writeHead(404).end();
      return;
    }
    const reply = (status, value) => res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      .end(JSON.stringify(value));
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 24000) return reply(413, { error: 'invalid_args' });
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks));
      const binding = { task_id: match[1], token };
      const owner = await requestCore('worker_mail_authority', binding);
      getValidDevice(owner.device_id);
      if (await authorizeDispatch(owner, 'submit_task', true) !== true)
        return reply(403, { error: 'mailbox_not_found' });
      const result = await requestCore('worker_mail', { ...binding, input });
      reply(200, result);
    } catch (error) {
      const code = error.code || (error instanceof SyntaxError ? 'invalid_args' : 'mailbox_not_found');
      reply(code === 'mailbox_not_found' ? 403 : 400, { error: code });
    }
  });
  if (socketPath) server.listen(socketPath);
  else server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let directory;
  try {
    if (socketPath) await chmod(socketPath, 0o600);
    directory = await mkdtemp(path.join(dataDir, '.worker-mail-'));
  } catch (error) {
    server.close();
    throw error;
  }
  const credentials = new Map();
  server.unref();
  function release(taskId) {
    const record = credentials.get(taskId);
    if (!record) return;
    clearTimeout(record.timer);
    credentials.delete(taskId);
    void rm(record.file, { force: true }).catch(() => {});
  }
  return {
    url: socketPath ? 'http://localhost/worker-mail' : 'http://127.0.0.1:' + server.address().port + '/worker-mail',
    socketPath,
    async issue(taskId) {
      release(taskId);
      const token = randomBytes(32).toString('hex');
      const file = path.join(directory, taskId + '-' + randomBytes(8).toString('hex'));
      await writeFile(file, token, { mode: 0o600, flag: 'wx' });
      const timer = setTimeout(() => release(taskId), 600000);
      timer.unref();
      credentials.set(taskId, {file, timer});
      return { token, file };
    },
    release,
    active: taskId => credentials.has(taskId),
    async close() {
      server.close();
      server.closeAllConnections();
      for (const id of credentials.keys()) release(id);
      await rm(directory, { recursive: true, force: true });
    },
  };
}
