import composer from './blocks/composer-image-extra.mjs';
import connection from './blocks/connection-extra.mjs';
import pairing from './blocks/connection-pairing-extra.mjs';
import conversation from './blocks/conversation-extra.mjs';
import generatedImages from './blocks/generated-images.mjs';
import files from './blocks/files-extra.mjs';
import fusion from './blocks/fusion-extra.mjs';
import fusionDurability from './blocks/fusion-durability-extra.mjs';
import models from './blocks/models-extra.mjs';
import questions from './blocks/questions-extra.mjs';
import sessions from './blocks/sessions-extra.mjs';
import stress from './blocks/stress-extra.mjs';
import terminal from './blocks/terminal-extra.mjs';
import notices from './blocks/client-notices-extra.mjs';
import visual from './blocks/client-visual-extra.mjs';

const progressive = { ...generatedImages, id: 'conversation.progressive-image',
  title: '真实原生生图过程帧与同条目最终图', apps: ['codex', 'cursor'],
  run: (c, app) => generatedImages.run(c, app, { requireProgressive: true }) };

export const extraBlocks = { composer, connection: [...connection, ...pairing], conversation: [...conversation, progressive], files,
  fusion: [...fusion, ...fusionDurability], models, questions, sessions, stress, terminal, client: [...notices, ...visual] };

const blockFiles = {
  'composer-image': composer, connection, 'connection-pairing': pairing, conversation, files, fusion,
  'fusion-durability': fusionDurability, models, questions, sessions, stress, terminal, 'client-notices': notices, 'client-visual': visual,
};
const ids = cases => cases.map(row => row.id);
const rules = [
  [/^app\/js\/image-editor\.js$/, ['composer.image-editor']],
  [/^app\/js\/(?:composer|composer-operations|command-transport)\.js$|^server\/(?:ws\/send-lifecycle|page\/composer)\./,
    [...ids(composer), 'connection.unknown-send-resume', 'connection.offline-draft']],
  [/^app\/js\/(?:history|chat|markdown|source-ref)\.js$|^server\/(?:chat-images|codex\/images|page\/chat)(?:[.-]|$)/, [...ids(conversation), progressive.id]],
  [/^app\/js\/(?:session-selection|overview)\.js$|^server\/(?:overview|native-windows|session\/navigation|agent\/projects)\.mjs$/, ids(sessions)],
  [/^app\/js\/(?:sheets|approval)\.js$|^server\/(?:apps\/capabilities\/|apps\/codex\/model-settings\.mjs$)/,
    [...ids(models), ...ids(questions)]],
  [/^server\/apps\/(?:codex|cursor|devin|opencode)\.mjs$/, [...ids(models), ...ids(questions)]],
  [/^app\/js\/(?:files|transfer|ui-helpers)\.js$|^server\/http\/(?:files|transfer)(?:[/.]|$)|^(?:server\/(?:agent\/files|file-preview)|lib\/files)\.mjs$/, ids(files)],
  [/^app\/js\/terminal\.js$|^server\/(?:terminal|terminal-service)(?:[/.]|$)/, ids(terminal)],
  [/^app\/js\/fusion\.js$|^server\/fusion\//, ids(extraBlocks.fusion)],
  [/^app\/js\/(?:notify|push)\.js$|^app\/push-sw\.js$|^lib\/notify\.mjs$/, ids(notices)],
  [/^app\/js\/(?:screen|mode)\.js$|^server\/visual\/|^server\/session\/subscriptions\.mjs$/, ids(visual)],
  [/^app\/(?:approve\.html|js\/(?:approval|scanner|auth|gate)\.js)$|^lib\/auth\.mjs$|^server\/http\/(?:api|pairing[^/]*)\.mjs$|^scripts\/browser-tests\/pairing-device\.mjs$/, ids(pairing)],
  [/^app\/(?:sw\.js|index\.html|js\/(?:core|net|computer-connection|connection-resume|desktop-operations|relay-events)\.js)$|^server\/(?:operations|routes|ws\/recovery)\.mjs$|^scripts\/browser-tests\/official-page\.mjs$/, ids(connection)],
  [/^app\/js\/(?:screen|mode|session-selection|connection-resume)\.js$/, ids(stress)],
];

export function extraCasesForPath(file) {
  if (file === 'scripts/browser-tests/official.mjs') return [...ids(stress), 'stress.open', 'stress.menus', 'stress.last-target',
    'sessions.cross-app-same-name-stress', 'files.preview-repeat'];
  if (file === 'scripts/browser-tests/blocks/generated-images.mjs') return [progressive.id];
  const basename = /^scripts\/browser-tests\/blocks\/([\w-]+)-extra\.mjs$/.exec(file)?.[1];
  if (basename && blockFiles[basename]) return ids(blockFiles[basename]);
  if (file === 'scripts/browser-tests/coverage-extra.mjs') return Object.values(extraBlocks).flatMap(ids);
  return rules.flatMap(([pattern, cases]) => pattern.test(file) ? cases : []);
}
