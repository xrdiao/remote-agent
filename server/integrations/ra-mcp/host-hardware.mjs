import os from 'node:os';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { workspaceRoot } from './workspace.mjs';

const execute = promisify(execFile);
const short = (value, max = 160) => typeof value === 'string' ? value.trim().slice(0, max).toWellFormed() : '';

function cpuTicks(cpus) {
  return cpus.reduce(([idle, total], { times }) => [idle + times.idle, total + Object.values(times).reduce((a, b) => a + b, 0)], [0, 0]);
}

async function readGpu(exec) {
  try {
    const { stdout } = await exec('nvidia-smi', ['--query-gpu=name,memory.total,memory.used,utilization.gpu', '--format=csv,noheader,nounits'],
      { timeout: 1100, maxBuffer: 32768, windowsHide: true, encoding: 'utf8' });
    const number = text => /^\d+$/.test(text || '') ? Number(text) : null;
    return stdout.trim().split(/\r?\n/).slice(0, 16).flatMap(line => {
      const columns = line.split(',').map(value => value.trim());
      if (columns.length < 4) return [];
      const [memory_total_mib, memory_used_mib, utilization_pct] = columns.splice(-3).map(number);
      const name = short(columns.join(', '));
      return name ? [{ name, memory_total_mib, memory_used_mib, utilization_pct }] : [];
    });
  } catch { return []; }
}

async function memoryAvailable(system) {
  if (system.platform() === 'linux') {
    const info = await fs.readFile('/proc/meminfo', 'utf8').catch(() => '');
    const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(info);
    if (match) return Number(match[1]) * 1024;
  }
  return system.freemem();
}

export async function readHardware({ system = os, exec = execute, statfs = fs.statfs, root = workspaceRoot } = {}) {
  const cpus = system.cpus(), [idle, total] = cpuTicks(cpus);
  const [gpu, disk, sample, available_bytes] = await Promise.all([
    readGpu(exec),
    Promise.resolve().then(() => statfs(root())).then(info => ({ total_bytes: info.blocks * info.bsize,
      available_bytes: info.bavail * info.bsize }), () => null),
    delay(100).then(() => cpuTicks(system.cpus())),
    memoryAvailable(system),
  ]);
  const load = sample[1] > total ? Math.round(100 * (1 - (sample[0] - idle) / (sample[1] - total))) : null;
  return { cpu: { logical_cores: cpus.length, available_cores: system.availableParallelism(),
    utilization_pct: load == null ? null : Math.max(0, Math.min(100, load)), load_average: system.platform() === 'win32' ? null : system.loadavg() },
    memory: { total_bytes: system.totalmem(), available_bytes }, disk, gpu };
}
