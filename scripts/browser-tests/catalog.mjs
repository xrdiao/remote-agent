import { extraBlocks } from './coverage-extra.mjs';
import connection from './blocks/connection.mjs';
import overview from './blocks/overview.mjs';
import overviewExternal from './blocks/overview-external-extra.mjs';
import overviewAttention from './blocks/overview-attention-extra.mjs';
import sessions from './blocks/sessions.mjs';
import composer from './blocks/composer.mjs';
import conversation from './blocks/conversation.mjs';
import generatedImages from './blocks/generated-images.mjs';
import models from './blocks/models.mjs';
import questions from './blocks/questions.mjs';
import files from './blocks/files.mjs';
import terminal from './blocks/terminal.mjs';
import fusion from './blocks/fusion.mjs';
import fusionDetails from './blocks/fusion-details.mjs';
import client from './blocks/client.mjs';
import stress from './blocks/stress.mjs';
import execution from './blocks/execution.mjs';
import executionNativeFifo from './blocks/execution-native-fifo.mjs';
import claude from './blocks/claude.mjs';

const legacyApps = ['codex', 'cursor', 'devin', 'opencode'];
export const apps = [...legacyApps, 'claude'];
export const blocks = { connection, overview: [...overview, ...overviewExternal, ...overviewAttention], sessions, composer, execution: [...execution, ...executionNativeFifo], conversation: [...conversation, generatedImages],
  models, questions, files, terminal, fusion: [...fusion, ...fusionDetails], client, stress, claude };
const extraCaseIds = new Set();
for (const [block, cases] of Object.entries(extraBlocks)) {
  blocks[block] = [...blocks[block], ...cases];
  for (const test of cases) extraCaseIds.add(test.id);
}
export const catalog = Object.entries(blocks).flatMap(([block, cases]) => cases.map(test => ({ ...test, block })));

const composerWorkflow = new Set([
  'composer.drafts', 'composer.send', 'composer.fold', 'composer.card-send', 'composer.long-history', 'composer.image-only',
]);
const sessionWorkflow = new Set(['sessions.project', 'sessions.rename', 'sessions.fork', 'sessions.batch']);
const longConversation = new Set([
  'conversation.codex-empty-reasoning', 'conversation.touch-scroll', 'conversation.history', 'conversation.details',
]);
const fileEditor = new Set(['files.editor', 'files.hidden', 'files.invalid-path']);
const timedGeneration = new Set(['execution.generating-navigation', 'execution.live-stats']);

function scheduling(test, app) {
  const { id, block, mode } = test;
  if (mode === 'manual' || extraCaseIds.has(id)) return {};
  if (id.startsWith('fusion.advanced.')) return {};
  if (id === 'fusion.resume') return { workflow: 'fusion-workspace', dependsOn: ['fusion.create', 'fusion.stop'] };
  if (block === 'fusion' && mode !== 'read') return { workflow: 'fusion-workspace',
    ...(id === 'fusion.create' ? {} : { dependsOn: ['fusion.create'] }) };
  if (timedGeneration.has(id) && ['codex', 'cursor'].includes(app))
    return { workflow: 'generation-navigation', sharedRun: true };
  if (composerWorkflow.has(id)) return { workflow: 'composer-a-b' };
  if (sessionWorkflow.has(id)) return { workflow: 'session-a-b' };
  if (id === 'files.native-references' || id === 'files.references')
    return { workflow: 'file-references', ...(id === 'files.references' ? { dependsOn: ['files.native-references'] } : {}) };
  if (block === 'terminal') return { workflow: 'terminal' };
  if (longConversation.has(id)) return { workflow: 'long-conversation' };
  if (fileEditor.has(id)) return { workflow: 'file-editor' };
  return {};
}

export function plan(options) {
  return catalog.filter(test => (!options.blocks.length || options.blocks.includes(test.block))
    && (!options.cases.length || options.cases.includes(test.id)))
    .flatMap(test => (test.apps ? (test.apps === true ? legacyApps : test.apps).filter(app => options.apps.includes(app)) : [null])
      .map(app => ({ ...test, app, schedule: scheduling(test, app) })));
}
export function enabled(test, suite) {
  return suite === 'stress' ? test.mode === 'stress' : suite === 'full' ? !['stress', 'manual'].includes(test.mode)
    : suite === 'workflow' ? ['read', 'write'].includes(test.mode) : test.mode === 'read';
}
