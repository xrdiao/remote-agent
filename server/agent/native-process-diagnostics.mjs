import { createHash } from 'node:crypto';
import path from 'node:path';
import { agentDefinitions } from '../agents/definitions.mjs';

const stages = new Set(['resolve_executable', 'spawn', 'initialize', 'session_load', 'session_list',
  'session_new', 'session_close', 'prompt', 'settings', 'rpc', 'disconnect', 'close']);
const outcomes = new Set(['failed', 'timeout', 'interrupted', 'closed', 'acknowledged']);
const mutationMethods = new Set(['session/set_config_option', 'session/set_mode', 'session/archive',
  '_cognition.ai/session/rename', 'session/close']);
export const acpMutationMethod = method => mutationMethods.has(method);
const signals = new Set(['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGBUS',
  'SIGFPE', 'SIGKILL', 'SIGUSR1', 'SIGSEGV', 'SIGUSR2', 'SIGPIPE', 'SIGALRM', 'SIGTERM', 'SIGBREAK']);
const systemCodes = new Set(['ENOENT', 'EACCES', 'EPERM', 'EPIPE', 'EINVAL', 'EAGAIN', 'ENOMEM', 'EMFILE', 'ENOEXEC']);
const executables = new Set(Object.values(agentDefinitions).flatMap(entry =>
  (entry.diagnostics?.acpExecutables || []).flatMap(name => [name, name + '.exe'])));
const executableLabels = new Set([...executables, 'configured launcher', 'discovered launcher']);
const versionSources = new Set(['version_command', 'acp_initialize']);
const stderrPatterns = [
  [/authenticat|sign[ -]?in|log[ -]?in/i, 'authentication message'],
  [/permission denied|access denied|\b(?:EACCES|EPERM)\b/i, 'permission denied'],
  [/command not found|no such file|\bENOENT\b/i, 'executable or file not found'],
  [/module.not.found|cannot find module|shared librar/i, 'dependency unavailable'],
  [/out of memory|heap limit|\bENOMEM\b/i, 'memory limit'],
  [/broken pipe|\bEPIPE\b/i, 'broken pipe'],
  [/unsupported protocol|protocol version|invalid frame|json.?rpc/i, 'protocol diagnostic'],
];
const stderrLabels = new Set([...stderrPatterns.map(([, label]) => label), 'unclassified output omitted']);
const version = value => typeof value === 'string' && /^(?:\d{1,9}\.){2}\d{1,9}(?:-(?:alpha|beta|rc|dev)(?:[.-]\d{1,6})?)?$/.test(value)
  ? value : undefined;

export function acpStage(method) {
  const stage = typeof method === 'string' && ({
    initialize: 'initialize', 'session/load': 'session_load', 'session/list': 'session_list',
    'session/new': 'session_new', 'session/close': 'session_close', 'session/prompt': 'prompt',
    'session/set_config_option': 'settings', 'session/set_mode': 'settings',
  })[method];
  return stages.has(stage) ? stage : 'rpc';
}

export function executableObservation(file, protectedPath) {
  const name = typeof file === 'string' && path.basename(file);
  return {
    runtime: 'cli',
    ...(typeof protectedPath === 'boolean' && { protected: protectedPath }),
    ...(name && { executable: executables.has(name) ? name : protectedPath ? 'configured launcher' : 'discovered launcher',
      executable_id: createHash('sha256').update(file).digest('hex').slice(0, 16) }),
  };
}

// Preserve the order of recognizable diagnostics. Arbitrary stderr can contain
// prompt text, local paths and credentials, so raw lines never leave the pipe.
export function appendAcpStderr(tail, text) {
  const labels = String(text).slice(-4096).split(/\r?\n/).filter(line => line.trim()).map(line =>
    stderrPatterns.find(([pattern]) => pattern.test(line))?.[1] || 'unclassified output omitted');
  return [...tail, ...labels].slice(-8);
}

export function boundedAcpDiagnostic(input = {}) {
  const result = {};
  if (input.runtime === 'cli') result.runtime = 'cli';
  if (typeof input.protected === 'boolean') result.protected = input.protected;
  if (executableLabels.has(input.executable)) result.executable = input.executable;
  if (typeof input.executable_id === 'string' && /^[a-f0-9]{16}$/.test(input.executable_id)) result.executable_id = input.executable_id;
  if (version(input.cli_version) && versionSources.has(input.version_source)) {
    result.cli_version = input.cli_version;
    result.version_source = input.version_source;
  }
  if (version(input.acp_agent_version)) result.acp_agent_version = input.acp_agent_version;
  if (acpMutationMethod(input.native_method)) result.native_method = input.native_method;
  if (stages.has(input.stage)) result.stage = input.stage;
  if (outcomes.has(input.outcome)) result.outcome = input.outcome;
  if (systemCodes.has(input.system_code)) result.system_code = input.system_code;
  if (signals.has(input.signal)) result.signal = input.signal;
  for (const key of ['exit_code', 'rpc_code']) {
    if (Number.isInteger(input[key]) && Math.abs(input[key]) <= 0x7fffffff) result[key] = input[key];
  }
  if (Array.isArray(input.stderr_tail)) {
    const lines = input.stderr_tail.slice(-8).filter(line => stderrLabels.has(line));
    if (lines.length) result.stderr_tail = lines;
  }
  return result;
}
