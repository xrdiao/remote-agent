# 驱动依赖的外部契约

本文描述 v600 候选（源码 `d82580ec`）的接入契约。运行时能力取决于具体传输、会话、原生版本与登录状态。

## 默认路由

| 软件 | 未指定传输的新建 | 桌面与能力边界 |
| --- | --- | --- |
| Codex | `codex:app-server`，后台地址 `backend` | VS Code CDP 用于辅助发现和刷新侧栏。对话、队列、Steer、设置及原生请求走 App Server，受原生单写者约束。 |
| Claude Code | `claude:agent-sdk`，无需窗口 | SDK 负责会话、审批、提问和设置。队列由 RA 管理，目标支持读取、设置与清除。 |
| Cursor / Grok | `cursor:acp`，后台地址 `backend` | 旧版 `cursor:cdp` 需要兼容窗口。编辑器与 CLI 分库。 |
| Devin | `devin:acp`，后台地址 `backend` | `devin:cdp` 按明确窗口或已确认原生所有者附着。Local ID 可共享，活动请求由持有连接处理。 |
| OpenCode | `opencode:api`，本机 HTTP 与 SSE | 支持原生权限和提问。无 Queue、Steer 或 Fast。 |
| Antigravity | `agy:acp`，无需窗口 | `agy:desktop` 使用 `window_id=desktop` 和项目路径，首次发送时创建原生会话，仅空闲发送。CLI 与 Desktop 分库。 |

Fusion 的主、子 Agent 走后台传输。Codex、Claude、Grok CLI、Devin ACP 和 Antigravity CLI 可作为主或子 Agent，OpenCode 仅作为子 Agent。路由与角色声明见 `server/agents/definitions.mjs`。

## Cursor

下表是现有 `cursor:cdp` 对兼容旧版 Cursor 的依赖。Grok Build 3.32 起的正式安装包拒绝驱动需要的调试参数。新版 Agents Window 自带归档，RA 当前的 `manage_session` 不具备该传输，仍报告归档不支持。Grok CLI 已接入单独的 `cursor:acp` 后台传输。见 [编辑器传输复核](backend-unification-probe.md#grok-build-编辑器传输复核)。

| 外部依赖 | 用途和源码 |
| --- | --- |
| CDP /json/list 的 id、type、title、webSocketDebuggerUrl，Cursor Agents 窗口标题，workbench product.cursorVersion / version | 发现、版本和 renderer 选择。server/drivers/cursor/discovery.mjs、server/drivers/shared/window-discovery.mjs、server/drivers/shared/page/compatibility.js |
| .aislash-editor-input、.ui-prompt-input-editor__input、.ProseMirror、[contenteditable="true"]、[data-message-id]、[data-queue-row]、[data-queue-action="steer"]、.vscode-model-picker__trigger、aria-label / aria-disabled | 归属明确的输入框、聊天项、队列和模型页。server/drivers/shared/page/common.js、server/drivers/cursor/page/{composer,menus,session-actions,chat-extract}.js |
| React __reactFiber 前缀、memoizedProps、return、provider 上的 _instantiationService 与 _parent / _services._entries、invokeFunction、accessor.get | 定位真实 composerService、composerDataService、backgroundComposerService、nativeHostService、composerModesService。server/drivers/cursor/page/session-actions.js |
| composerChatService.submitChatMaybeAbortCurrent、getHandleIfLoaded、getComposerDataIfLoaded、getComposerBubbleUntracked、_composerMessageStorageService.retrieveMessagesBatch、fullConversationHeadersOnly、conversationMap、bubbleId、composerId、requestId、chatGenerationUUID | 新建、发送、原生历史和代际回执。server/drivers/cursor/page/session-actions.js、server/drivers/cursor/task-native.mjs |
| getQueueItems、submitQueueItem、promoteQueueItemToSteer、isSteeringAvailable、delivery.kind/expectedRunId/injectionId/messageId、isOptimistic/isSteer | 入队与插话证据。server/drivers/cursor/page/session-actions.js、server/drivers/cursor/page/chat-cursor-times.js |
| _modelConfigService、getSelectedModelsForComposer、setModelConfigForComposer、selectedModels、reasoning_effort、原生问题和终端权限卡片、composer 终止操作 | 模型、effort、审批、提问、取消。server/drivers/cursor/page/{session-actions,menus,chat-native-items}.js |
| nativeHost.openWindow、Cursor CLI 的项目路径 | 项目窗口协作。server/drivers/cursor/page/session-actions.js、server/launch.mjs |

### Grok CLI 后台

`server/drivers/cursor/acp/` 使用 `grok agent stdio` 和 ACP v1。可选 `RA_CURSOR_BIN` 指定绝对可执行启动入口，启动失败返回具体原因，无自动改用其他程序。未设置时从 PATH 或用户 bin 找 `grok`，也接受经 `--version` 证实为 Grok 的 `agent`。能力表报告 `protected`、CLI 版本、ACP 协议和动作边界。使用 `app=cursor` 新建且未指定传输时默认选择 ACP，自动复用也按后台传输筛选。旧调用仍可传 `window_id=backend`。续接沿用目录返回的后台地址与 `acp/grok/<UUID>`。显式选择 `cursor:cdp` 时须提供兼容窗口，旧桌面绑定仍按原传输处理。后台支持文本发送、RA 排队、提问、单次权限、模型与 effort，以及关闭连接。后台不支持 Steer、Fast、发送附件、归档或重命名。

| 外部依赖 | 用途 |
| --- | --- |
| `initialize`、`authMethods.grok.com`、`loadSession`、`sessionCapabilities.list/close` | 握手后以只读 `session/list` 确认登录。目录和能力探测共用认证失败退避，已确认未登录时保留原启动方式和版本信息。 |
| `session/new/list/load/close`、`sessionId`、`cwd`、`nextCursor` | 按规范化项目过滤。空会话首发前不进原生列表，在原进程内保留新建绑定。关闭释放连接，保留持久历史。 |
| `session/prompt`、`session/update`、`session/cancel`、`stopReason`、`_meta.sessionId/promptId` | 原 JSON-RPC 客户端 ID 贯穿账本和中断，原生终态 `promptId` 写入结果 ID。恢复时缺少原终态证据保持 UNKNOWN。 |
| `session/request_permission`、`optionId`、`toolCallId` | 原生请求 ID 可为整数 0，账本以 `grok:n:0` 绑定，响应仍发送数字 0。仅接受已公布的单次选项。 |
| `configOptions.model`、`reasoning_effort`、`modes`、`session/set_config_option`、`session/set_mode`、`current_mode_update` | 分别确认模型、effort 和模式设置。模式以 MCP 的 `permission` 读写。 |
| 回放 `_meta.messageId`、文本、工具、图片块 | 保留用户消息和工具的原生 ID。助手缺原生 ID 时标记 `ra_display`。PWA 展示历史图片，本次后台发送为文本。 |

## Devin

| 外部依赖 | 用途和源码 |
| --- | --- |
| CDP 窗口、版本 product.windsurfVersion / version、[data-slate-editor]、[data-devin-input-box]、可见 Send/Queue/Cancel 按钮、[data-queue-row]、[data-queue-item-id]、[data-transcript-row-key] | 窗口、草稿、队列、原生聊天渲染。server/drivers/devin/{discovery,window}.mjs、server/drivers/shared/page/common.js、server/drivers/devin/page/{devin,chat-devin-transcript}.js |
| React fiber 的 alternate / return / memoizedProps、context store、sessionId、channelId、isSecondaryComposer、onSubmit / onEnqueue、checkAndSubmit、isInputEmpty、submitDisabled | shared ACP 只在同一 session store 和可用 Send 控件确认后调用真实 handler。server/drivers/devin/page/devin.js |
| legacy Redux 的 acpStore.getState / subscribe / dispatch，focusedSessionId、perSession、sessions、clientRequests、agentRequests.byId、tryGetAcpSingleton、handleSend、isQueueDisabled | legacy ACP 与 Cloud 分支，目录、提交和权限。server/drivers/devin/page/{devin,session-actions}.js |
| shared ACP 的 listedSessions / isKnownSession / getSessionRow / sessionProviderId、session handle 的 store.getState / subscribe、connection.send / request、respondToClientRequest | 获取和对账原会话、原请求与回合。server/drivers/devin/page/{devin,session-actions}.js |
| ACP session/list、session/new、session/prompt、session/cancel、session/request_permission；messages、optimisticMessages、loadStatus、lastKnownTranscriptSummary、currentTurnId、turnStats、cognition.ai/clientMessageId | 区分原生提问、权限、终态和迟到回执。server/drivers/devin/page/{devin,session-actions,chat-devin-transcript}.js、server/drivers/devin/task-native.mjs |
| visibleModelConfigs、模型选择器和模型 setter、session configOptions、connector 的 cognition.ai/midTurnPrompts | 原生设置和能力判断，缺失时记录待核对。server/drivers/devin/page/{menus,devin}.js |
| Devin CLI 的窗口启动参数与项目路径 | 编辑器进程创建。server/launch.mjs、server/drivers/devin/ui.mjs |

Devin 后台使用受保护的 `RA_DEVIN_BIN` 绝对路径，或通过 PATH 与 `~/.local/bin` 查找 `devin`，执行 `devin acp --process-model daemon`。CLI 3000.16.16 已验证原生 ACP v1。喂给驱动的会话地址为 `window_id=backend` 与 `acp/devin-cli/<sessionId>`；窗口和后台共享后者。

| ACP 接口或字段 | 行为 |
| --- | --- |
| `initialize`、`session/list({cwd})`、`cognition.ai/isLocked`、`cognition.ai/daemon/sessionStatus` | 验证 Local ACP 能力、项目过滤和另一个连接的持有状态。 |
| `session/new`、`cognition.ai/persistOnCreate`、`session/load`、`session/close` | 新建即持久，读回或设置后释放持有。竞争时原生 `-32015`，禁止重投或抢占。 |
| `session/prompt`、`cognition.ai/clientMessageId`、`cognition.ai/userMessageId`、`stopReason` | 以同一原生用户消息 ID 核对提交和终态。迟到的回执沿原 ID 对账。新连接的历史不含旧请求的 `stopReason`，部分回复不作为成功证据。 |
| `session/update`、`cognition.ai/eventId`、`toolCallId` | 回放文本和工具身份。实时助手片段可没有事件 ID。 |
| `session/request_permission`、`cognition.ai/editableCommand`、`optionId`、`session/cancel` | 权限请求匹配同一工具，只允许一次或拒绝一次；同工具更新确认应答。取消等待原 prompt 的 `cancelled` 回执。 |
| `elicitation/create`、`_session/elicitation` | 结构化问题进入等待态，按同一原生 RPC 请求答复。发送后保留待确认状态，按同一回合的原生进展或终态确认；不可映射的表单只提供拒绝或交给原生界面。 |
| `_cognition.ai/session/rename`、`session/archive` | 对空闲、未被持有且未归档的会话操作，重新读取原生目录确认标题或归档状态。 |
| `session/set_config_option`、`configOptions` | 读取和写回模型、模式。后台有 RA 排队，无独立 effort、Fast、附件、文件引用或 Steer。 |

Desktop 历史列表可以识别同一个原生 Local ID。ACP 创建的会话在 `session/close` 返回成功且列表报 `held=false` 后，Desktop 的原生加载仍可能返回 `-32015`。反向测试在关闭持有窗口后可用 ACP 按原 ID 回放 Desktop 历史。能力中的 `support_boundaries` 记录两个方向，保持原生单写者约束。见 [Devin 关闭前后对照](backend-unification-probe.md#devin-desktop-加载失败的关闭前后对照)。

## Codex

| 外部依赖 | 用途和源码 |
| --- | --- |
| VS Code workbench / Codex WebView CDP、React 查询缓存的 `refetchQueries` | 可选刷新桌面最近会话列表。入口为 `server/drivers/codex/window/{discovery,catalog}.mjs`。 |
| CLI / App Server 的 initialize → initialized，JSON-RPC id / result / error / method / params，serverInfo / userAgent（如提供） | stdio 或 Unix socket 的连接代际。server/drivers/codex/app-server/client.mjs |
| thread/list、thread/read、thread/loaded/list、thread/start、thread/resume、thread/settings/update、thread/name/set、thread/archive、thread/queue/list / add / update / start / delete、turn/start / steer / interrupt / settings/update、model/list、account/read、config/read、config/value/write | 会话、发送、排队、停止、模型、账号和选项。server/drivers/codex/app-server/{state,directory}.mjs、server/drivers/codex/task/ |
| threadId、turn.id / status / items、input、clientUserMessageId、expectedTurnId、cwd、approvalsReviewer、approvalPolicy、sandbox、queuedSubmission、turn/started / completed、thread/status/changed | 身份、占用、回执、模型与权限读回。server/drivers/codex/app-server/state.mjs |
| item/commandExecution/requestApproval、item/fileChange/requestApproval、item/permissions/requestApproval、item/tool/requestUserInput、mcpServer/elicitation、serverRequest/resolved | 精确待办、原生应答和已解决回执。server/drivers/codex/app-server/{client,state}.mjs |
| CODEX_BIN 或扩展 bin 目录，app-server 与 -c thread_unload_delay_secs=0、--listen unix://…，侧栏命令 Codex: Open Codex Sidebar | CLI 启动和侧栏发现。server/drivers/codex/app-server/client.mjs、server/drivers/codex/ui/index.mjs |

独立客户端可以按相同 cwd 和原生 ID 读 `thread/list`、`thread/read`、`thread/turns/list`。已加载在另一个连接的线程可能在本连接报 `notLoaded`；没有结束时间的持久历史 `interrupted` 不能确认取消。VS Code 持有 writer 时，独立 App Server 对同一线程的 `thread/resume` 返回 `-32600` 和 `thread <id> already has an active writer`，只有持有连接收到该回合的原生审批与提问。RA 按原生冲突返回，Codex 的聊天、设置和写入均通过 App Server。证据版本为 VS Code 扩展 26.1123.101703、App Server 0.173.0-alpha.4.1。见 [后台统一实机探查](backend-unification-probe.md#codex)。

## Claude Code

| 外部依赖 | 用途和源码 |
| --- | --- |
| @anthropic-ai/claude-agent-sdk 的 package.json version / claudeCodeVersion、query / listSessions / getSessionInfo / getSessionMessages | SDK 与会话目录契约。server/drivers/claude/sdk.mjs、server/drivers/claude/state.mjs |
| query 的 AsyncIterator 输入，query.close / interrupt 与设置、metadata 方法，options.cwd / resume / sessionId / permissionMode、canUseTool、逐回合 message UUID | 提交、实际权限、长工具取消和回复绑定。server/drivers/claude/state.mjs、server/drivers/claude/driver.mjs |
| system/init、user、assistant、stream_event、result、tool_progress、command_lifecycle、active_goal、rate_limit_event；session_id、uuid、user_message_uuid / user_message_uuids、parent_tool_use_id、tool_use_id、terminal_reason、is_error | 原生用户消息、进度、审批、取消与终态。tool_progress 为补充证据。server/drivers/claude/{state,protocol,transcript}.mjs |
| canUseTool 允许或拒绝的响应对象、AskUserQuestion 工具输入、原生权限回调 on tool result / aborted_tools / aborted_streaming | 精确审批和中断。server/drivers/claude/{protocol,state,task}.mjs |
| 选择的 CLI（含 RA_CLAUDE_BIN）、--version、agents --json、auth status，以及 SDK CLI 的环境和入口保护 | CLI 运行、当前会话归属与登录状态。实际选中的 CLI 与 SDK 的 bundled CLI 版本分开。server/drivers/claude/sdk.mjs |
| /goal 与本地会话项、@ 文件引用与附件 content blocks | 支持读取、设置、清除目标。没有原生可核对的目标暂停和恢复契约。server/drivers/claude/{state,file-mentions,session-management}.mjs |

## OpenCode

| 外部依赖 | 用途和源码 |
| --- | --- |
| GET /global/health 的 healthy 与可选 version、GET /global/event SSE 的 data JSON / payload / type / properties | 可用性、版本、信号。server/drivers/opencode/{client,state}.mjs |
| /experimental/session、/session/:id、/session/:id/message、/session/status、/config、/config/providers、/command，分页 x-next-cursor | 目录、绑定、历史、状态、模型和命令目录。server/drivers/opencode/{client,driver,task-progress,task}.mjs |
| POST /session、/session/:id/prompt_async、/command、/summarize、/abort，PATCH /session/:id，GET /permission /question 与各自 reply / reject | 会话管理、发送、停止、权限和问答。server/drivers/opencode/{driver,native-operations,task}.mjs |
| directory、messageID、sessionID、parentID、model.providerID / modelID、parts、permission / question 请求的 tool.messageID / callID、finish、time.completed | 精确项目、用户消息、请求及工具终态。server/drivers/opencode/{task,task-progress,task-requests}.mjs |
| message.updated / part.updated / part.delta、session.status / session.error、permission.asked / replied、question.asked / replied / rejected | 异步提交接受、原生失败和待办。server/drivers/opencode/state.mjs |
| opencode --version、opencode serve 的本机绑定配置 | 服务引导。server/drivers/opencode/launch.mjs |

## Antigravity CLI

| 接口 | 使用字段及退化行为 |
| --- | --- |
| CLI 启动 | `agy acp`（stdio）、`agy models`（文本模型行）共用启动选择。指定绝对路径 `RA_AGY_BIN` 时只启动该包装脚本并报告 `protected: true`。未设置时从 PATH 和 `~/.local/bin` 选取可执行文件并报告 `protected: false`。 |
| ACP 握手 | `initialize` 读 `protocolVersion=1`、`agentInfo.version`、`agentCapabilities`。未登录、CLI 不存在、包装器不可用或握手失败分别返回原因。 |
| 会话 | `session/list` 的 `sessionId,cwd,title,updatedAt,nextCursor`；`session/new/load` 与 `session/close` 用同一原生 UUID 和项目。 |
| 消息与控制 | `session/prompt` 的字符串请求 ID、`session/update` 的消息与工具 chunk、`stopReason`；`session/cancel`；`session/request_permission` 的 JSON-RPC ID、`toolCallId`、`optionId`、执行命令的 `rawInput.CommandLine`。 |
| 设置与附件 | `session/set_config_option` 读回 `model,thought_level,mode`；按握手能力传 ACP `image`、`resource` blocks。 |

主控用 `mcpServers` 注入 stdio，MCP 2026-07-28 使用 `server/discover`、`tools/list`、`tools/call`，ACP 工具帧使用 `mcp_ra-fusion_` 名称前缀和 `args.toolSummary` 注解。真实样本的文本历史无原生消息 ID，已发送图片未在回放里出现，文件回放为 `resource_link`。接入依据与测试会话 ID 见 [接入调研](agy-integration.md)。

## Antigravity Desktop

| 接口 | 使用字段及退化行为 |
| --- | --- |
| 启动与 CDP | `antigravity --remote-debugging-pipe`，FD 3/4 的 NUL 分帧 JSON，`Browser.getVersion`，唯一 loopback HTTPS renderer。私有 UNIX socket 可在控制器离开后维持 pipe。已有非受管实例返回不可用。 |
| 原生项目与目录 | React 上下文的 `projectManagementService.projectListStateProvider`、`getProjectStateProvider` 及 `projectResources.resources[].type.value.folderUri`。目录取 `conversation-row-sidebar` 的 `data-cascade-id`、本地 projectId 与归档状态。 Antigravity 2.38.0 的 `sidebar-add-project-button` → New Project 打开系统 portal 目录选择器。现役 pipe owner 不开放 `Page.setInterceptFileChooserDialog`。 |
| 本地新建与续写 | `project-selector-trigger`、`project-selector-item`、`location-selector-trigger`、Lexical editor 和 `send-button`。新建先验证 This Computer 项目，发送后确认路由 UUID、项目及新增用户消息。 |
| 历史与取消 | `user-message-content`、`planner-response-text` 与 `input-cancel-button`。原生 `user-message-media-scroll` 已验证能在重开后呈现图片。RA 输出可见文本和有来源标记的观察键，工具结果块、图片历史 API 和独立原生消息 ID 未确认。 |
| 审批 | `interaction-takeover-card`、`permission-target-editor`、`interaction-continue-button`。原生值 `1` 对应本次允许，`__write_in__` 对应 No；数字序号在 label 文本中占独立一行。提交前复核原回合与精确卡片。 |
| 设置与归档 | `model-selector-trigger` 读取模型标签，`permissions-preset-option-default/request_review` 切换并读回权限档；`conversation-archive-button` 按已绑定的原生会话归档。模型写入、独立 effort 和纯 CDP Add Folder 仍为能力边界。RA 桌面历史输出可见文本，原生工具与图片的结构化回放待核实。见 [v573 桌面四项补测预检](backend-unification-probe.md#antigravity-v573-桌面四项补测预检)。 |

## 历史原生软件证据

下列记录仅覆盖各自标注的原生版本、RA 版本与动作。v600 配对 Chrome 验证了签名 WebSocket、设置回包、双镜像表单和 PWA/MCP 保存冲突。隔离 MCP HTTP 验证了 Devin ACP 问答的等待、提交及确认，原生 ACP 和桌面响应使用协议夹具。当前待实测项见[交接](../../HANDOFF.md)。

| 软件／传输 | 能核对的版本 | 实机证据和限制 |
| --- | --- | --- |
| Codex App Server | b202ee3 验收未记录具体 CLI 版本 | 新建、发送、续写、审批和取消已有实机通过项。当前证据不足以把这些结果绑定到某个 Codex CLI 版本。 |
| Codex VS Code | openai.chatgpt 26.1021.22027，Linux x64 | 历史受控 CDP 提交和原生回复通过。该次草稿残留缺陷仍存在，且记录来自 v374。只作为当次窗口发送证据。见 docs/problem.md 第 13.5 节。 |
| Cursor | 原始验收未记录软件版本 | b202ee3 新建与续写通过。若之后读到主版本，也不能倒填先前任务。 |
| Grok CLI | 2.0.9 / ACP v1 | 原生首发、续写、目录、历史、模式、审批和取消有实测。候选运行时的首发、续写、模式与文本回放已复验。编辑器和 CLI 分库。 |
| Devin | 原始验收未记录软件版本，确认 shared ACP renderer | b202ee3 免审批与需审批续写通过。legacy 和 Cloud 需要各自版本证据。 |
| Claude | SDK 0.3.334 / CLI 2.1.334 | 实际 SDK 的隔离测试确认精确取消，b202ee3 NUC 的审批、收发和取消已有实机证据。只写证据明确关联的动作，实际 launcher 版本需独立确认。 |
| OpenCode | 1.15.5 | 已证实 RA 原生失败判定与保留 SQLite 错误。服务未完成成功发送验收，版本仍为未验证。 |
| Antigravity CLI | agy 1.5.23 / ACP v1 | NUC 经包装器核对握手、新建、列目录、文本及图片发送、effort 读回、文本加载、关闭。经原生 ACP 和隔离账本复测权限、取消、队列、项目文件和现代 stdio 工具。NUC v570 专用配对 PWA 已核对 CLI 会话目录、首轮历史和 PWA 续写。Fusion 闭环仍有延期项。见 [目录与续写复验](backend-unification-probe.md#antigravity-cli-的-ra-目录与续写复验)。 |
| Antigravity Desktop | 2.38.0 / CDP 1.3 | NUC 受保护候选驱动验证新建、续写、文本历史、权限档、单次审批、前台工具停止及归档。见 [候选驱动复验](backend-unification-probe.md#antigravity-桌面候选驱动复验)。 |

实机任务 ID、回执与限制见 [native-driver-progress.md](native-driver-progress.md) 和 [v566-review.md](../repair/v566-review.md)。

## 运行时探测和回执

在 `ra_read` 调用 `list_app_capabilities` 时指定 `{app, view: "detail"}`，查看 `apps.<app>.compatibility`。其中 `actions` 汇总动作状态，`transports` 保留各个 CDP 窗口、App Server、SDK 或 HTTP API 的观察。每项包含版本及版本证据、观察时间和动作原因。有多个传输或窗口且结论不一致时，汇总报告 `degraded/native_transport_capabilities_differ`，以需要使用的传输明细为准。

- `supported` 表示已看见关键方法或符合预期的现有原生回执。
- `degraded` 表示还未观察到足够证据、响应形状变化或存在能力有限的兼容路径。关闭的侧栏、未挂载的 composer、还未发生的审批回调或还未执行的写动作都可能处于此状态。
- `unsupported` 表示已有明确证据表明接口缺失，或该驱动没有声明这个动作。

桌面驱动在 CDP 窗口首次连接和 renderer 重建时进行只读检查。Codex App Server 从现有握手、RPC 回执和服务端请求读取事实。OpenCode 复用健康检查、HTTP 读取和 SSE 响应。Claude 检查已加载的 SDK 导出，通过已选定的 CLI 执行一次 `--version`，并从已有 Query 和初始化帧补齐动态接口。探测不会创建原生会话、填写草稿或发送试探消息。

`version_status` 分为 `verified`、`unverified`、`unavailable`。只有表中有明确版本与实机证据的动作会出现在 `verified_actions`。未验证版本继续使用原有操作路径。确认接口缺失或变形、读到未验证版本时，在中继日志寻找 `[native-compatibility:` 前缀。日志包含版本、动作和接口名，不包含原生响应正文、提示词或认证内容。派发仍以同次回执中的 `actions`、原生归属和原生审批为准。

## 公共交互与文件契约

- PWA 的 WebSocket 命令、MCP 会话与任务、Fusion 和支持相应动作的 peer 执行入口都经 Agent 驱动访问原生接口。能力声明来自 `server/agents/definitions.mjs`，绑定与回执使用 `server/agent/task-adapter.mjs` 的公共契约。MCP 保留 scope、参数校验、任务账本和结果投影，Fusion 另有工作项和尝试记录，peer 按目标 Relay 的授权和动作范围执行。Devin、Grok、Antigravity 后台共用 ACP stdio、消息与设置归并及持久队列，由驱动维护原生 ID 与确认语义。

- PWA 从 WebSocket 鉴权回包协商 `settingsContract: 1`。设置命令携带 `requestId` 和 `sel`。调度器核对会话绑定，将 Adapter 发出的菜单、设置和参数归入同一个 `settingsResult`。界面按电脑、会话、连接代次、导航和 Sheet 身份验收。Fusion 写入回执与后续模型菜单读取分别结算。旧客户端继续接收原类型，旧中继的无 ID 设置和参数按连接串行处理。缺少归属的旧 Fusion 子菜单需要更新中继。
- 原生表单以会话或 Fusion 绑定、原生轮次和请求 ID 保存草稿。镜像各有独立 DOM 单选组，逻辑字段按序号同步。共享转换器声明并验证支持的 elicitation schema 子集，涵盖数值范围、Unicode 字符长度、pattern、必填字段、选项类型与数组数量。其他校验关键字走原生界面，保留拒绝和取消。ACP 发出响应后等待原生活动确认，期间禁用重复提交。
- 文件快照以同一文件描述符的实际大小与字节内容为准。PWA 文本预览最多 512 KiB，完整 UTF-8 编辑快照带 SHA-256。边界截断会舍弃半个 UTF-8 字符且不带编辑版本。Peer 保留 32 KiB 独立预算以及原有签名和路径范围。MCP 校验授权路径和链接，行切片仍提供全文件 `sha256`，只有实际返回完整且可写的文本才标记 `editable: true`。PWA 与 MCP 复用原子条件写入，MCP 用 `expected_sha256` 提交预期版本。发生冲突时 PWA 保留草稿。
