#!/usr/bin/env node
import { connectKernel } from '../server/kernel/ipc.mjs';

const command = process.argv[2];
const steps = { status: ['status'], cutover: ['pause', 'activate'], pause: ['pause'], activate: ['activate'],
  'resume-relay': ['resume_relay'], 'rollback-pause': ['rollback_pause'], rollback: ['rollback_pause', 'rollback'],
  'store-pause': ['store_pause'], 'store-activate': ['store_activate'], 'store-resume': ['store_resume'] };
let client;
try {
  if (process.argv.length !== 3 || !Object.hasOwn(steps, command))
    throw Error('Usage: node cli/kernel-cutover.mjs status|cutover|pause|activate|resume-relay|rollback-pause|rollback|store-pause|store-activate|store-resume');
  client = await connectKernel({ timeoutMs: 120000 });
  let result = await client.request('ledger_cutover', { step: 'status' });
  for (const step of steps[command]) {
    if (step === 'rollback_pause' && ['paused', 'rollback'].includes(result.mode) && result.direction === 'relay') continue;
    result = await client.request('ledger_cutover', { step });
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error('kernel-cutover:', error.code || error.message);
  process.exitCode = 1;
} finally { client?.close(); }
