import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripCode } from './js-code-mask.mjs';
import { driverBoundaryErrors } from './check-driver-boundary.mjs';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const apps = ['codex', 'claude', 'opencode', 'cursor', 'devin', 'agy', 'dsh'];
const actions = ['send', 'cancel', 'approve', 'settings'];
const entryPoints = {
  pwa: /^server\/(?:agent\/|apps\/|session\/|routes\.mjs$|session\.mjs$|overview(?:-actions)?\.mjs$|ws(?:\/|\.mjs$))/,
  mcp: /^server\/integrations\/ra-mcp\//,
  fusion: /^server\/fusion\//,
  peer: /^server\/peer\//,
};
const legacyNative = /^server\/(?:(?:codex|claude|opencode|cursor|devin)\/|page\/|(?:native-windows|windows)\.mjs$)/;
const driverInternal = /^server\/drivers\/(?:codex|claude|opencode|cursor|devin|agy|dsh)\/(?!index\.mjs$)/;
const nativePackages = /^@anthropic-ai\/claude-agent-sdk(?:\/|$)/;

// A fingerprint names a native effect, or the actual composer callback that
// produces it. Count physical implementations once even if several entries
// use them. Alternate branches of one decision use one fingerprint.
const fingerprints = {
  agy: {
    send: [/\brequest\(\s*['"]session\/prompt['"]\s*,/g],
    cancel: [/\bnotify\(\s*['"]session\/cancel['"]\s*,/g],
    approve: [/\brespond\(\s*request\.requestId\s*,/g],
    settings: [/\brequest\(\s*['"]session\/set_config_option['"]\s*,/g],
  },
  dsh: {
    send: [/\b(?:request|call)\(\s*['"]session\/prompt['"]\s*,/g],
    cancel: [/\bnotify\(\s*['"]session\/cancel['"]\s*,/g],
    approve: [/\brespond\(\s*request\.requestId\s*,/g],
    settings: [/\b(?:request|call)\(\s*['"]session\/set_config_option['"]\s*,/g],
  },
  codex: {
    send: [
      /\brequest\(\s*(?:['"]thread\/queue\/add['"]\s*,[\s\S]{0,1450}?\brequest\(\s*)?(?:turn\s*\?\s*['"]turn\/steer['"]\s*:\s*)?['"]turn\/start['"]\s*,\s*\{[^\n]*\binput(?!\s*:)/g,
      /\bPromise\.resolve\(\)\.then\(\(\) => submit\(options\)\)/g,
      /\bcodexRpcCall\([^,]+,\s*['"]sendFollowUpMessage['"]/g,
      /\b(?:client\.)?request\(\s*['"]turn\/(?:start|steer)['"]\s*,/g,
      /#submitTurnRequest\(method, params, options\) \{/g,
    ],
    cancel: [/\brequest\(\s*['"]turn\/interrupt['"]\s*,/g,
      /\bcodexRpcCall\([^,]+,\s*['"]interruptConversationWithOutcome['"]/g, /\bmanager\.interruptConversation\(/g],
    approve: [/\bclient\.replyToRequest\(/g,
      /\bcodexRequestAction\s*=\s*async\b/g, /\bcodexRpcCall\(client, method, id, request\.id, response\)/g,
      /\breplyCodexWindow = \(client, method, id, requestId, response\)/g],
    settings: [/\brequest\(\s*['"]thread\/settings\/update['"]\s*,/g,
      /\bcodexRpcCall\([^,]+,\s*['"](?:updateThreadSettingsForNextTurn|sendRequest['"]\s*,\s*['"]thread\/settings\/update)['"]/g],
  },
  claude: {
    send: [/\bquery\(\{\s*prompt:\s*turn\.input\(/g],
    cancel: [/\bquery\.interrupt\(/g],
    approve: [/\brequest\.settle\(result\)/g],
    settings: [/\basync applySettings\(turn,\s*change\)/g],
  },
  opencode: {
    send: [/\b(?:request|nativeRequest|api|fetch)\(\s*(?:context,\s*|sessionApi\(row,\s*)?['"`][^'"`\n]*\/prompt_async\b/g,
      /\brequest\(sessionRoute\([^)]*\)\s*\+\s*['"]\/['"]\s*\+\s*method\s*,/g],
    cancel: [/\b(?:request|nativeRequest|api|fetch)\(\s*(?:context,\s*|sessionApi\(row,\s*|sessionRoute\([^)]*\)\s*\+\s*)?['"`][^'"`\n]*\/abort\b/g],
    approve: [/\brequest\(\s*`\/permission\/[^`]+\/reply`/g,
      /\b(?:client\.request\(endpoint,|api\(endpoint\s*\+)/g],
    settings: [
      /\bthis\.selections\.set\(/g,
      /\bopenCode\.selections\.set\(key,\s*\{\s*key:\s*entry\[0\][\s\S]{0,520}?openCode\.selections\.set\(key,\s*\{\s*\.\.\.selected|\b(?:openCode|state)\.selections\.set\(/g,
    ],
  },
  cursor: {
    send: [/\bsubmitChatMaybeAbortCurrent\(/g],
    cancel: [/\bcomposer\.cancelChat\(/g],
    approve: [/\bbutton\.click\(\);\s*return true;\s*\}\s*if \(\['question', 'permission'\]/g,
      /\bcapability\.(?:accept|reject)ToolCall\(/g,
      /\bargs\[0\]\.click\(\)/g],
    settings: [/\bsetModelConfigForComposer\(/g, /\bsetComposerUnifiedMode\(/g],
  },
  devin: {
    send: [/\bdevinSubmitComposer\s*=\s*async\b/g, /\bdevinSend\([^,\n]+,\s*\{\s*method:\s*['"]session\/prompt['"]/g],
    cancel: [/\b(?:handle\.connection\.send\(|devinSend\([^,]+,\s*|send\([^,]+,\s*)\{\s*method:\s*['"]session\/cancel['"]/g,
      /\breturn devinLegacyStop\(/g, /\bsend\(\{ method: ['"]session\/cancel['"]/g],
    approve: [/\bif \(name\.permissionKey && legacy\) return devinLegacyAnswer\(/g,
      /\breturn handle\.respond\(entry\.key, response\)/g, /\bresponder\.respond\(requestId, response\)/g],
    settings: [/\bmethod:\s*['"]session\/set_config_option['"]/g,
      /\b(?:picker|p)\.onModelSelect\(/g, /\bcloud\.onCapabilityChange\(/g],
  },
};

const codexGates = {
  send: /\bexport function submitCodexNative\(/g,
  cancel: /\bexport function cancelCodexNative\(/g,
  approve: /\bexport function answerCodexNative\(/g,
  settings: /\bexport function updateCodexNativeSettings\(/g,
};
const codexDriver = 'server/drivers/codex/';
const codexAppServer = codexDriver + 'app-server/state.mjs';
const codexWindow = codexDriver + 'window/page/';
const codexOperations = codexDriver + 'operations.mjs';

// A Codex action has one gate and can use either native protocol. Record the
// existing transport primitives separately and allow only one site per signature.
// A second primitive, a direct invocation in another file, or a duplicate gate
// still counts toward the per-action limit.
const codexTransportPrimitives = {
  send: [
    [codexAppServer, /#submitTurnRequest\(method, params, options\) \{/g],
    [codexWindow + 'chat-codex-dispatch.js', /\bPromise\.resolve\(\)\.then\(\(\) => submit\(options\)\)/g],
    [codexWindow + 'session-actions.js', /\bcodexRpcCall\([^,]+,\s*['"]sendFollowUpMessage['"]/g],
  ],
  cancel: [
    [codexAppServer, /\brequest\(\s*['"]turn\/interrupt['"]\s*,/g],
    [codexWindow + 'session-actions.js', /\bcodexRpcCall\([^,]+,\s*['"]interruptConversationWithOutcome['"]/g],
    [codexWindow + 'session-actions.js', /\bmanager\.interruptConversation\(/g],
  ],
  approve: [
    [codexAppServer, /\bclient\.replyToRequest\(/g],
    [codexWindow + 'codex.js', /\bcodexRequestAction\s*=\s*async\b/g],
    [codexWindow + 'session-actions.js', /\breplyCodexWindow = \(client, method, id, requestId, response\)/g],
  ],
  settings: [
    [codexOperations, /\brequest\(\s*['"]thread\/settings\/update['"]\s*,/g],
    [codexWindow + 'session-actions.js', /\bcodexRpcCall\([^,]+,\s*['"]updateThreadSettingsForNextTurn['"]/g],
    [codexWindow + 'session-actions.js', /\bcodexRpcCall\([^,]+,\s*['"]sendRequest['"]\s*,\s*['"]thread\/settings\/update['"]/g],
  ],
};

const cursorOperations = 'server/drivers/cursor/page/session-actions.js';
const devinOperations = 'server/drivers/devin/page/session-actions.js';
const operationGates = {
  codex: [codexOperations, codexGates],
  cursor: [cursorOperations, {
    send: /\bconst submitCursorWindow =/g,
    cancel: /\bconst cancelCursorWindow =/g,
    approve: /\bconst replyCursorWindow =/g,
    settings: /\bconst writeCursorWindowSetting =/g,
  }],
  devin: [devinOperations, {
    send: /\bconst submitDevinWindow =/g,
    cancel: /\bconst cancelDevinWindow =/g,
    approve: /\bconst replyDevinWindow =/g,
    settings: /\bconst setDevinWindowSetting =/g,
  }],
};
const transportPrimitives = {
  codex: codexTransportPrimitives,
  cursor: {
    send: [[cursorOperations, /\bsubmitChatMaybeAbortCurrent\(/g]],
    cancel: [[cursorOperations, /\bcomposer\.cancelChat\(/g]],
    approve: [[cursorOperations, /\bcapability\.acceptToolCall\(/g],
      [cursorOperations, /\bargs\[0\]\.click\(\)/g]],
    settings: [[cursorOperations, /\bsetModelConfigForComposer\(/g],
      [cursorOperations, /\bsetComposerUnifiedMode\(/g]],
  },
  devin: {
    send: [['server/drivers/devin/page/devin.js', /\bdevinSubmitComposer\s*=\s*async\b/g],
      [devinOperations, /\bdevinSend\([^,\n]+,\s*\{\s*method:\s*['"]session\/prompt['"]/g]],
    cancel: [[devinOperations, /\breturn devinLegacyStop\(/g],
      [devinOperations, /\bsend\(\{ method: ['"]session\/cancel['"]/g]],
    approve: [[devinOperations, /\bresponder\.respond\(requestId, response\)/g],
      [devinOperations, /\bif \(name\.permissionKey && legacy\) return devinLegacyAnswer\(/g]],
    settings: [[devinOperations, /\bmethod:\s*['"]session\/set_config_option['"]/g],
      [devinOperations, /\bpicker\.onModelSelect\(/g],
      [devinOperations, /\bcloud\.onCapabilityChange\(/g]],
  },
};

const standaloneCodexQueue = /\brequest\(\s*['"]thread\/queue\/add['"]\s*,/g;

function appEffect(app, action, file, source, index) {
  const driver = /^server\/drivers\/([^/]+)\//.exec(file)?.[1];
  if (app === 'devin' && action === 'approve' && !source.startsWith('responder.respond', index))
    return source.slice(Math.max(0, index - 320), index).includes('name.permissionKey')
      || source.slice(Math.max(0, index - 550), index).includes('optionId: option.optionId');
  if (driver && driver !== 'shared') return driver === app;
  if (app === 'opencode') return !/\/(?:claude|codex|cursor|devin)(?:[/.]|$)/.test(file);
  if (app === 'devin' && action === 'settings' && /\bonModelSelect/.test(source.slice(index, index + 40)))
    return !source.slice(Math.max(0, index - 240), index).includes('codexPickerProps')
      && (file !== 'server/page/menus.js' || source.slice(Math.max(0, index - 200), index).includes('devinPickerProps'));
  return true;
}

function* sourceFiles(directory) {
  const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(file);
    else if (/\.(?:mjs|js)$/.test(entry.name)) yield file;
  }
}

// stripCode keeps one marker at the start of each literal. A candidate anchor
// must start in code (or at a literal boundary for comparisons).
function* codeMatches(source, mask, pattern) {
  for (const match of source.matchAll(pattern))
    if (!/\s/.test(mask[match.index])) yield match;
}

const appId = "['\"](" + apps.join('|') + ")['\"]";
const compareRight = new RegExp("(?:===?|!==?)\\s*" + appId, 'g');
const compareLeft = new RegExp(appId + "\\s*(?:===?|!==?)", 'g');
const caseLabel = new RegExp("\\bcase\\s+" + appId + "\\s*:", 'g');
const appList = new RegExp("\\[\\s*" + appId.replace('(', '(?:') + "(?:\\s*,\\s*" +
  appId.replace('(', '(?:') + ")*\\s*,?\\s*\\]\\.includes\\(", 'g');
const moduleSpec = /\b(?:import\s*(?:\(\s*|(?=['"])|[\w$*\s{},]*?\bfrom\s+)|export\s+(?:\*[\w$\s]*?|\{[^}]*\})\s*from\s+)(['"])([^'"\n]+)\1/g;

function nativeImports(file, source, mask) {
  const group = Object.keys(entryPoints).find(entry => entryPoints[entry].test(file));
  if (!group) return [];
  return [...codeMatches(source, mask, moduleSpec)].flatMap(match => {
    const specifier = match[2];
    const target = specifier.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)) : specifier;
    return legacyNative.test(target) || driverInternal.test(target) || nativePackages.test(target)
      ? [{ entry: group, line: lineAt(source, match.index), target }] : [];
  });
}

const lineAt = (source, index) => source.slice(0, index).split('\n').length;
const cells = () => Object.fromEntries(apps.map(app => [app, Object.fromEntries(actions.map(action => [action, []]))]));
const counts = keys => Object.fromEntries(keys.map(key => [key, 0]));

// Report direct native call sites before collapsing public operation gates.
// Within each driver a primitive is keyed by transport and native name.
// This intentionally also reports repeated branches in one function. The
// call-site list is for review, including intentional fallbacks.
const internalPrimitives = {
  agy: [
    ['acp', /\b(?:request|notify)\(\s*['"](session\/(?:prompt|cancel|set_config_option|new|load|list|close))['"]\s*,/g],
    ['acp', /\bturn\.client\.(respond)\(\s*request\.requestId\s*,/g],
  ],
  dsh: [
    ['acp', /\b(?:request|call|notify)\(\s*['"](session\/(?:prompt|cancel|set_config_option|new|load|list|close|delete))['"]\s*,/g],
    ['acp', /\bturn\.client\.(respond)\(\s*request\.requestId\s*,/g],
  ],
  codex: [
    ['app-server', /\bclient\.request\(\s*['"]((?:thread|turn|model|account|config|configRequirements)\/[\w/]+)['"]/g],
    ['app-server', /\bclient\.(replyToRequest)\(/g],
    ['window', /\bcodexRpcCall\([^,\n]+,\s*(?:['"]sendRequest['"]\s*,\s*)?['"]([\w/]+)['"]/g],
  ],
  claude: [
    ['sdk', /\bsdk\.(query|listSessions|getSessionInfo|getSessionMessages|importSessionToStore|forkSession|renameSession|archiveSession|deleteSession)\(/g],
    ['sdk-query', /\bquery\.(interrupt|close|setModel|setPermissionMode|getSettings|applyFlagSettings|cancelAsyncMessage)\(/g],
  ],
  cursor: [
    ['composer', /\.(submitChatMaybeAbortCurrent|cancelChat|acceptToolCall|rejectToolCall|setModelConfigForComposer|setComposerUnifiedMode|createComposer)\(/g],
  ],
  devin: [
    ['composer', /\b(?:found\.)?props\.(handleSend|onSubmit|onEnqueue)\(/g],
    ['composer', /\b(?:picker|p)\.(onModelSelect)\(/g],
    ['acp', /\b(?:devinSend\([^,\n]+,\s*|send\()\{\s*method:\s*['"](session\/[\w_]+)['"]/g],
    ['acp', /\b(?:responder|handle)\.(respond)\(/g],
  ],
  opencode: [
    ['http', /\bclient\.request\(\s*['"](\/(?:session\/status|permission|question|config(?:\/providers)?|global\/event))['"]\s*,/g],
    ['http /session/{id}', /\bclient\.request\(\s*(?:sessionRoute\([^)]*\)|sessionPath)\s*\+\s*['"](\/(?:message|abort))['"]\s*,/g],
  ],
};

function collectInternalSites(groups, file, source, mask) {
  const app = /^server\/drivers\/([a-z]+)\//.exec(file)?.[1];
  for (const [transport, pattern] of internalPrimitives[app] || []) {
    for (const match of codeMatches(source, mask, pattern)) {
      const primitive = match[1], key = JSON.stringify([app, transport, primitive]);
      if (!groups.has(key)) groups.set(key, { app, transport, primitive, sites: [] });
      groups.get(key).sites.push(file + ':' + lineAt(source, match.index));
    }
  }
}

function internalDuplicateMetrics(groups) {
  const byApp = counts(apps), duplicates = [];
  for (const group of groups.values()) {
    const extraSites = group.sites.length - 1;
    if (!extraSites) continue;
    duplicates.push({ ...group, extraSites });
    byApp[group.app] += extraSites;
  }
  return { total: Object.values(byApp).reduce((sum, count) => sum + count, 0), byApp, groups: duplicates };
}

export function collectArchMetrics(root = rootDir) {
  const implementations = cells();
  const internalSites = new Map();
  const transportSites = cells(), gateSites = cells();
  const outsideDriverBranches = { total: 0, byApp: counts(apps), byFile: {}, sites: [] };
  const directNativeImports = { total: 0, byEntry: counts(Object.keys(entryPoints)), byFile: {} };
  for (const full of sourceFiles(path.join(root, 'server'))) {
    const file = path.relative(root, full).split(path.sep).join('/');
    const source = fs.readFileSync(full, 'utf8');
    const mask = stripCode(source, true);
    collectInternalSites(internalSites, file, source, mask);
    for (const [app, [owner, signatures]] of Object.entries(operationGates)) {
      if (file !== owner) continue;
      for (const [action, signature] of Object.entries(signatures)) {
        for (const match of codeMatches(source, mask, signature))
          gateSites[app][action].push(file + ':' + lineAt(source, match.index));
      }
    }
    for (const [app, primitives] of Object.entries(transportPrimitives)) {
      for (const [action, sites] of Object.entries(primitives)) {
        for (const [owner, signature] of sites) {
          if (file !== owner) continue;
          const match = codeMatches(source, mask, signature).next().value;
          if (match) transportSites[app][action].push(file + ':' + lineAt(source, match.index));
        }
      }
    }
    for (const app of apps) for (const action of actions) {
      const hits = new Set();
      for (const pattern of fingerprints[app][action]) {
        for (const match of codeMatches(source, mask, pattern)) {
          if (appEffect(app, action, file, source, match.index)) hits.add(lineAt(source, match.index));
        }
      }
      if (app === 'codex' && action === 'send') {
        for (const match of codeMatches(source, mask, standaloneCodexQueue))
          if (appEffect(app, action, file, source, match.index)) hits.add(lineAt(source, match.index));
      }
      for (const line of [...hits].sort((a, b) => a - b)) implementations[app][action].push(file + ':' + line);
    }
    if (file.startsWith('server/drivers/')) continue;
    const byApp = counts(apps), lines = source.split('\n');
    for (const pattern of [compareRight, compareLeft, caseLabel, appList]) {
      for (const match of codeMatches(source, mask, pattern)) {
        const matchedApps = match[1] ? [match[1]] : [...new Set([...match[0].matchAll(new RegExp(appId, 'g'))].map(row => row[1]))];
        const line = lineAt(source, match.index);
        outsideDriverBranches.sites.push({ file, line, code: lines[line - 1].trim(), apps: matchedApps });
        for (const app of matchedApps) byApp[app]++;
      }
    }
    const branchCount = Object.values(byApp).reduce((total, value) => total + value, 0);
    if (branchCount) {
      outsideDriverBranches.total += branchCount;
      outsideDriverBranches.byFile[file] = { total: branchCount, byApp };
      for (const app of apps) outsideDriverBranches.byApp[app] += byApp[app];
    }
    const imports = nativeImports(file, source, mask);
    if (imports.length) directNativeImports.byFile[file] = imports;
    for (const { entry } of imports) {
      directNativeImports.total++;
      directNativeImports.byEntry[entry]++;
    }
  }
  for (const app of Object.keys(operationGates)) for (const action of actions) {
    const gates = gateSites[app][action];
    if (!gates.length) continue;
    const leaves = new Set(transportSites[app][action]);
    implementations[app][action] = [...gates, ...implementations[app][action].filter(site => !leaves.has(site))];
  }
  return { version: 1,
    driverBoundaryViolations: driverBoundaryErrors(root, { validateManifests: false }),
    implementations: Object.fromEntries(apps.map(app => [app,
      Object.fromEntries(actions.map(action => [action, implementations[app][action].length]))])),
    driverInternalDuplicates: internalDuplicateMetrics(internalSites),
    outsideDriverBranches, directNativeImports, implementationSites: implementations, codexTransportSites: transportSites.codex,
    desktopTransportSites: { cursor: transportSites.cursor, devin: transportSites.devin } };
}

export function archRegressions(current, baseline) {
  if (baseline?.version !== current.version) throw Error('Invalid architecture baseline version');
  const metrics = (value) => ({
    ...Object.fromEntries(apps.flatMap(app => actions.map(action => [
      'implementations.' + app + '.' + action, value.implementations?.[app]?.[action]]))),
    'driverInternalDuplicates.total': value.driverInternalDuplicates?.total,
    ...Object.fromEntries(apps.map(app => ['driverInternalDuplicates.' + app, value.driverInternalDuplicates?.byApp?.[app]])),
    'outsideDriverBranches.total': value.outsideDriverBranches?.total,
    ...Object.fromEntries(apps.map(app => ['outsideDriverBranches.' + app, value.outsideDriverBranches?.byApp?.[app]])),
    'directNativeImports.total': value.directNativeImports?.total,
    ...Object.fromEntries(Object.keys(entryPoints).map(entry => ['directNativeImports.' + entry, value.directNativeImports?.byEntry?.[entry]])),
  });
  const limits = metrics(baseline);
  return Object.entries(metrics(current)).flatMap(([key, value]) => {
    const limit = limits[key];
    if (!Number.isSafeInteger(limit) || limit < 0) throw Error('Invalid architecture baseline metric ' + key);
    return value > limit ? [key + ' increased from ' + limit + ' to ' + value] : [];
  });
}

export function archBranchExceptions(current, whitelist) {
  if (whitelist?.version !== 1 || !Array.isArray(whitelist.branches))
    throw Error('Invalid architecture branch whitelist');
  const keyFor = ({ file, code }) => JSON.stringify([file, code]);
  const allowed = new Map();
  for (const row of whitelist.branches) {
    if (typeof row?.file !== 'string' || !row.file.startsWith('server/')
        || typeof row?.code !== 'string' || !row.code.trim() || /[\r\n]/.test(row.code)
        || typeof row?.reason !== 'string' || !row.reason.trim())
      throw Error('Invalid architecture branch whitelist entry');
    const key = keyFor(row);
    if (allowed.has(key)) throw Error('Duplicate architecture branch exception: ' + row.file + ' ' + row.code);
    allowed.set(key, row);
  }
  const seen = new Set(), errors = [];
  for (const site of current.outsideDriverBranches.sites) {
    const key = keyFor(site), location = site.file + ':' + site.line;
    if (!allowed.has(key)) errors.push('unlisted software branch at ' + location + ' ' + site.code);
    else if (seen.has(key)) errors.push('branch exception matches more than one site at ' + location + ' ' + site.code);
    else seen.add(key);
  }
  for (const [key, row] of allowed)
    if (!seen.has(key)) errors.push('stale branch exception in ' + row.file + ' ' + row.code);
  return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.length === 1 && args[0] !== '--json') {
    console.error('usage: node scripts/arch-metrics.mjs [--json]');
    process.exitCode = 1;
  } else {
    const metrics = collectArchMetrics();
    if (args.length) console.log(JSON.stringify(metrics, null, 2));
    else {
      console.table(metrics.implementations);
      const { outsideDriverBranches: branches, directNativeImports: imports } = metrics;
      console.log('Branches outside drivers:', branches.total, 'in', Object.keys(branches.byFile).length, 'files');
      console.table(Object.entries(branches.byFile).sort((a, b) => b[1].total - a[1].total)
        .map(([file, data]) => ({ file, count: data.total, ...data.byApp })));
      console.log('Direct native imports:', imports.total);
      console.table(imports.byEntry);
      const duplicates = metrics.driverInternalDuplicates;
      console.log('Extra native call sites inside drivers:', duplicates.total);
      console.table(duplicates.byApp);
      for (const { app, transport, primitive, sites } of duplicates.groups)
        console.log(app, transport, primitive, '→', sites.join(', '));
    }
  }
}
