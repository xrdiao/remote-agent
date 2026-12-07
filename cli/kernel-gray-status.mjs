#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { grayStatus } from '../server/kernel/gray-status.mjs';

try {
  const { values } = parseArgs({ options: {
    'kernel-unit': { type: 'string' }, socket: { type: 'string' },
  } });
  const result = await grayStatus({ kernelUnit: values['kernel-unit'], socketPath: values.socket });
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error('kernel-gray-status:', error.code || error.message);
  process.exitCode = 1;
}
