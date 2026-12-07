import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const templates = { relay: 'remote-agent.service', opencode: 'opencode.service', kernel: 'ra-kernel.service' };
const escapeSpecifiers = value => value.replaceAll('%', '%%');

function absolute(value, label) {
  if (typeof value !== 'string' || !path.posix.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value))
    throw Error(label + ' must be an absolute path without control characters');
  return value;
}

export function renderService(kind, options) {
  if (!Object.hasOwn(templates, kind) || !options || typeof options !== 'object' || Array.isArray(options))
    throw Error('invalid service template inputs');
  const allowed = kind === 'kernel' ? ['node', 'worktree']
    : ['node', 'launcher', 'config', ...(kind === 'relay' ? ['worktree', 'tunnel'] : [])];
  if (Object.keys(options).some(key => !allowed.includes(key)))
    throw Error('unknown service template option');
  const { node = process.execPath, launcher = fileURLToPath(new URL('./service-env.mjs', import.meta.url)),
    config, worktree, tunnel = false } = options;
  if (typeof tunnel !== 'boolean') throw Error('tunnel must be a boolean');
  const directory = kind !== 'opencode' ? absolute(worktree, 'worktree') : '';
  if (directory.trimEnd() !== directory || directory.endsWith('\\'))
    throw Error('invalid service working directory');

  const word = (value, label) => JSON.stringify(escapeSpecifiers(absolute(value, label)));
  const values = { NODE: word(node, 'node'),
    ...(kind !== 'kernel' && { LAUNCHER: word(launcher, 'launcher'), CONFIG: word(config, 'config') }),
    ...(kind !== 'opencode' && { WORKTREE: escapeSpecifiers(directory) }),
    ...(kind === 'relay' && { TUNNEL: tunnel ? ' --tunnel' : '' }) };
  const template = readFileSync(new URL('systemd/' + templates[kind], import.meta.url), 'utf8');
  return template.replace(/@([A-Z]+)@/g, (_token, key) => {
    if (!Object.hasOwn(values, key)) throw Error('unknown service template placeholder: ' + key);
    return values[key];
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [, , kind, file, ...extra] = process.argv;
    if (!file || extra.length) throw Error('Usage: node scripts/deploy/render-service.mjs relay|opencode|kernel INPUT.json');
    process.stdout.write(renderService(kind, JSON.parse(readFileSync(file, 'utf8'))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
