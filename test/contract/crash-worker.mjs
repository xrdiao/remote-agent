import fs from 'node:fs';
import { openExecutionCore } from '../../server/core/lifecycle.mjs';
import { createCoreInterface } from '../../server/core/index.mjs';

const [data, receiptFile, serialized] = process.argv.slice(2);
const params = JSON.parse(serialized);
const core = openExecutionCore(data);
const contract = createCoreInterface({
  authorize: () => ({ scope: 'ra:read ra:control', role: 'driver' }),
  drivers: {
    verify: (row, request) => row.id === params.operation_id && request.attempt_id === 'original-attempt',
    execute() {
      fs.writeFileSync(receiptFile, JSON.stringify({ state: 'ACCEPTED', native_message_id: 'before-kill', executions: 1 }),
        { flag: 'wx', mode: 0o600 });
      process.send('driver-accepted');
      return new Promise(() => {});
    },
  },
});
try { await contract.request('driver_execute', params); }
finally { contract.close(); core.close(); }
