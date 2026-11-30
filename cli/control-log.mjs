import { recentControls } from '../server/control-log.mjs';

try {
  console.log(JSON.stringify(recentControls(), null, 2));
} catch {
  console.error('无法读取本机操控日志');
  process.exitCode = 1;
}
