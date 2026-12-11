import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { executionPrinciples, managedPrinciplesBegin as begin, managedPrinciplesEnd as end,
  nativePrinciplesFile } from '../lib/agent-execution-principles.mjs';

const block = [begin, executionPrinciples, end].join('\n');
const targets = ['codex', 'claude', 'opencode', 'cursor', 'devin', 'agy'].map(app => nativePrinciplesFile(app));
const priorPrinciples = 'b8f5ef809df33a8dbce56fd02272a1d75b32a273f9bccfc9519a722996fc0788';
const digest = text => createHash('sha256').update(text.trim()).digest('hex');
for (const file of targets) {
  let previous;
  try { previous = await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') continue; throw error; }
  const start = previous.indexOf(begin);
  const stop = previous.indexOf(end);
  if ((start < 0) !== (stop < 0) || stop >= 0 && stop < start
      || previous.indexOf(begin, start + 1) >= 0 || previous.indexOf(end, stop + 1) >= 0)
    throw Error('Unmatched managed instruction markers in ' + file);
  const prefix = start < 0 ? previous : previous.slice(0, start);
  const body = digest(prefix) === priorPrinciples ? '' : prefix;
  const gap = !body || body.endsWith('\n\n') ? '' : body.endsWith('\n') ? '\n' : '\n\n';
  const next = body + gap + block + (stop < 0 ? '\n' : previous.slice(stop + end.length));
  if (next !== previous && process.argv.includes('--apply')) await writeFile(file, next);
  console.log((next === previous ? 'current ' : 'managed ') + file);
}
