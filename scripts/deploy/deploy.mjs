#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sourceFingerprint } from '../source-fingerprint.mjs';

const self = fileURLToPath(import.meta.url);
const hex = /^[a-f0-9]{64}$/;
const revision = /^[a-f0-9]{40,64}$/;
const version = /^v\d+$/;
const active = new Set(['STARTING', 'CREATED', 'SUBMITTING', 'ACKNOWLEDGED', 'RUNNING', 'WAITING']);
const checks = 'syntax,imports,page-exports,protocol,app-shell,arch';
const say = (...parts) => console.log(new Date().toISOString(), ...parts);
const insist = (condition, message) => { if (!condition) throw Error(message); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const absolute = value => typeof value === 'string' && path.isAbsolute(value);
const ownFile = file => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile();
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const command = (file, args, options = {}) => execFileSync(file, args, { encoding: 'utf8',
  timeout: 180000, maxBuffer: 24 * 1024 * 1024, ...options });
const systemctl = (...args) => command('systemctl', ['--user', ...args]).trim();

export function readConfig(file) {
  const config = { port: 3939, confirmSeconds: 1800, startupSeconds: 60, stableSeconds: 15,
    ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  insist(absolute(config.worktree) && /^[\w.-]+\.service$/.test(config.service || ''), 'invalid worktree or service');
  insist(['patch', 'checkout'].includes(config.mode) && hex.test(config.fromFingerprint)
    && hex.test(config.toFingerprint), 'invalid mode or fingerprints');
  insist(version.test(config.fromVersion) && version.test(config.toVersion) && integer(config.port, 1, 65535)
    && integer(config.confirmSeconds, 1, 86400) && integer(config.startupSeconds, 2, 300)
    && integer(config.stableSeconds, 1, 120), 'invalid version, port or deadline');
  if (config.mode === 'checkout')
    insist(revision.test(config.fromCommit) && revision.test(config.toCommit), 'checkout requires full commit IDs');
  else for (const patch of [config.forward, config.rollback])
    insist(absolute(patch?.file) && hex.test(patch?.sha256), 'patch mode requires absolute paths and both SHA-256 values');
  if (config.transient) {
    insist(absolute(config.transient.node) && absolute(config.transient.environment)
      && absolute(config.transient.launcher) && typeof config.transient.tunnel === 'boolean', 'invalid transient service launch');
  }
  if (config.acceptance) {
    const { target, computerId, apps, project, core, beforeCore, cases, tokenFile, runner,
      phaseSeconds = 1800, timeout = 150 } = config.acceptance;
    const url = URL.parse(target);
    insist(/^[a-z0-9][a-z0-9-]{2,40}$/.test(config.releaseId || '')
      && url && url.pathname === '/mcp' && !url.username && !url.password && !url.search && !url.hash
      && (url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))
      && /^[\w.-]+$/.test(computerId || '') && /^[a-z,]+$/.test(apps || '')
      && absolute(project) && absolute(tokenFile) && absolute(runner)
      && (!core || /^[a-z.,_]+$/.test(core)) && (!beforeCore || /^[a-z.,_]+$/.test(beforeCore))
      && (!cases || /^[a-z,_]+$/.test(cases))
      && integer(phaseSeconds, 10, 86400) && integer(timeout, 10, 1200), 'invalid acceptance config');
  }
  return config;
}

function showService(service) {
  const keys = ['MainPID', 'InvocationID', 'NRestarts', 'ActiveState', 'Transient', 'WorkingDirectory'];
  const status = Object.fromEntries(systemctl('show', service, ...keys.flatMap(key => ['-p', key]))
    .split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  return { pid: Number(status.MainPID), boot: status.InvocationID, restarts: status.NRestarts,
    active: status.ActiveState === 'active', transient: status.Transient === 'yes', worktree: status.WorkingDirectory };
}

function serves(port, wanted) {
  try {
    const script = command('curl', ['-fsS', '--noproxy', '*', '--max-time', '5', 'http://127.0.0.1:' + port + '/js/core.js']);
    return /\bAPP_VERSION\s*=\s*['"](v\d+)['"]/.exec(script)?.[1] === wanted;
  } catch { return false; }
}

export function readActiveTasks(directory) {
  return fs.readdirSync(directory).filter(name => /^[a-f0-9-]{36}\.json$/.test(name)).flatMap(name => {
    const task = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
    insist(typeof task.state === 'string' && task.task_id === name.slice(0, -5), 'invalid ledger row');
    return active.has(task.state) ? [{ task_id: task.task_id, state: task.state }] : [];
  });
}

function ledgerFor(pid, home) {
  const environment = fs.readFileSync('/proc/' + pid + '/environ', 'utf8');
  const override = environment.split('\0').find(entry => entry.startsWith('RA_MCP_TASKS_DIR='));
  const dir = override ? override.slice('RA_MCP_TASKS_DIR='.length) : path.join(home, '.agent-remote/ra-mcp-tasks-v1');
  insist(absolute(dir), 'relay ledger directory must be absolute');
  return dir;
}

async function restart(config) {
  if (!config.transient) return systemctl('restart', config.service);
  if (systemctl('show', config.service, '-p', 'LoadState', '--value') !== 'not-found')
    systemctl('stop', config.service);
  const until = Date.now() + config.startupSeconds * 1000;
  while (Date.now() < until) {
    const listener = command('ss', ['-Hltn', 'sport = :' + config.port]).trim();
    const unit = systemctl('show', config.service, '-p', 'LoadState', '--value');
    if (!listener && unit === 'not-found') {
      const { node, environment, launcher, tunnel } = config.transient;
      return command('systemd-run', ['--user', '--collect', '--unit=' + config.service,
        '--working-directory=' + config.worktree, '--property=UMask=0077',
        '/usr/bin/env', '-i',
        'XDG_RUNTIME_DIR=' + (process.env.XDG_RUNTIME_DIR || '/run/user/' + process.getuid()),
        node, launcher, 'relay', environment, ...(tunnel ? ['--tunnel'] : [])]);
    }
    await delay(500);
  }
  throw Error('old transient unit or port still in use');
}

function runner(args, seconds, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit', signal, timeout: seconds * 1000 });
    child.on('error', reject);
    child.on('exit', (code, cause) => code === 0 ? resolve() : reject(Error('acceptance exit ' + (cause || code))));
  });
}

async function verifyAcceptance(config, runDir, phase, boot, signal) {
  const options = config.acceptance;
  if (!options) return;
  const candidate = phase === 'candidate';
  const before = phase === 'baseline';
  const tag = (candidate ? 'ra-' : 'pre-') + config.releaseId;
  const args = [options.runner,
    '--target', options.target, '--computer-id', options.computerId, '--apps', options.apps,
    '--project', options.project, '--timeout', String(options.timeout ?? 150), '--token-file', options.tokenFile,
    '--run-id', tag, '--output', path.join(runDir, candidate ? 'acceptance-candidate' : 'acceptance-baseline')];
  if (options.cases) args.push('--cases', options.cases);
  const core = candidate ? options.core : before ? options.beforeCore ?? options.core : 'restart';
  if (core) args.push('--core', core);
  if (!candidate && !before) args.push('--phase', phase, '--boot-id', boot);
  say('ACCEPTANCE', phase);
  await runner(args, options.phaseSeconds ?? 1800, signal);
}

function backup(config, runDir, home) {
  const out = path.join(runDir, 'backup');
  fs.mkdirSync(out, { mode: 0o700 });
  const gitBytes = (...args) => command('git', args, { cwd: config.worktree, encoding: 'buffer' });
  fs.writeFileSync(path.join(out, 'tracked.diff'), gitBytes('diff', '--binary', 'HEAD'));
  fs.writeFileSync(path.join(out, 'index.diff'), gitBytes('diff', '--binary', '--cached', 'HEAD'));
  const names = gitBytes('ls-files', '--others', '--exclude-standard', '-z');
  command('tar', ['-C', config.worktree, '-czf', path.join(out, 'untracked.tar.gz'), '--null', '--verbatim-files-from', '-T', '-'], { input: names });
  // The relay keeps running while state is archived. Skip the deploy evidence tree (it contains this
  // archive) and accept GNU tar's exit 1, which only reports files that changed while being read.
  try {
    command('tar', ['-C', home, '-czf', path.join(out, 'state.tar.gz'), '--warning=no-file-changed',
      '--exclude=.agent-remote/deploy', '--exclude=asr', '--exclude=chat-images', '--exclude=archives',
      '--exclude=*-archive*', '--exclude=*.sock', '.agent-remote']);
  } catch (error) {
    if (error.status !== 1) throw error;
    say('BACKUP_STATE_CHANGED_DURING_READ');
  }
  say('BACKUP', out);
}

export async function switchRelease(config, runDir, platform = {}, signal = new AbortController().signal) {
  const { home = os.homedir(), show = showService, versionAt = serves, restartService = restart,
    requireIdle = pid => readActiveTasks(ledgerFor(pid, home)), acceptance = verifyAcceptance } = platform;
  const git = (...args) => command('git', args, { cwd: config.worktree });
  const fingerprint = async () => (await sourceFingerprint(config.worktree)).diffSha256;
  const getHead = () => git('rev-parse', 'HEAD').trim();
  function getBranch() {
    try { return git('symbolic-ref', '--quiet', '--short', 'HEAD').trim(); }
    catch (error) { if (error.status === 1) return ''; throw error; }
  }
  const pre = show(config.service);
  const activeService = service => service.active && service.pid > 0 && /^[\da-f]{32}$/.test(service.boot || '');
  const idle = () => {
    const current = show(config.service);
    insist(current.pid === pre.pid && current.boot === pre.boot && activeService(current), 'relay generation changed before switch');
    const busy = requireIdle(current.pid);
    say('IN_FLIGHT_COUNT', busy.length);
    if (busy.length) { for (const row of busy) say('IN_FLIGHT', row.task_id, row.state); throw Error('active relay tasks'); }
  };
  async function stable(wanted, previousBoot) {
    const deadline = Date.now() + config.startupSeconds * 1000;
    while (Date.now() < deadline) {
      const first = show(config.service);
      if (activeService(first) && first.boot !== previousBoot && versionAt(config.port, wanted)) {
        await delay(config.stableSeconds * 1000);
        const now = show(config.service);
        insist(now.active && now.pid === first.pid && now.boot === first.boot && now.restarts === first.restarts
          && versionAt(config.port, wanted), 'relay failed stability check');
        say('STABLE', 'pid=' + now.pid, 'boot=' + now.boot, 'restarts=' + now.restarts);
        return now;
      }
      await delay(500);
    }
    throw Error('relay health deadline');
  }

  let changed = false, restartAttempted = false;
  const tree = fs.realpathSync(config.worktree);
  insist(fs.realpathSync(git('rev-parse', '--show-toplevel').trim()) === tree, 'worktree must be a Git root');
  insist(activeService(pre) && pre.worktree && fs.realpathSync(pre.worktree) === tree
    && !!config.transient === pre.transient && versionAt(config.port, config.fromVersion), 'unexpected initial relay service');
  insist(await fingerprint() === config.fromFingerprint, 'old source fingerprint mismatch');

  let fromBranch = '', forward, reverse;
  if (config.mode === 'patch') {
    const copy = (name, patch) => {
      const bytes = fs.readFileSync(patch.file);
      insist(sha(bytes) === patch.sha256, name + ' SHA-256 mismatch');
      const destination = path.join(runDir, name + '.patch');
      fs.writeFileSync(destination, bytes, { mode: 0o600, flag: 'wx' });
      return destination;
    };
    forward = copy('forward', config.forward);
    reverse = copy('rollback', config.rollback);
    git('apply', '--check', forward);
    git('apply', '--check', '--reverse', reverse);
  } else {
    fromBranch = getBranch();
    insist(getHead() === config.fromCommit && !git('status', '--porcelain', '--untracked-files=no').trim(), 'unexpected or dirty checkout');
    insist(git('rev-parse', '--verify', config.toCommit + '^{commit}').trim() === config.toCommit, 'target commit unavailable locally');
  }
  if (config.transient) {
    fs.accessSync(config.transient.node, fs.constants.X_OK);
    fs.accessSync(config.transient.launcher, fs.constants.R_OK);
    fs.accessSync(config.transient.environment, fs.constants.R_OK);
  }
  idle();
  const check = () => signal.throwIfAborted();
  try {
    check();
    await acceptance(config, runDir, 'baseline', pre.boot, signal);
    await acceptance(config, runDir, 'before-restart', pre.boot, signal);
    backup(config, runDir, home);
    check();
    idle();
    insist(await fingerprint() === config.fromFingerprint, 'source changed during preflight');
    if (config.mode === 'patch') git('apply', forward);
    else git('switch', '--quiet', '--detach', config.toCommit);
    changed = true;
    insist(await fingerprint() === config.toFingerprint, 'target source fingerprint mismatch');
    if (config.mode === 'patch') git('apply', '--check', reverse);
    command(process.execPath, ['scripts/check.mjs', '--only', checks], { cwd: config.worktree, stdio: 'inherit' });
    check();
    idle();
    restartAttempted = true;
    await restartService(config);
    const next = await stable(config.toVersion, pre.boot);
    await acceptance(config, runDir, 'after-restart', next.boot, signal);
    await acceptance(config, runDir, 'candidate', next.boot, signal);
    say('WAITING_CONFIRM', path.join(runDir, 'confirm'));
    const deadline = Date.now() + config.confirmSeconds * 1000;
    while (Date.now() < deadline) {
      check();
      if (ownFile(path.join(runDir, 'rollback'))) throw Error('operator requested rollback');
      const current = show(config.service);
      insist(current.active && current.boot === next.boot && current.pid === next.pid
        && current.restarts === next.restarts, 'relay changed while awaiting confirmation');
      const approval = path.join(runDir, 'confirm');
      if (ownFile(approval) && fs.readFileSync(approval, 'utf8').trim() === config.toFingerprint) {
        insist(await fingerprint() === config.toFingerprint && versionAt(config.port, config.toVersion), 'relay changed before confirmation');
        say('CONFIRMED', config.toFingerprint);
        return 0;
      }
      await delay(500);
    }
    throw Error('confirmation deadline expired');
  } catch (error) {
    if (!changed) throw error;
    say('ROLLBACK', error.message);
    try {
      if (config.mode === 'patch') {
        // Undo the exact artifact that was applied. An independently supplied
        // rollback can pass on the old tree yet fail after applying the forward patch.
        git('apply', '--check', '--reverse', forward);
        git('apply', '--reverse', forward);
      } else {
        if (fromBranch) {
          insist(git('rev-parse', 'refs/heads/' + fromBranch).trim() === config.fromCommit, 'original branch moved');
          git('switch', '--quiet', fromBranch);
        } else {
          insist(!getBranch() && getHead() === config.toCommit, 'checkout changed during deployment');
          git('switch', '--quiet', '--detach', config.fromCommit);
        }
      }
      insist(await fingerprint() === config.fromFingerprint, 'rollback source fingerprint mismatch');
      if (restartAttempted) {
        const prior = show(config.service).boot;
        await restartService(config);
        await stable(config.fromVersion, prior);
      }
      say('ROLLED_BACK', config.fromFingerprint);
      return 1;
    } catch (cause) { say('ROLLBACK_FAILED', cause.message); return 2; }
  }
}

async function main([action, value]) {
  const home = os.homedir();
  if (action === 'worker') {
    const controller = new AbortController();
    for (const event of ['SIGTERM', 'SIGINT'])
      process.on(event, () => controller.abort(Error('deployment interrupted')));
    return switchRelease(readConfig(path.join(value, 'config.json')), value, {}, controller.signal);
  }
  if (action !== 'start' || !value) {
    console.log('Usage: node scripts/deploy/deploy.mjs start deployment.json');
    return action === '--help' ? 0 : 1;
  }
  const config = readConfig(value);
  const parent = path.join(home, '.agent-remote/deploy');
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const directory = fs.mkdtempSync(path.join(parent, 'release-'));
  fs.chmodSync(directory, 0o700);
  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify(config), { mode: 0o600 });
  const stagedWorker = path.join(directory, 'worker', 'deploy.mjs');
  fs.mkdirSync(path.dirname(stagedWorker), { mode: 0o700 });
  fs.copyFileSync(self, stagedWorker);
  fs.copyFileSync(fileURLToPath(new URL('../source-fingerprint.mjs', import.meta.url)), path.join(directory, 'source-fingerprint.mjs'));
  const log = path.join(directory, 'switch.log');
  fs.closeSync(fs.openSync(log, 'wx', 0o600));
  const unit = 'ra-deploy-' + config.service.slice(0, -'.service'.length);
  command('systemd-run', ['--user', '--unit=' + unit, '--collect', '--property=Type=exec',
    '--property=UMask=0077', '--property=TimeoutStopSec=300',
    '--property=StandardOutput=append:' + log, '--property=StandardError=inherit',
    process.execPath, stagedWorker, 'worker', directory]);
  console.log(JSON.stringify({ unit, directory, log }));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  main(process.argv.slice(2)).then(code => { process.exitCode = code; })
    .catch(error => { say('ABORT', error.message); process.exitCode = 1; });
