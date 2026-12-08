import { fileURLToPath } from 'node:url';
import { runContractChild } from './child.mjs';

const test = fileURLToPath(new URL('./core.test.mjs', import.meta.url));
const result = runContractChild(['--test', test, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exitCode = result.status ?? 1;
