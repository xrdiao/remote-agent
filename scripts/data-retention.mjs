#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runRetentionCli } from '../server/core/maintenance.mjs';

export { planRetention } from '../server/core/maintenance.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  runRetentionCli().catch(error => { console.error(error.message); process.exitCode = 1; });
