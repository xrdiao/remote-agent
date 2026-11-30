import { changedPaths } from '../source-fingerprint.mjs';
import { apps, blocks, catalog } from './catalog.mjs';
import { extraCasesForPath } from './coverage-extra.mjs';
import overviewExternal from './blocks/overview-external-extra.mjs';
import overviewAttention from './blocks/overview-attention-extra.mjs';
import fusionDetails from './blocks/fusion-details.mjs';

const attachmentCases = ['composer.image-only', 'composer.attachments-and-errors', 'composer.attachments-cancel', 'composer.attachments-and-errors-cross-agent'];
const agentCases = ['overview.card', 'models.read', 'composer.send', ...attachmentCases, 'execution.stop'];
const pairingCases = ['connection.pairing-device', 'connection.pairing-device.2fa', 'connection.pairing-device.online-invitation'];
const notificationCases = ['client.notifications', 'client.notifications-delivery', 'client.notifications-click'];
const sharedSmoke = ['connection.ready', 'client.version', 'overview.levels'];
const conversationCases = ['conversation.body', 'composer.send', 'execution.generating-navigation', 'questions.answer'];
const richCases = ['conversation.generated-images', 'conversation.rich-rendering'];
const renderingCases = [...conversationCases, ...richCases, 'conversation.tasks'];
const overviewStates = catalog.filter(test => test.block === 'overview'
  && /^(?:overview\.(?:.*transitions|status-source-recovery|card-stop|native-.+|waiting-.+))$/.test(test.id)).map(test => test.id);
const overviewSources = /^(?:app\/(?:app\.css|js\/(?:overview|sheets|relay-events|computer-connection|connection-resume|history|composer-operations)\.js)|lib\/session-library\.mjs|server\/(?:overview|routes|native-windows|apps\/(?:codex|opencode|cursor|devin)|(?:codex|opencode)\/state)\.mjs|server\/page\/agents\.js|server\/integrations\/ra-mcp\/native-apps\.mjs|scripts\/browser-tests\/(?:overview-state-checks|blocks\/overview[^/]*|catalog)\.mjs)$/;
const modelCases = ['models.change', 'models.codex-permissions', 'models.codex-menu', 'models.effort-roundtrip',
  'models.fast-roundtrip', 'models.opencode-permission-roundtrip', 'models.native-settings-navigation'];
const nativeDispatchCases = ['composer.send', 'composer.queue', 'execution.queue-delivery', 'execution.queue-now',
  'execution.stop', 'execution.steer', 'connection.unknown-send-resume'];
const raDispatch = /^server\/(?:agent\/(?:dispatch-capacity|task-routing|native-task-signals|new-task-approval)|integrations\/ra-mcp\/(?:tasks|native-apps|native-task-adapter)|fusion\/(?:scheduler|runner|task-events))\.mjs$/;
const nonBrowserDispatch = 'RA 自动容量、MCP 提交边界和原生终态须按相应独立验收用例取证';
const appSource = /^server\/(?:apps\/(codex|cursor|devin|opencode)(?=[/.-]|$)|(codex|opencode)\/|page\/(?:chat-)?(codex|cursor|devin|opencode)(?=[.-]|$))/;
const blockSource = /^scripts\/browser-tests\/blocks\/([^/]+)\.mjs$/;
const separateBlockSources = {
  'overview-external-extra': overviewExternal.map(row => row.id),
  'overview-attention-extra': overviewAttention.map(row => row.id),
  'fusion-details': fusionDetails.map(row => row.id),
};
const separateCases = new Set([...Object.values(separateBlockSources).flat(),
  ...extraCasesForPath('scripts/browser-tests/coverage-extra.mjs'), 'conversation.generated-images']);
const rules = [
  [/^(?:server\/(?:chat-images|codex\/images|page\/chat-image-sources)\.mjs|app\/js\/markdown\.js)$/, '生成图片、签名资源及 Markdown 语义', ['conversation.body', ...richCases, 'fusion.create', 'fusion.details-media']],
  [/^app\/js\/chat\.js$/, '正文、生成图片和任务清单', renderingCases],
  [/^app\/js\/history\.js$/, '历史、正文排版、通知落点和原生任务状态', ['overview.card', 'overview.last-target', 'conversation.history', ...richCases, 'conversation.tasks', 'fusion.create', 'fusion.details-media']],
  [/^app\/js\/sheets\.js$|^server\/(?:session\/navigation|agent\/projects)\.mjs$/, '会话管理与归档后导航', ['sessions.archive', 'sessions.codex-after-archive-empty', 'overview.last-target']],
  [/^(?:app\/js\/overview\.js|server\/overview\.mjs)$/, '概览目录、状态及运行迁移', ['overview.card', 'overview.status', 'overview.last-target', 'overview.live-transitions', 'conversation.history']],
  [/^server\/native-windows\.mjs$/, '原生窗口绑定与概览运行状态', [...sharedSmoke, 'overview.card', 'overview.live-transitions']],
  [/^server\/page\/chat-(codex|cursor|devin|opencode)(?=[.-]|$)/, '软件专属正文与原生交互', renderingCases],
  [/^(?:server\/agent\/chat\.mjs$|server\/page\/chat(?:[.-]|$))/, '共享正文、原生图片及任务清单', renderingCases],
  [/^server\/(?:apps\/(codex|cursor|devin|opencode)(?=[/.-]|$)|(codex|opencode)\/|page\/(devin)(?=\.))/, '原生 Agent 适配', agentCases],
  [/^(?:app\/js\/[^/]*fusion[^/]*\.js|server\/fusion\/)/, 'Fusion 工作台、派发与交付', ['fusion.catalog', 'fusion.create', 'fusion.dispatch', 'fusion.stop', 'fusion.resume', 'fusion.details-media', 'fusion.management']],
  [/(?:^app\/js\/(?:transfer|files?)|^server\/(?:http\/transfer|peer\/)|^lib\/(?:file|zip))/, '文件引用与传输', ['files.preview-download', 'files.transfer-chunks', 'files.transfer-resume', 'files.zip-range']],
  [/(?:^app\/js\/[^/]*notif|^app\/push-sw\.js$|^lib\/notify|^scripts\/browser-tests\/blocks\/client\.mjs$)/, '通知订阅、送达和真实点击', notificationCases],
  [/^(?:app\/js\/(?:gate|auth)\.js|lib\/auth(?:\.mjs|\/.*)|server\/http\/pairing[^/]*\.mjs|scripts\/browser-tests\/(?:pairing-device|blocks\/connection)\.mjs)$/, '配对、现行 2FA 与在线邀请', pairingCases],
  [/(?:^app\/js\/(?:composer|command-transport|voice\.js)|^server\/page\/composer)/, '正文、原生执行与交互', [...conversationCases, ...attachmentCases]],
  [/(?:^app\/js\/[^/]*terminal|^server\/(?:terminal|pty)|^lib\/platform)/, '终端或平台行为', ['terminal.command', 'terminal.return-chat']],
  [/(?:^app\/js\/(?:overview|history)|^server\/(?:overview|session\/navigation|agent\/projects))/, '会话目录、导航和历史', ['overview.card', 'overview.last-target', 'conversation.history']],
  [/(?:^app\/(?:index\.html|sw\.js|js\/(?:core|computer-connection|relay-events))|^server\/(?:cdp\.mjs|index\.mjs|routes\.mjs|native-windows\.mjs|ws(?:\.|\/)|session\.)|^lib\/(?:auth|shared-rules)|^package(?:-lock)?\.json$)/, '共享连接、页面或协议', [...sharedSmoke, 'overview.card']],
  [/^server\/(?:apps\/(?:codex|cursor|devin|opencode)(?=[/.-]|$)|page\/(?:settings|menus|codex|devin)\.js$|agent\/new-task-approval\.mjs$)|^app\/js\/(?:sheets|approval)\.js$/, '原生模型、强度、权限和速度的写入回读', modelCases],
  [raDispatch, '派发相关的实际浏览器入口', nativeDispatchCases],
  [/^server\/(?:integrations|ra-core)\//, '集成或设备能力需要对应有授权的真实样本', ['overview.ra-devices', 'overview.ra-work']],
  [/^scripts\/browser-tests\/blocks\/generated-images\.mjs$/, '原生生成图片验收', ['conversation.generated-images']],
  [/^scripts\/browser-tests\/blocks\/fusion-details\.mjs$/, 'Fusion 详情媒体及继续', ['fusion.create', 'fusion.details-media', 'fusion.stop', 'fusion.resume']],
  [/^scripts\/browser-tests\/blocks\/composer\.mjs$/, '图片上传、取消与失败保留', attachmentCases],
  [/^scripts\/browser-tests\/blocks\/sessions\.mjs$/, '原生归档和后继', ['sessions.archive', 'sessions.codex-after-archive-empty']],
];

const byId = new Map(catalog.map(row => [row.id, row]));
const suiteByMode = { read: 'smoke', write: 'workflow', generate: 'full', stress: 'stress' };
const suiteRank = { smoke: 0, workflow: 1, full: 2 };

export async function suggestFromDiff(root) {
  return suggestForPaths(await changedPaths(root));
}

export function suggestForPaths(files) {
  const changes = [], unknown = [], groups = new Map();
  for (const file of files) {
    if (/\.md$/i.test(file) || file.startsWith('docs/')) {
      changes.push({ file, reason: '文档', cases: [] });
      continue;
    }
    const agent = appSource.exec(file)?.slice(1).find(Boolean);
    const blockFile = blockSource.exec(file)?.[1];
    const direct = Object.hasOwn(blocks, blockFile) ? blocks[blockFile].map(row => row.id).filter(id => !separateCases.has(id))
      : separateBlockSources[blockFile] || [];
    const extra = [...extraCasesForPath(file), ...(!blockFile && overviewSources.test(file) ? overviewStates : [])];
    const matched = rules.filter(([pattern]) => pattern.test(file));
    const ids = [...new Set([...direct, ...matched.flatMap(([, , cases]) => cases), ...extra])]
      .filter(id => {
        const row = byId.get(id);
        return row && (!agent || !row.apps || row.apps === true || row.apps.includes(agent));
      });
    if (!ids.length) {
      if (/^scripts\/(?:check(?:[-.]|$)|js-code-mask\.mjs$|page-exports\.json$)/.test(file)) {
        changes.push({ file, reason: '静态检查工具或检查基线', cases: [] });
      } else unknown.push({ file, reason: '没有可靠路径映射，检查实际依赖及目标平台后再选场景' });
      continue;
    }
    const reasons = [...new Set([...(direct.length ? ['验收场景源码'] : []), ...matched.map(([, reason]) => reason)])];
    const reason = reasons.join('、') || '单机增量验收';
    changes.push({ file, reason, cases: ids, ...(raDispatch.test(file) && { gaps: [nonBrowserDispatch] }) });
    for (const id of ids) {
      const row = byId.get(id);
      const targets = row.apps ? (row.apps === true ? apps : row.apps).filter(value => !agent || value === agent) : ['shared'];
      const mode = row.mode === 'manual' || row.mode === 'stress' ? row.mode : 'standard';
      for (const target of targets) {
        const suite = row.id === 'conversation.tasks' && target === 'codex' ? 'full' : suiteByMode[row.mode];
        const key = `${target}/${mode}`;
        if (!groups.has(key)) groups.set(key, { app: target, suite, cases: new Set(), blocks: new Set(), risks: new Set() });
        const group = groups.get(key);
        if (suiteRank[suite] > suiteRank[group.suite]) group.suite = suite;
        group.cases.add(id);
        group.blocks.add(row.block);
        group.risks.add(reason);
      }
    }
  }
  const recommendations = [...groups.values()].map(group => {
    const { app, suite } = group;
    const blocks = [...group.blocks].sort(), cases = [...group.cases].sort();
    const targets = app === 'shared' ? [] : [app];
    const flags = [...(suite ? ['--suite', suite] : ['--list']), ...(targets.length ? ['--apps', app] : []), '--blocks', blocks.join(','), '--case', cases.join(',')];
    return { apps: targets, blocks, cases, reasons: [...group.risks], command: `npm run qa:browser -- ${flags.join(' ')}` };
  });
  return { changes, unknown, recommendations };
}
