const [origin, ...extra] = process.argv.slice(2);
try {
  const target = new URL(origin);
  if (target.origin !== origin || extra.length || !(target.protocol === 'https:' ||
      target.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)))
    throw Error('用法为 RD_COMMAND_TOKEN=<OAuth access token> node cli/command.mjs <Relay 或 Hub origin>，从 stdin 读取命令 JSON');
  const token = process.env.RD_COMMAND_TOKEN ?? process.env.RA_COMMAND_TOKEN;
  if (!token || !/^[A-Za-z0-9_-]{20,160}$/.test(token)) throw Error('需要设置 RD_COMMAND_TOKEN');
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk.toString();
    if (raw.length > 224 * 1024) throw Error('命令过大');
  }
  const input = JSON.parse(raw);
  const response = await fetch(target.origin + '/api/command', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(70000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  const result = await response.json();
  console.log(JSON.stringify(result));
  if (!response.ok || result.error) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
