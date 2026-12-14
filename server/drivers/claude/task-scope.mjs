import fs from 'node:fs';
import path from 'node:path';
import { insidePath } from '../../../lib/platform.mjs';

export function scopedClaudeOptions(options, scope) {
  const root = fs.realpathSync(options.cwd);
  const checkedPath = value => {
    if (typeof value !== 'string' || !value || /[*?\[\]\0]/.test(value)) return;
    const resolved = path.resolve(root, value);
    if (!insidePath(root, resolved)) return;
    let cursor = root;
    for (const part of path.relative(root, resolved).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part);
      if (fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) return;
    }
    return resolved;
  };
  const entries = scope.paths.map(name => {
    const target = checkedPath(name);
    if (!target) throw Error('native_task_scope_unconfirmed');
    return { target, directory: name.endsWith('/') || fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() };
  });
  const edits = scope.access === 'write' ? ['Edit','Write'] : [];
  const tools = ['Read','AskUserQuestion', ...edits];
  return { ...options, settingSources: [], permissionMode: 'default', strictMcpConfig: true, mcpServers: {}, tools,
    hooks: { PreToolUse: [{ hooks: [async ({ tool_name: name, tool_input: input }) => {
      let permissionDecision = 'deny';
      try {
        if (name === 'AskUserQuestion') return { continue: true };
        const candidate = checkedPath(input?.file_path);
        if (candidate && tools.includes(name) && entries.some(entry =>
          entry.directory ? insidePath(entry.target, candidate) : candidate === entry.target)) {
          if (name === 'Read') return { continue: true };
          permissionDecision = 'ask';
        }
      } catch {}
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision,
        permissionDecisionReason: 'RD Core scoped task' } };
    }] }] },
  };
}
