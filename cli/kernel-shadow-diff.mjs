#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { kernelShadowDiff } from '../server/integrations/ra-mcp/kernel-shadow-diff.mjs';

try {
  const { values } = parseArgs({ options: {
    device: { type: 'string' }, principal: { type: 'string' }, project: { type: 'string' }, socket: { type: 'string' },
  } });
  if (!values.device || !values.principal) {
    throw Error('Usage: npm run kernel_shadow_diff -- --device DEVICE_ID --principal CLIENT_ID [--project PATH] [--socket PATH]');
  }
  const result = await kernelShadowDiff({ deviceId: values.device, principalId: values.principal,
    projectPath: values.project && realpathSync(values.project), socketPath: values.socket });
  console.log(JSON.stringify(result, null, 2));
  if (result.differences.length || Object.keys(result.shadow_issues).length) process.exitCode = 1;
} catch (error) {
  console.error('kernel_shadow_diff:', error.code || error.message);
  process.exitCode = 2;
}
