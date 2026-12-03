# 后端覆盖率与生产可达性审计

审计基于 `repair/v566` 的 `5736455`，使用 Node.js 22.16.0。原样运行隔离 HOME 的 `npm run test:regression`，310 项通过。
回归 runner 清除进程环境，因此将 `NODE_BIN` 指向一个先设置 `NODE_V8_COVERAGE`、再执行真实 Node 加 `--experimental-test-coverage` 的包装脚本。收集 74 份带本地进程覆盖范围的 V8 快照。

| 指标 | 覆盖 | 总数 | 比例 |
| --- | ---: | ---: | ---: |
| 行 | 17926 | 46503 | 38.55% |
| 函数 | 2940 | 10140 | 28.99% |

范围为 Git 跟踪的 `server/` 下 301 个 JavaScript 文件。行分母按源码 token 统计，排除纯注释、空行和只有分隔符的行。函数包含箭头函数、类方法和匿名回调，按源码范围与 V8 回执匹配。只计入 URL 和源码全长匹配的样本，8 个文件有夹具替换样本被排除。CDP 拼接脚本在 renderer 执行，当前 Node 报告无法归因。
[完整行与函数报告](server-coverage.tsv) 每文件一行，列出全部 7,200 个零计数函数的位置和名称，以及未覆盖行区间。位置均为审计提交中的行号。

## 零行覆盖文件

73 个文件的行计数为零。以 npm 入口、Hub 容器入口、CLI、生产子进程和 renderer loader 为根，追踪相对 import、re-export、静态路径的条件加载。用源码引用补齐动态注册、脚本拼接与子进程入口。以下均保留。

| 文件 | 入口或引用链 |
| --- | --- |
| `server/drivers/codex/window/page/chat-codex-dispatch.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/codex/window/page/chat-codex-history.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/codex/window/page/chat-codex-status.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/codex/window/page/codex.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/codex/window/page/fusion-tools.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/codex/window/page/model-settings.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/codex/window/page/session-actions.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/codex/window/page/settings.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/cursor/page/agents.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/cursor/page/chat-cursor-times.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/cursor/page/chat-extract.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/cursor/page/chat-native-items.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/cursor/page/composer.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/cursor/page/fusion-tools.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/cursor/page/menus.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/cursor/page/session-actions.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/cursor/page/settings.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/devin/page/agents.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/devin/page/chat-devin-transcript.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/devin/page/chat-extract.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/devin/page/composer.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/devin/page/devin-composer.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/devin/page/devin.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/devin/page/fusion-tools.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/devin/page/menus.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/devin/page/session-actions.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/devin/page/settings.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/shared/page/agents.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/shared/page/chat-extract.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/shared/page/chat-items.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/shared/page/chat-native-items.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/shared/page/common.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/shared/page/compatibility.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/shared/page/composer-target.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/shared/page/composer.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/shared/page/fusion-tools.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/shared/page/menus.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/shared/page/session-actions.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/drivers/shared/page/settings.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/http/api.mjs` | package.json:9 → server/index.mjs → server/http/api.mjs |
| `server/http/transfer/windows.mjs` | package.json:9 → server/index.mjs → server/http/api.mjs → server/http/transfer.mjs → server/http/transfer/windows.mjs |
| `server/hub/adapter.mjs` | package.json:9 → server/index.mjs → server/hub/adapter.mjs |
| `server/hub/hub-server.mjs` | deploy/hub/Dockerfile:11 → server/hub/main.mjs → server/hub/hub-server.mjs |
| `server/hub/main.mjs` | deploy/hub/Dockerfile:11 |
| `server/hub/router.mjs` | deploy/hub/Dockerfile:11 → server/hub/main.mjs → server/hub/hub-server.mjs → server/hub/router.mjs |
| `server/hub/storage.mjs` | package.json:9 → server/index.mjs → server/hub/adapter.mjs → server/hub/storage.mjs |
| `server/index.mjs` | package.json:9 |
| `server/integrations/chatgpt/bridge.mjs` | package.json:9 → server/index.mjs → server/integrations/chatgpt/bridge.mjs |
| `server/integrations/chatgpt/dispatch.mjs` | package.json:9 → server/index.mjs → server/integrations/chatgpt/bridge.mjs → server/integrations/chatgpt/dispatch.mjs |
| `server/integrations/chatgpt/session.mjs` | package.json:9 → server/index.mjs → server/integrations/chatgpt/bridge.mjs → server/integrations/chatgpt/dispatch.mjs → server/integrations/chatgpt/session.mjs |
| `server/integrations/chatgpt/tools.mjs` | package.json:9 → server/index.mjs → server/integrations/chatgpt/bridge.mjs → server/integrations/chatgpt/dispatch.mjs → server/integrations/chatgpt/tools.mjs |
| `server/integrations/ra-mcp/authorization.mjs` | package.json:9 → server/index.mjs → server/integrations/ra-mcp/server.mjs → server/integrations/ra-mcp/authorization.mjs |
| `server/integrations/ra-mcp/egress-connect.mjs` | package.json:9 → server/index.mjs → server/integrations/ra-mcp/server.mjs → server/integrations/ra-mcp/events.mjs → server/integrations/ra-mcp/webhook.mjs → server/integrations/ra-mcp/egress-connect.mjs |
| `server/integrations/ra-mcp/egress.mjs` | package.json:9 → server/index.mjs → server/integrations/ra-mcp/server.mjs → server/integrations/ra-mcp/events.mjs → server/integrations/ra-mcp/webhook.mjs → server/integrations/ra-mcp/egress.mjs |
| `server/integrations/ra-mcp/events.mjs` | package.json:9 → server/index.mjs → server/integrations/ra-mcp/server.mjs → server/integrations/ra-mcp/events.mjs |
| `server/integrations/ra-mcp/proxy-dns.mjs` | package.json:9 → server/index.mjs → server/integrations/ra-mcp/server.mjs → server/integrations/ra-mcp/events.mjs → server/integrations/ra-mcp/webhook.mjs → server/integrations/ra-mcp/proxy-dns.mjs |
| `server/integrations/ra-mcp/server.mjs` | package.json:9 → server/index.mjs → server/integrations/ra-mcp/server.mjs |
| `server/integrations/ra-mcp/webhook.mjs` | package.json:9 → server/index.mjs → server/integrations/ra-mcp/server.mjs → server/integrations/ra-mcp/events.mjs → server/integrations/ra-mcp/webhook.mjs |
| `server/integrations/ra-mcp/work-wakeup.mjs` | package.json:9 → server/index.mjs → server/integrations/ra-mcp/work-wakeup.mjs |
| `server/office-preview-worker.mjs` | server/file-preview.mjs:24 |
| `server/page/controls.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/page/exports.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/page/terminal-dump.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/page/terminal.js` | server/page/build.mjs:14（FRAGMENTS） |
| `server/peer/worker.mjs` | server/peer/jobs.mjs:9 |
| `server/phone/conversation.mjs` | package.json:9 → server/index.mjs → server/http/api.mjs → server/phone/control.mjs → server/phone/session-registry.mjs → server/phone/conversation.mjs |
| `server/ra-core/journal.mjs` | package.json:9 → server/index.mjs → server/ra-core/journal.mjs |
| `server/ra-core/origin.mjs` | package.json:9 → server/index.mjs → server/ra-core/origin.mjs |
| `server/ra-core/registry.mjs` | package.json:9 → server/index.mjs → server/ra-core/registry.mjs |
| `server/ra-core/service.mjs` | package.json:9 → server/index.mjs → server/ra-core/service.mjs |
| `server/terminal/windows.mjs` | package.json:9 → server/index.mjs → server/terminal-service.mjs → server/terminal/windows.mjs |
| `server/ws.mjs` | package.json:9 → server/index.mjs → server/ws.mjs |
| `server/ws/recovery.mjs` | package.json:9 → server/index.mjs → server/ws/recovery.mjs |

## 导出与薄封装

扫描 Git 跟踪的服务端、共享库、PWA、CLI、脚本和夹具。展开命名导入、命名空间属性、barrel re-export 和夹具解构导入。动态传入命名空间时保留可能由消费者按键取用的导出，另核对平台分支、子进程、控制器注册和回调。

以下是源码静态候选。局部引用使用语法树和关键词定位，方法名、对象键及回调需按调用点确认。未覆盖且归属有疑问的函数全部保留。有单一引用点的委托仍可能承担模块边界、异步协调或平台适配。

### 无仓库导入方（72）

| 导出 | 定义 | 文件内引用 | 决定 |
| --- | --- | --- | --- |
| `diagnosticReason` | [`server/agent/task-diagnostics.mjs:86`](../../server/agent/task-diagnostics.mjs#L86) | 108 | 保留，存在局部引用候选 |
| `DEVIN_CDP_URL` | [`server/config.mjs:16`](../../server/config.mjs#L16) | 无 | 删除候选 |
| `CONFIG_FILE` | [`server/config.mjs:19`](../../server/config.mjs#L19) | 无 | 删除候选 |
| `APP_ORIGIN` | [`server/config.mjs:31`](../../server/config.mjs#L31) | 35 | 保留，存在局部引用候选 |
| `REQUEST_ID` | [`server/drivers/claude/protocol.mjs:4`](../../server/drivers/claude/protocol.mjs#L4) | 87 | 保留，存在局部引用候选 |
| `questionSnapshot` | [`server/drivers/claude/protocol.mjs:53`](../../server/drivers/claude/protocol.mjs#L53) | 94 | 保留，存在局部引用候选 |
| `claudeTaskCapabilities` | [`server/drivers/claude/task.mjs:17`](../../server/drivers/claude/task.mjs#L17) | 无 | 删除候选 |
| `userText` | [`server/drivers/claude/transcript.mjs:50`](../../server/drivers/claude/transcript.mjs#L50) | 72, 123, 199 | 保留，存在局部引用候选 |
| `toolKind` | [`server/drivers/claude/transcript.mjs:83`](../../server/drivers/claude/transcript.mjs#L83) | 87 | 保留，存在局部引用候选 |
| `createCodexDriver` | [`server/drivers/codex/index.mjs:21`](../../server/drivers/codex/index.mjs#L21) | 8 | 保留，存在局部引用候选 |
| `codexBackendAttempt` | [`server/drivers/codex/task/task-ledger.mjs:15`](../../server/drivers/codex/task/task-ledger.mjs#L15) | 40, 43, 86, 167 | 保留，存在局部引用候选 |
| `canReconcileCodexSubmission` | [`server/drivers/codex/task/task-ledger.mjs:36`](../../server/drivers/codex/task/task-ledger.mjs#L36) | 104, 166 | 保留，存在局部引用候选 |
| `reconcileCodexCommandApproval` | [`server/drivers/codex/task/task-ledger.mjs:55`](../../server/drivers/codex/task/task-ledger.mjs#L55) | 173 | 保留，存在局部引用候选 |
| `hasConfirmedCodexReject` | [`server/drivers/codex/task/task-ledger.mjs:64`](../../server/drivers/codex/task/task-ledger.mjs#L64) | 174 | 保留，存在局部引用候选 |
| `hasConfirmedCodexBackendInterruption` | [`server/drivers/codex/task/task-ledger.mjs:69`](../../server/drivers/codex/task/task-ledger.mjs#L69) | 174 | 保留，存在局部引用候选 |
| `readCodexBackendProgress` | [`server/drivers/codex/task/task-native.mjs:340`](../../server/drivers/codex/task/task-native.mjs#L340) | 411, 421, 445 | 保留，存在局部引用候选 |
| `readCodexBackendSubmitQueue` | [`server/drivers/codex/task/task-native.mjs:479`](../../server/drivers/codex/task/task-native.mjs#L479) | 426, 439 | 保留，存在局部引用候选 |
| `readNativeTurn` | [`server/drivers/codex/task/task-native.mjs:564`](../../server/drivers/codex/task/task-native.mjs#L564) | 97, 114, 606, 620, 645 | 保留，存在局部引用候选 |
| `accountPlan` | [`server/drivers/codex/ui/account-usage.mjs:8`](../../server/drivers/codex/ui/account-usage.mjs#L8) | 21 | 保留，存在局部引用候选 |
| `accountStamp` | [`server/drivers/codex/ui/account-usage.mjs:12`](../../server/drivers/codex/ui/account-usage.mjs#L12) | 21 | 保留，存在局部引用候选 |
| `readCursorNativeRequest` | [`server/drivers/cursor/task-native.mjs:109`](../../server/drivers/cursor/task-native.mjs#L109) | 161, 166, 177, 181 | 保留，存在局部引用候选 |
| `readDevinNativePermission` | [`server/drivers/devin/task-native.mjs:9`](../../server/drivers/devin/task-native.mjs#L9) | 81, 90, 104, 112 | 保留，存在局部引用候选 |
| `messageParts` | [`server/drivers/opencode/task-requests.mjs:7`](../../server/drivers/opencode/task-requests.mjs#L7) | 8, 44 | 保留，存在局部引用候选 |
| `defaultEffortLabel` | [`server/drivers/opencode/task-settings.mjs:19`](../../server/drivers/opencode/task-settings.mjs#L19) | 46, 47, 75, 95 | 保留，存在局部引用候选 |
| `desktopWindowAction` | [`server/drivers/shared/desktop-window-provider.mjs:6`](../../server/drivers/shared/desktop-window-provider.mjs#L6) | 15 | 保留，存在局部引用候选 |
| `fusionWorkspaceSnapshot` | [`server/fusion/agent.mjs:31`](../../server/fusion/agent.mjs#L31) | 751 | 保留，存在局部引用候选 |
| `MODEL_VIEWS` | [`server/fusion/contract.mjs:28`](../../server/fusion/contract.mjs#L28) | 69, 69 | 保留，存在局部引用候选 |
| `workspaceQuery` | [`server/fusion/contract.mjs:47`](../../server/fusion/contract.mjs#L47) | 126 | 保留，存在局部引用候选 |
| `FUSION_ACTIONS` | [`server/fusion/control.mjs:13`](../../server/fusion/control.mjs#L13) | 471 | 保留，存在局部引用候选 |
| `fusionWorkspaceView` | [`server/fusion/control.mjs:149`](../../server/fusion/control.mjs#L149) | 464, 475 | 保留，存在局部引用候选 |
| `fusionTaskPrompt` | [`server/fusion/control.mjs:637`](../../server/fusion/control.mjs#L637) | 无 | 删除候选 |
| `FusionMcpServer` | [`server/fusion/mcp.mjs:5`](../../server/fusion/mcp.mjs#L5) | 118 | 保留，存在局部引用候选 |
| `FusionModelCatalog` | [`server/fusion/model-catalog.mjs:46`](../../server/fusion/model-catalog.mjs#L46) | 164 | 保留，存在局部引用候选 |
| `FusionRuntime` | [`server/fusion/runner.mjs:728`](../../server/fusion/runner.mjs#L728) | 775 | 保留，存在局部引用候选 |
| `FusionState` | [`server/fusion/state.mjs:38`](../../server/fusion/state.mjs#L38) | 180 | 保留，存在局部引用候选 |
| `fusionCursorProjects` | [`server/fusion/state.mjs:361`](../../server/fusion/state.mjs#L361) | 无 | 删除候选 |
| `downloadGrant` | [`server/http/transfer.mjs:101`](../../server/http/transfer.mjs#L101) | 165, 171, 222, 332 | 保留，存在局部引用候选 |
| `localHubBindingPath` | [`server/hub/adapter.mjs:11`](../../server/hub/adapter.mjs#L11) | 28 | 保留，存在局部引用候选 |
| `hubPublicKey` | [`server/hub/protocol.mjs:26`](../../server/hub/protocol.mjs#L26) | 40 | 保留，存在局部引用候选 |
| `detectAppUrl` | [`server/index.mjs:129`](../../server/index.mjs#L129) | 193 | 保留，存在局部引用候选 |
| `readPrivateJson` | [`server/integrations/chatgpt/auth.mjs:14`](../../server/integrations/chatgpt/auth.mjs#L14) | 35 | 保留，存在局部引用候选 |
| `MAX_TEXT` | [`server/integrations/chatgpt/local-files.mjs:6`](../../server/integrations/chatgpt/local-files.mjs#L6) | 30, 31, 33, 44 | 保留，存在局部引用候选 |
| `digest` | [`server/integrations/chatgpt/local-files.mjs:7`](../../server/integrations/chatgpt/local-files.mjs#L7) | 39, 83 | 保留，存在局部引用候选 |
| `definitions` | [`server/integrations/chatgpt/tools.mjs:16`](../../server/integrations/chatgpt/tools.mjs#L16) | 29, 40 | 保留，存在局部引用候选 |
| `correlateDevinCurrentReply` | [`server/integrations/ra-mcp/devin-receipt.mjs:13`](../../server/integrations/ra-mcp/devin-receipt.mjs#L13) | 无 | 删除候选 |
| `readDesktopProxy` | [`server/integrations/ra-mcp/egress.mjs:61`](../../server/integrations/ra-mcp/egress.mjs#L61) | 131 | 保留，存在局部引用候选 |
| `probeWebhookEgress` | [`server/integrations/ra-mcp/egress.mjs:150`](../../server/integrations/ra-mcp/egress.mjs#L150) | 192 | 保留，存在局部引用候选 |
| `createWebhookEgress` | [`server/integrations/ra-mcp/egress.mjs:192`](../../server/integrations/ra-mcp/egress.mjs#L192) | 279 | 保留，存在局部引用候选 |
| `canArchiveOperation` | [`server/integrations/ra-mcp/operation-archive.mjs:66`](../../server/integrations/ra-mcp/operation-archive.mjs#L66) | 74, 106 | 保留，存在局部引用候选 |
| `WindowsFileAccess` | [`server/integrations/ra-mcp/platform/windows-secure-files.mjs:47`](../../server/integrations/ra-mcp/platform/windows-secure-files.mjs#L47) | 140 | 保留，存在局部引用候选 |
| `createProxyDns` | [`server/integrations/ra-mcp/proxy-dns.mjs:122`](../../server/integrations/ra-mcp/proxy-dns.mjs#L122) | 153 | 保留，存在局部引用候选 |
| `dispatchCapacityHelp` | [`server/integrations/ra-mcp/schemas.mjs:44`](../../server/integrations/ra-mcp/schemas.mjs#L44) | 103 | 保留，存在局部引用候选 |
| `legacyDesktopEvent` | [`server/integrations/ra-mcp/task-outbox.mjs:12`](../../server/integrations/ra-mcp/task-outbox.mjs#L12) | 21, 33 | 保留，存在局部引用候选 |
| `durableAttentionFor` | [`server/integrations/ra-mcp/tasks.mjs:185`](../../server/integrations/ra-mcp/tasks.mjs#L185) | 209 | 保留，存在局部引用候选 |
| `isPublicWebhookAddress` | [`server/integrations/ra-mcp/webhook.mjs:20`](../../server/integrations/ra-mcp/webhook.mjs#L20) | 91, 101, 108, 115 | 保留，存在局部引用候选 |
| `postWebhook` | [`server/integrations/ra-mcp/webhook.mjs:63`](../../server/integrations/ra-mcp/webhook.mjs#L63) | 262 | 保留，存在局部引用候选 |
| `desktopAction` | [`server/operations.mjs:26`](../../server/operations.mjs#L26) | 192 | 保留，存在局部引用候选 |
| `scopedNativePermissions` | [`server/peer/native-agent.mjs:5`](../../server/peer/native-agent.mjs#L5) | 282 | 保留，存在局部引用候选 |
| `projectProcesses` | [`server/project-windows.mjs:156`](../../server/project-windows.mjs#L156) | 219, 220 | 保留，存在局部引用候选 |
| `probeProjectWindow` | [`server/project-windows.mjs:199`](../../server/project-windows.mjs#L199) | 298, 326 | 保留，存在局部引用候选 |
| `gitBlobSha` | [`server/publish/pages.mjs:23`](../../server/publish/pages.mjs#L23) | 64 | 保留，存在局部引用候选 |
| `remoteShas` | [`server/publish/pages.mjs:30`](../../server/publish/pages.mjs#L30) | 无 | 删除候选 |
| `appFiles` | [`server/publish/pages.mjs:36`](../../server/publish/pages.mjs#L36) | 41, 65 | 保留，存在局部引用候选 |
| `tunnelTransportConnected` | [`server/publish/tunnel.mjs:50`](../../server/publish/tunnel.mjs#L50) | 159 | 保留，存在局部引用候选 |
| `publishedTunnel` | [`server/publish/tunnel.mjs:69`](../../server/publish/tunnel.mjs#L69) | 无 | 删除候选 |
| `rememberTunnel` | [`server/publish/tunnel.mjs:76`](../../server/publish/tunnel.mjs#L76) | 104 | 保留，存在局部引用候选 |
| `catalogProvesAbsence` | [`server/session/selection-recovery.mjs:26`](../../server/session/selection-recovery.mjs#L26) | 19 | 保留，存在局部引用候选 |
| `TERMINAL_SIZE` | [`server/terminal-service.mjs:8`](../../server/terminal-service.mjs#L8) | 149, 149 | 保留，存在局部引用候选 |
| `TERMINAL_SCROLLBACK` | [`server/terminal-service.mjs:9`](../../server/terminal-service.mjs#L9) | 157 | 保留，存在局部引用候选 |
| `TerminalService` | [`server/terminal-service.mjs:22`](../../server/terminal-service.mjs#L22) | 284 | 保留，存在局部引用候选 |
| `ASR_FILES` | [`server/voice/config.mjs:8`](../../server/voice/config.mjs#L8) | 11 | 保留，存在局部引用候选 |
| `runtimes` | [`server/voice/service.mjs:14`](../../server/voice/service.mjs#L14) | 18, 54, 55, 59, 273, 284 | 保留，存在局部引用候选 |

### 仅测试导入（21）

| 导出 | 定义 | 测试引用 | 生产模块内候选引用 |
| --- | --- | --- | --- |
| `createTaskDiagnosticStore` | [`server/agent/task-diagnostics.mjs:122`](../../server/agent/task-diagnostics.mjs#L122) | test/regression/diagnostic-store.test.mjs:9 | 260 |
| `defineAgentDefinitions` | [`server/agents/definitions.mjs:30`](../../server/agents/definitions.mjs#L30) | test/regression/fusion-provider.test.mjs:21 | 60 |
| `createClaudeDriver` | [`server/drivers/claude/index.mjs:1`](../../server/drivers/claude/index.mjs#L1) | test/regression/claude-driver.test.mjs:9 | 无 |
| `refreshClaudeOverview` | [`server/drivers/claude/overview.mjs:80`](../../server/drivers/claude/overview.mjs#L80) | test/regression/claude-concurrency.test.mjs:85, test/regression/claude-nuc-offline.test.mjs:25 | 153 |
| `createClaudeReceiptStore` | [`server/drivers/claude/receipts.mjs:17`](../../server/drivers/claude/receipts.mjs#L17) | test/regression/claude-native.test.mjs:14 | 54 |
| `createSdkLoader` | [`server/drivers/claude/sdk.mjs:13`](../../server/drivers/claude/sdk.mjs#L13) | test/regression/claude-native.test.mjs:12, test/regression/claude-parity.test.mjs:16 | 160 |
| `createClaudeSettings` | [`server/drivers/claude/settings.mjs:19`](../../server/drivers/claude/settings.mjs#L19) | test/regression/claude-concurrency.test.mjs:167 | 42 |
| `ClaudeState` | [`server/drivers/claude/state.mjs:363`](../../server/drivers/claude/state.mjs#L363) | test/regression/claude-concurrency.test.mjs:24, test/regression/claude-fast-receipt.test.mjs:6, test/regression/claude-native.test.mjs:13, test/regression/claude-parity.test.mjs:15 | 1045 |
| `CodexState` | [`server/drivers/codex/app-server/state.mjs:76`](../../server/drivers/codex/app-server/state.mjs#L76) | test/regression/account-display.test.mjs:13, test/regression/codex-contract.test.mjs:135, test/regression/codex-directory.test.mjs:11 | 1475 |
| `readCodexNativeRequest` | [`server/drivers/codex/task/task-native.mjs:144`](../../server/drivers/codex/task/task-native.mjs#L144) | test/regression/codex-contract.test.mjs:138 | 548, 554, 648 |
| `codexViewIds` | [`server/drivers/codex/window/discovery.mjs:10`](../../server/drivers/codex/window/discovery.mjs#L10) | test/regression/codex-webview.test.mjs:4 | 206, 209, 232, 234 |
| `codexViewIds` | [`server/drivers/codex/window/index.mjs:1`](../../server/drivers/codex/window/index.mjs#L1) | test/regression/codex-webview.test.mjs:4 | 无 |
| `createOpenCodeDriver` | [`server/drivers/opencode/index.mjs:4`](../../server/drivers/opencode/index.mjs#L4) | test/regression/opencode-driver.test.mjs:6 | 无 |
| `OpenCodeState` | [`server/drivers/opencode/state.mjs:14`](../../server/drivers/opencode/state.mjs#L14) | test/regression/opencode-driver.test.mjs:8 | 568 |
| `fusionProviderFor` | [`server/fusion/agent.mjs:57`](../../server/fusion/agent.mjs#L57) | test/regression/fusion-provider.test.mjs:25 | 66 |
| `FusionRunner` | [`server/fusion/runner.mjs:22`](../../server/fusion/runner.mjs#L22) | test/regression/fusion-provider.test.mjs:31, test/regression/multi-fixture.test.mjs:198 | 729 |
| `handleHubRequest` | [`server/integrations/ra-mcp/hub-adapter.mjs:28`](../../server/integrations/ra-mcp/hub-adapter.mjs#L28) | test/regression/sixth-replay.test.mjs:134 | 102 |
| `createNativeTaskRoutes` | [`server/integrations/ra-mcp/native-apps.mjs:189`](../../server/integrations/ra-mcp/native-apps.mjs#L189) | test/regression/claude-native.test.mjs:17, test/regression/codex-contract.test.mjs:144 | 421 |
| `readNativeProgress` | [`server/integrations/ra-mcp/native-apps.mjs:416`](../../server/integrations/ra-mcp/native-apps.mjs#L416) | test/regression/codex-contract.test.mjs:144, test/regression/opencode-compat.test.mjs:167 | 419 |
| `prepareNativeTaskQuestion` | [`server/integrations/ra-mcp/native-apps.mjs:416`](../../server/integrations/ra-mcp/native-apps.mjs#L416) | test/regression/codex-contract.test.mjs:144, test/regression/cursor-compact.test.mjs:305 | 420 |
| `OperationRegistry` | [`server/operations.mjs:149`](../../server/operations.mjs#L149) | test/regression/pwa-diagnostics.test.mjs:21 | 277 |

### 单一调用方的薄封装候选（51）

统计单表达式函数或仅 `return` 一次的包装器，且只有一处命名导入或本模块调用点。一条导入关系后可能有多处真实调用。以下保留，须在合并调用方的范围内单独判断。

| 函数 | 定义 | 调用方或引用点 | 委托 |
| --- | --- | --- | --- |
| `startDispatchRecovery` | [`server/agent/dispatch-capacity.mjs:123`](../../server/agent/dispatch-capacity.mjs#L123) | server/index.mjs:32 | `Promise.all([...apps].map(app => {` |
| `wantsTaskEvent` | [`server/agent/task-events.mjs:10`](../../server/agent/task-events.mjs#L10) | server/integrations/ra-mcp/tasks.mjs:15 | `[...consumers].some(consumer => {` |
| `allAgentIds` | [`server/agents/registry.mjs:53`](../../server/agents/registry.mjs#L53) | server/drivers/shared/desktop-task-runtime.mjs:228 | `Object.keys(AGENT_REGISTRY)` |
| `confirmMcpControl` | [`server/control-log.mjs:123`](../../server/control-log.mjs#L123) | server/integrations/ra-mcp/tools.mjs:21 | `write(db => db.prepare(&#96;UPDATE controls SET outcome = 'SUCCEEDED', reason_code = NULL` |
| `catalogSession` | [`server/drivers/claude/overview.mjs:27`](../../server/drivers/claude/overview.mjs#L27) | server/drivers/claude/ui.mjs:24, test/regression/claude-concurrency.test.mjs:85 | `sessions.get(id)` |
| `claudeQueueRows` | [`server/drivers/claude/queue.mjs:80`](../../server/drivers/claude/queue.mjs#L80) | server/drivers/claude/driver.mjs:7, test/regression/claude-parity.test.mjs:22 | `[...load().values()].filter(row => sameClaudeConversation(row.binding, binding)` |
| `claudeAppendNotices` | [`server/drivers/claude/queue.mjs:109`](../../server/drivers/claude/queue.mjs#L109) | server/drivers/claude/ui.mjs:16 | `[...load().values()].filter(row => row.native && sameClaudeConversation(row.binding, binding)` |
| `createCodexDriver` | [`server/drivers/codex/driver.mjs:23`](../../server/drivers/codex/driver.mjs#L23) | server/drivers/codex/index.mjs:5, test/regression/codex-driver.test.mjs:4 | `defineDriver({` |
| `readCodexUsage` | [`server/drivers/codex/ui/account-usage.mjs:86`](../../server/drivers/codex/ui/account-usage.mjs#L86) | server/drivers/codex/ui/index.mjs:38 | `(async () => {` |
| `readCodexBackendModels` | [`server/drivers/codex/ui/model-settings.mjs:41`](../../server/drivers/codex/ui/model-settings.mjs#L41) | server/drivers/codex/task/environment.mjs:7 | `codexModelList({ thread: true, client }, { modelProvider })` |
| `discoverCursorWindows` | [`server/drivers/cursor/discovery.mjs:3`](../../server/drivers/cursor/discovery.mjs#L3) | server/windows.mjs:1 | `readDesktopWindows(editor, report, title => title === 'Cursor Agents' ? 'agents' : null)` |
| `discoverDevinWindows` | [`server/drivers/devin/discovery.mjs:3`](../../server/drivers/devin/discovery.mjs#L3) | server/windows.mjs:2 | `readDesktopWindows(editor, report)` |
| `readDevinActionProfile` | [`server/drivers/devin/task-native.mjs:311`](../../server/drivers/devin/task-native.mjs#L311) | server/drivers/devin/task.mjs:5 | `call(source.cdp, &#96;nativeSessionInfo('devin', ${JSON.stringify(row.threadId)}, 'devinActions')&#96;, cont` |
| `abortOpenCodeTurn` | [`server/drivers/opencode/native-operations.mjs:15`](../../server/drivers/opencode/native-operations.mjs#L15) | server/drivers/opencode/driver.mjs:8 | `client.request(sessionRoute(threadId) + '/abort', { ...options, method: 'POST' })` |
| `openCodeSignals` | [`server/drivers/opencode/task-signals.mjs:1`](../../server/drivers/opencode/task-signals.mjs#L1) | server/drivers/opencode/task.mjs:20 | `openCode.subscribe((threadId, event) => {` |
| `desktopWindowAction` | [`server/drivers/shared/desktop-window-provider.mjs:6`](../../server/drivers/shared/desktop-window-provider.mjs#L6) | server/drivers/shared/desktop-window-provider.mjs:15 | `call(expression(app, id, action, value))` |
| `fusionDeliveryReady` | [`server/fusion/control.mjs:306`](../../server/fusion/control.mjs#L306) | server/fusion/runner.mjs:12 | `controller.works.filter(work => work.status === 'running' && !work.candidate` |
| `peerFusionProjects` | [`server/fusion/remote-peer.mjs:8`](../../server/fusion/remote-peer.mjs#L8) | server/fusion/control.mjs:9 | `peerWorkspaceBindings().map(({ target, workspace }) => ({` |
| `fusionReviewKey` | [`server/fusion/state.mjs:302`](../../server/fusion/state.mjs#L302) | server/fusion/runner.mjs:13 | `crypto.createHash('sha256').update(JSON.stringify([items.map(row => [row.attemptId, row.waitingFor])` |
| `fusionBindingInUse` | [`server/fusion/state.mjs:328`](../../server/fusion/state.mjs#L328) | server/agent/session-actions.mjs:9 | `allFusionRuns().some(controller => controller.bindings.some(binding => binding.role !== 'main' && bi` |
| `uploadName` | [`server/http/transfer/posix.mjs:6`](../../server/http/transfer/posix.mjs#L6) | server/http/transfer.mjs:21 | `path.posix.basename(name)` |
| `joinPath` | [`server/http/transfer/posix.mjs:8`](../../server/http/transfer/posix.mjs#L8) | server/http/transfer.mjs:21 | `path.posix.join(directory, name)` |
| `videoUrl` | [`server/http/video.mjs:14`](../../server/http/video.mjs#L14) | server/file-preview.mjs:3 | `mediaUrl('video', file, deviceId)` |
| `pdfUrl` | [`server/http/video.mjs:15`](../../server/http/video.mjs#L15) | server/file-preview.mjs:3 | `mediaUrl('pdf', file, deviceId)` |
| `serveVideo` | [`server/http/video.mjs:53`](../../server/http/video.mjs#L53) | server/http/api.mjs:16 | `serveRange(req, res, grant, 'video/mp4')` |
| `servePdf` | [`server/http/video.mjs:54`](../../server/http/video.mjs#L54) | server/http/api.mjs:16 | `serveRange(req, res, grant, 'application/pdf', true)` |
| `localHubBindingPath` | [`server/hub/adapter.mjs:11`](../../server/hub/adapter.mjs#L11) | server/hub/adapter.mjs:28 | `path.join(dir, 'hub-adapter', 'binding.json')` |
| `exposedTools` | [`server/integrations/chatgpt/tools.mjs:40`](../../server/integrations/chatgpt/tools.mjs#L40) | server/integrations/chatgpt/dispatch.mjs:8 | `definitions.filter(t => {` |
| `pendingOutboundEvents` | [`server/integrations/ra-mcp/tasks.mjs:225`](../../server/integrations/ra-mcp/tasks.mjs#L225) | server/integrations/ra-mcp/events.mjs:12, test/regression/claude-facade.test.mjs:168, test/regression/codex-contract.test.mjs:139, test/regression/cursor-compact.test.mjs:302, test/regression/devin-compact.test.mjs:379, test/regression/multi-fixture.test.mjs:201, test/regression/opencode-compat.test.mjs:168, test/regression/sixth-replay.test.mjs:138 | `store.pendingRows().flat().map(event => ({ ...event, deliveries: event.deliveries &#124;&#124; {} }))` |
| `pendingTaskContinuations` | [`server/integrations/ra-mcp/tasks.mjs:230`](../../server/integrations/ra-mcp/tasks.mjs#L230) | server/integrations/ra-mcp/events.mjs:12 | `heldTasks().filter(row => row.state === 'UNKNOWN' && row.pending_continuation?.task_id)` |
| `recordOutboundDelivery` | [`server/integrations/ra-mcp/tasks.mjs:235`](../../server/integrations/ra-mcp/tasks.mjs#L235) | server/integrations/ra-mcp/events.mjs:12, test/regression/sixth-replay.test.mjs:138 | `exclusive(owner + ':' + id, () => {` |
| `watchQueuedTaskDispatch` | [`server/integrations/ra-mcp/tasks.mjs:493`](../../server/integrations/ra-mcp/tasks.mjs#L493) | server/integrations/ra-mcp/tools.mjs:24 | `taskDispatch.watch((device, id) => cdpRead.run(null, () => withOperation(null, () => start(device, i` |
| `recordLateNativeCreation` | [`server/integrations/ra-mcp/tasks.mjs:641`](../../server/integrations/ra-mcp/tasks.mjs#L641) | server/integrations/ra-mcp/tools.mjs:24 | `exclusive(device.id+':'+id, async () => {` |
| `recordNativeReceipt` | [`server/integrations/ra-mcp/tasks.mjs:654`](../../server/integrations/ra-mcp/tasks.mjs#L654) | server/integrations/ra-mcp/tools.mjs:24 | `exclusive(device.id+':'+id, async () => {` |
| `startTask` | [`server/integrations/ra-mcp/tasks.mjs:686`](../../server/integrations/ra-mcp/tasks.mjs#L686) | server/integrations/ra-mcp/tools.mjs:24 | `exclusive(device.id+':'+id,async()=>{` |
| `approveTask` | [`server/integrations/ra-mcp/tasks.mjs:1469`](../../server/integrations/ra-mcp/tasks.mjs#L1469) | server/integrations/ra-mcp/tools.mjs:24 | `exclusive(device.id+':'+id,async()=>{` |
| `probeLatency` | [`server/latency.mjs:7`](../../server/latency.mjs#L7) | server/routes.mjs:9 | `Promise.all([...new Set(message.ids &#124;&#124; [])].slice(0, 8).map(async id => {` |
| `desktopAction` | [`server/operations.mjs:26`](../../server/operations.mjs#L26) | server/operations.mjs:192 | `isDesktopAction(message, session.app, session.mode)` |
| `publishDesktopState` | [`server/operations.mjs:283`](../../server/operations.mjs#L283) | server/native-windows.mjs:6 | `registry.publishState(deviceId, message)` |
| `pwaDiagnostic` | [`server/operations.mjs:284`](../../server/operations.mjs#L284) | server/ws/scheduler.mjs:3 | `registry.diagnostic(session, message)` |
| `beginOperation` | [`server/operations.mjs:285`](../../server/operations.mjs#L285) | server/ws/scheduler.mjs:3 | `registry.begin(session, message)` |
| `captureOperation` | [`server/operations.mjs:286`](../../server/operations.mjs#L286) | server/session.mjs:19, test/regression/pwa-diagnostics.test.mjs:21 | `registry.capture(session, message)` |
| `subscribeOperations` | [`server/operations.mjs:287`](../../server/operations.mjs#L287) | server/ws.mjs:8 | `registry.subscribe(deviceId, client, replay)` |
| `lookupOperations` | [`server/operations.mjs:288`](../../server/operations.mjs#L288) | server/routes.mjs:19, test/regression/pwa-diagnostics.test.mjs:21 | `registry.lookup(deviceId, client, ids, kinds)` |
| `stopPhoneControl` | [`server/phone/control.mjs:9`](../../server/phone/control.mjs#L9) | server/http/api.mjs:28 | `registry.stop(deviceId, id)` |
| `phoneTicket` | [`server/phone/control.mjs:10`](../../server/phone/control.mjs#L10) | server/http/api.mjs:28 | `registry.ticket(device, request)` |
| `gitBlobSha` | [`server/publish/pages.mjs:23`](../../server/publish/pages.mjs#L23) | server/publish/pages.mjs:64 | `crypto.createHash('sha1').update(&#96;blob ${buf.length}\0&#96;).update(buf).digest('hex')` |
| `spawnPty` | [`server/terminal/posix.mjs:5`](../../server/terminal/posix.mjs#L5) | server/terminal-service.mjs:13 | `pty.spawn(shell, args, options)` |
| `closePty` | [`server/terminal/posix.mjs:10`](../../server/terminal/posix.mjs#L10) | server/terminal-service.mjs:13 | `terminal.process.kill()` |
| `appUrl` | [`server/util.mjs:21`](../../server/util.mjs#L21) | server/publish/pages.mjs:9 | `resolveAppEntry({ ...loadConfig(), publishRepo: PUBLISH_REPO })` |
| `windowLeased` | [`server/window-use.mjs:14`](../../server/window-use.mjs#L14) | server/project-windows.mjs:16 | `locks.has(key(app, id))` |

### 确认不可达的定义

| 范围 | 定义 | 保留路径 |
| --- | --- | --- |
| 配置与 Claude 能力 | `DEVIN_CDP_URL`、`CONFIG_FILE`、`claudeTaskCapabilities` | `server/agents/definitions.mjs` 仍提供 Devin 的环境变量键和 Claude 能力声明。 `EDITORS` 仍使用声明计算 CDP 地址。 |
| Fusion 与 Devin 回执 | `fusionTaskPrompt`、`fusionCursorProjects`、`correlateDevinCurrentReply` | Fusion 派发使用 `fusionTaskInput` 和统一项目标识。Devin 在驱动中核对消息及回合，仍调用 `matchesDevinNativePrompt`。 |
| 发布 | `remoteShas`、`publishedTunnel` | GitHub Pages 当前上传流程保留 `syncApp`。隧道连接检测保留 `tunnelReady` 和 `loggedUrl` 的当前调用方。 |

其余保留项见上表与覆盖清单。无法解析的 Claude SDK 自定义入口和编辑器 renderer 外部模块按动态能力保留。独立 Hub 与子进程均有生产启动器。
