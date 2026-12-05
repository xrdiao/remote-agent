import fs from 'node:fs';
import { createInterface } from 'node:readline';

if (process.argv[2] !== '--remote-debugging-pipe' || process.env.AGY_DESKTOP_FIXTURE_ENV !== 'preserved') process.exit(20);
const input = fs.createReadStream(null, { fd: 3 });
const output = fs.createWriteStream(null, { fd: 4 });
let pending = '';
input.on('data', bytes => {
  pending += bytes;
  let end;
  while ((end = pending.indexOf('\0')) >= 0) {
    const { id, method } = JSON.parse(pending.slice(0, end));
    pending = pending.slice(end + 1);
    const result = method === 'Browser.getVersion' ? { protocolVersion: '1.3', product: 'fixture' } :
      method === 'Target.getTargets' ? { targetInfos: [] } : {};
    output.write(JSON.stringify({ id, result }) + '\0');
  }
});
const hold = createInterface({ input: process.stdin });
input.on('end', () => hold.close());
