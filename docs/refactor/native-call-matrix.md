# 原生调用清单

源码坐标基于 v566 `8885b4e` 与 v538 `a488b50`，路径相对各自工作树。下表使用文件别名缩短调用链，冒号后的数字为源码行号。箭头最后一段标明软件 I/O、RA 状态或当前能力边界。所有行均为静态追踪。

## 共同入口

| 入口 | 调用链及读写边界 |
| --- | --- |
| PWA | `server/routes.mjs:46` 先用 `server/apps/index.mjs` 解析 app 的 native route，再走默认路由。发现 `server/routes.mjs:222/230 → server/windows.mjs:20 → server/agents/registry.mjs:28`，会话列表 `routes.mjs:298`、菜单 :313、审批 :411、取消 :428、发送 :488、引用 :495、提问 :496/:500、会话管理 :202。 |
| MCP | `server/integrations/ra-mcp/tools.mjs:444–510 → native-apps.mjs:137` 解析注册表的 task adapter。创建与派发再经 `tasks.mjs`，历史投影经 `session-history.mjs`。task adapter 的信号用于账本；外部事件由 `events.mjs:605` 暴露，事件源包括任务与会话投影。MCP 没有原生文件引用搜索动作。`schemas.mjs:75` 的直接发送附件和 :76 的绑定项目文件引用只针对 Claude。 |
| Fusion | `server/routes.mjs:78 → server/apps/fusion.mjs:41 → server/fusion/agent.mjs:59 → server/fusion/providers.mjs:10` 按 app、角色与传输调用 provider。读写对象是本工作台绑定与 attempt。设置来自路由/任务分配，支持绑定位读回；没有独立的会话设置工具或任意会话目录接口。下面的「列表」写明实际候选来源。 |
| peer | `server/peer/workspace.mjs:309 → :285 → server/peer/native-agent.mjs:167`。签名工作区 `agent-*` 的生产落点只有 OpenCode。Fusion 远程 Worker 从 `server/fusion/remote-peer.mjs:25/42/55/63/91/108` 走此链。工作区文件动作 :204 可独立使用。 |

别名对应完整路径如下。

| 别名 | 文件（`{app}` 替换为本节软件） |
| --- | --- |
| UI · TA · Page | `server/apps/{app}.mjs` · `server/integrations/ra-mcp/task-adapters/{app}.mjs` · `server/page/session-actions.js` |
| Old · Dispatch · Chat | `server/integrations/ra-mcp/legacy-native-apps.mjs` · `server/integrations/ra-mcp/native-task-adapter.mjs` · `server/agent/chat.mjs` |
| Windows · Watch · Menu | `server/native-windows.mjs` · `server/agent/updates.mjs` · `server/agent/menus.mjs` |
| FA · FW · FC · FL · FO | `server/fusion/agent.mjs` · `server/fusion/providers/window.mjs` · `server/fusion/providers/codex-backend.mjs` · `server/fusion/providers/claude.mjs` · `server/fusion/opencode.mjs` |
| CS · CT · CN | `server/codex/state.mjs` · `server/codex/task-transport.mjs` · `server/codex/task-native.mjs` |
| LS · OS · PN | `server/claude/state.mjs` · `server/opencode/state.mjs` · `server/peer/native-agent.mjs` |

## Codex

后台 App Server 和桌面/VS Code WebView 各有原生连接。Codex 本地持久目录与历史共享，窗口有已确认的 writer 时由窗口持有实时状态和写入。目录中的 `transport` 和 `route_reason` 记录归属，回执可明确返回 `codex_backend_native_owner` 或 `native_approval_writer_unavailable`。见 [后台统一实机探查](backend-unification-probe.md#codex)。

| 动作 | PWA | MCP | Fusion | peer |
| --- | --- | --- | --- | --- |
| 发现 | `server/agents/registry.mjs:32` → `server/windows.mjs:259` 的 Codex CDP 窗口探测，后台经 UI:975/979 与 CS 目录 | TA:71–84 → Old:525/535 与 CS 的后台/窗口可用性 | FA:74/83 → FC:44 App Server 连接探测，或 FW:8 → carriers/CDP | 无原生端点（PN:58/168） |
| 列会话 | `server/overview.mjs:37` → `server/drivers/codex/overview.mjs:72` → `app-server/directory.mjs:35` 的 `thread/list` 记录。已验证窗口只补实时状态，远端编辑器保留自己的目录 | `server/integrations/ra-mcp/tools.mjs:195` → TA 的快照 → 同一目录，已确认的持有窗口作为控制地址 | FA:296/353/466 → 候选目录与已有绑定，FC:48 或 FW 绑定 | 同上 |
| 读会话/历史 | `server/drivers/codex/overview.mjs:114` 本地预览取 App Server；活窗口聊天从已绑定原生窗口读实时视图 | TA:98 → `session-history.mjs:52` → `server/drivers/codex/overview.mjs:197` → `app-server/directory.mjs:50` 的 `thread/read`、`thread/turns/list`；前后核对现有窗口与项目绑定 | FA:1000 → FC:135 读后台，或 FW:45 → `extract` | 同上 |
| 新建 | UI:317 → UI:221 → CS:514 `thread/start`；窗口 UI:962/1436 → CDP `codexNewPoint` 并点击 | TA:100/103 → CT:84/104 → CS:514 `thread/start`；任务创建使用后台传输 | FA:353 → FC:57 → CS:514，或 FW:15 → Page:1450/1470/1035 的窗口创建 | 同上 |
| start / steer / queue | UI:326/904 → CS:1209/1222 `thread/queue/add`、`turn/start`、`turn/steer`；窗口 UI:1124/1183 → `server/page/chat-codex-dispatch.js:38/108` 的原生 composer callback | TA:23/117/118 → CT:122/179 → UI:904 → CS:1209/1222；窗口 CT:170/179 → UI:1124/1183 的 composer callback | FC:119 → CS:1222；窗口 FW:23 → Page:1609–1617。attempt 主动发送，无公开 steer/queue | 同上 |
| 取消 | UI:350 → CS:1053 `turn/interrupt`；窗口 `server/apps/capabilities/window-actions.mjs:21` → Page:1649/1674/1677 → 两种窗口 interrupt RPC | TA:129 → CN:257 → CS:1053，或 Page:1674/1677 精确 turn stop | FA:927 → FC:130 → CS:1053 或 FW:27 → Page:1674/1677 | 同上 |
| 审批 / 提问 | UI:277/449 → CS:1016；窗口 UI:1944 → WebView RPC | TA:139/140 → CT → CS:1016 或 Page:1212–1283 的精确请求 RPC | FA:948 → FC:201 → CS:1016，或 FW:33 → `codexRequestAction` | 同上 |
| 读写设置 | UI:391/397/733/742 → App Server 设置或 WebView 模型/权限菜单；Page:1285/1293 有窗口写入 RPC | TA:142/143 → CT:465 → 原生会话读写；后台 CS:681/717 `thread/settings/update`、窗口 Page:1285/1293 | FA:611 → FC:63/87/106 或 FW:41/14 → 原生模型目录、读回与绑定设置 | 同上 |
| 改名 / 归档 | UI:653/660/809 → CS:1407/1420 或原生 manager/本地会话目录操作 | TA:146 → CT:465 → 相同后台或窗口操作 | FA:1046/1087 绑定标题/清理 → provider → CS:1407/1420 或窗口动作；无通用归档接口 | 同上 |
| 文件引用 | 路由 :495 → UI:607/1106，技能/工作区文件；发送附 native 输入块 UI:904/1124 | 无引用搜索 | 项目/任务上下文由 FA:32/623 生成，无原生引用搜索 | 同上 |
| 事件 | CS:816 起处理 App Server frame，UI 发布；窗口 Watch:48 → CDP 绑定 | TA:141 → `server/codex/task-signals.mjs` → CS/桌面信号 | FC:175 → CS 线程订阅；FW:32 → Windows:414 | 同上 |

## Claude

| 动作 | PWA | MCP | Fusion | peer |
| --- | --- | --- | --- | --- |
| 发现 | UI:548 → `server/claude/sdk.mjs` 探测 SDK/CLI | TA:190–210 → 同一 SDK 能力与 LS 目录 | FA:83 → FL:51 → LS 探测 SDK/CLI | 无原生端点（PN:58/168） |
| 列会话 | UI:187 → LS:357 `sdk.listSessions` | TA:211 → LS:357 | FA:296/353 → 绑定候选，FL:68 校验选择后的会话 | 同上 |
| 读会话/历史 | UI:102/160/417 → LS:381/596 `getSessionInfo/getSessionMessages` | TA:233 → LS:381/596 | FA:1000 → FL:107 读 run，绑定内容读 LS:596 | 同上 |
| 新建 | UI:261/283 建草稿，首发 LS:652 `sdk.query` 建原生会话 | TA:250–286 → 先留草稿 binding，首发 LS:652 | FA:353 → FL:59 草稿 binding，FL:95 → LS:652 | 同上 |
| start / steer / queue | UI:283 → LS:652。queue 经 UI:296 → `server/claude/queue.mjs`；now 经 UI:309/323 → LS:709，原生结果确认追加发生在同轮或下一轮 | TA:287 → LS:652。直接发送的 queue 走 TA:396；now 走 TA:322/331 → LS:709，要求精确 UUID 与原生证据。任务提交仅支持 idle | FL:95 → LS:652。attempt 送首发，活跃 writer 守卫；无独立 steer/queue | 同上 |
| 取消 | UI:404 → LS:878 `query.interrupt` | TA:373 → LS:878，绑定到活动 turn | FA:927 → FL:221 → LS:878 | 同上 |
| 审批 / 提问 | UI:438/453 → LS:837，解决 SDK `canUseTool` | TA:389/390 → LS:837，精确请求/turn | FA:948 → FL:226 → LS:837 | 同上 |
| 读写设置 | UI:492/502 → `server/claude/session-settings.mjs` → LS:860/862 活动 SDK `setModel/setPermissionMode` 或下次 query 选项 | TA:413/418 → 同一设置模块，选择写入下次提交（`applyLive:false`） | FA:611 → FL:55/89/169 模型候选与绑定设置 → LS:652 的 SDK query 选项 | 同上 |
| 改名 / 归档 | UI:516 → UI:213 → SDK `renameSession/archiveSession` 并读回 | TA:427 → UI:213 同一实现 | FA:1046/1087 → FL:182/243 → SDK `renameSession/archiveSession`，用于绑定标题与清理 | 同上 |
| 文件引用 | UI:562 → `server/claude/file-mentions.mjs` 搜索项目文件；UI:283 编码 SDK 输入与附件 | 直接 `send_message` 支持附件和绑定项目相对路径（`schemas.mjs:75/76`、TA:291），编码入 LS:652 的 SDK 输入；无引用搜索 | FA:32/623 上下文，无原生引用搜索 | 同上 |
| 事件 | UI:139 → LS:298，SDK 流在 LS 的 turn 数据处理 | TA:391 → LS:298 | FL:193 → LS:298 按 binding 过滤 | 同上 |

## OpenCode

| 动作 | PWA | MCP | Fusion | peer |
| --- | --- | --- | --- | --- |
| 发现 | `server/agents/registry.mjs:34` → OS:183/40 → HTTP 服务探测/连接 | TA:312–354 → OS:40 → providers/config/会话目录 | FA:83 → FO:14 → `GET /global/health` | PN:168 → `GET /config` |
| 列会话 | UI:157 → OS 初始化目录 | TA:355 → OS 同一目录 | FA:296/353 → 候选，FO:26 取绑定会话 | 无全量列表，PN:190/352 仅按已授权 job 对账 |
| 读会话/历史 | UI:131/317 → OS:332 `GET /session/:id/message` | TA:377 → OS:332 并投影历史 | FA:1000 → FO:40/77/115 → OS:332 | PN:119/339 → 同原生历史、status、permission、question；返回 job 投影 |
| 新建 | UI:131/168/172 → OS:123 `POST /session`，草稿首发才建 | TA:397–420 → OS:123 | FA:353 → FO:44 → OS:123 | PN:178/215 → 独立 `POST /session`，或核对前序 job 后复用 |
| start / steer / queue | UI:210/263 → HTTP `prompt_async`（命令/压缩有各自端点）；无独立 steer/queue 分支 | TA:162/171/421 → 同一类请求；公开发送和任务提交均只支持 idle（`server/agents/definitions.mjs:95/165`） | FO:94/104 → HTTP `prompt_async`，attempt 控制，无独立 steer/queue | PN:223/255/267 → `PATCH /session/:id` 限定权限，`POST /prompt_async`；提交只接受 job ID，没 steer/queue |
| 取消 | UI:300/305 → `POST /abort`，读取 HTTP 响应 | TA:425/433 → `POST /abort` 与精确 task/turn 守卫、取消证明 | FO:95/108 → `POST /abort` | PN:357/361 → `POST /abort` 后记 stopped |
| 审批 / 提问 | UI:419/428/443 → `/permission/:id/reply`、`/question/:id/reply` 或 `/question/:id/reject` | TA:442/443 → `server/opencode/task-requests.mjs:29` 核对原生请求 → TA:305/307 写 reply/reject | FA:948 → FO:138/145/149，同原生端点 | PN:271/289/331 → 权限/问题列表+同会话核对 → reply；许可限 once/reject，外加授权路径核对 |
| 读写设置 | UI:392/400 → OS:77 provider 列表与 selection，写 RA selection 到下一条 HTTP | TA:445/449 → `server/opencode/task-settings.mjs:32/45` → 同一 OS selection，返回 CONFIRMED/next_submission | FA:623 → FO:17/55/66 → provider catalog + attempt settings，FO:99 写入 prompt payload | PN:168/238 读 `GET /config`，显式模型与原生默认比对；无模型/effort 设置写接口（:255 是任务授权初始化） |
| 改名 / 归档 | UI:193/462 → `server/opencode/session-management.mjs:11/16` → `PATCH /session/:id` | TA:454 → 相同共享模块 | FA:1087 → FO:155 → 共享 `PATCH /session/:id` 归档；FO:94 拒绝独立 rename | PN:365 → 已授权 job 的 `DELETE /session/:id`，无改名/归档 |
| 文件引用 | UI:493 搜项目本地文件；UI:263 从提示构造原生 parts | 无引用搜索 | FA:32/623 使用项目上下文，无原生引用搜索 | PN:259 只发 text part；workspace 文件动作独立 |
| 事件 | UI:110 → OS:38/58 `GET /global/event` SSE → WS 投影 | TA:444 → OS:38/58 → scoped task signal | FO:109 → OS:38/58 | `remote-peer.mjs:63` 轮询 PN:339（接收侧 :146 复核 job）；签名 peer 接口无订阅 |

## Cursor

### Grok ACP 后台

后台绑定为 `cursor:acp`，统一目录按原生 UUID 和项目保留独立归属。PWA 走 `server/drivers/cursor/acp/ui.mjs` 和 `server/drivers/shared/acp-window-ui.mjs`，MCP 走 `server/drivers/cursor/acp/task.mjs`，两者共用 `acp/driver.mjs` 和 `acp/state.mjs`。

| 动作 | 后台最终原生调用 |
| --- | --- |
| 发现与目录 | `initialize` 和带项目范围的 `session/list`，MCP 与 PWA 结果标记传输归属。兼容旧版的 CDP 窗口关闭时报告 `native_window_not_ready`，可用的后台传输仍独立报告能力。 |
| 新建、打开、历史 | `session/new`、`session/load`、`session/update` 回放。后台会话使用 `window_id=backend`。 |
| 发送和排队 | `session/prompt`。PWA 与直接 MCP 发送共用持久空闲队列。跟踪任务走共享任务调度。后台不支持同轮插话。 |
| 取消和审批 | `session/cancel`；回复原生 `session/request_permission` 和一次性 `optionId`。 |
| 设置和关闭 | `session/set_config_option`、`session/set_mode` 与原生更新确认；`session/close` 释放连接。 |
| 其他边界 | 后台不支持提问作答、归档、附件发送及 Fusion 或 peer 执行。本表之后的旧路径继续用于支持 CDP 的 Cursor。 |

| 动作 | PWA | MCP | Fusion | peer |
| --- | --- | --- | --- | --- |
| 发现 | `server/agents/registry.mjs:28` → `server/windows.mjs:20` Cursor CDP | TA:350–363 → Old:525/535 目录+窗口可用性 | FA:74/83 → FW:8 → carriers/CDP | 无原生端点（PN:58/168） |
| 列会话 | `server/agent/projects.mjs:569` → UI:218 → CDP agents/原生 composer headers | TA:364 → Old:525 → 同类原生目录 | FA:296/353 → carriers、绑定候选，无独立全量目录 | 同上 |
| 读会话/历史 | UI:157/218 → CDP `server/page/chat-extract.js`，按 thread 投影 | TA:374 → `session-history.mjs:39/50` → CDP 上下文与 `nativeSessionInfo(..., 'history')`；`server/cursor/task-native.mjs:190` 任务进度 | FA:1000 → FW:42/45 → CDP turn/read、`extract` | 同上 |
| 新建 | UI:101 → Page:1500 `createProjectChat` → `createComposer/openComposer`（项目） | TA:385–403 → Old:473 → Dispatch:153 → Page:1471 → :1527 `createComposer` | FA:353 → FW:15 → Page:1448–1469/:1519，`createComposer` | 同上 |
| start / steer / queue | Chat:697 → UI:279/283 → Page:1575/1620 `submitChatMaybeAbortCurrent`；队列动作 UI:34/238 → Page:1110/1129/1169 | TA:138/404/450 → `server/agent/control.mjs:46` → UI:283 → Page:1575/1620；精确 steer 从 queue item 经 `server/cursor/task-native.mjs:274` → Page:1110/1167 点击 Steer | FW:23 → Page:1575/1620，同 composer service，后台保留草稿；无独立任务 steer/queue | 同上 |
| 取消 | UI:436 → `server/apps/capabilities/window-actions.mjs:21` → Page:1649/1721 `cancelChat` | TA:415 → `server/cursor/task-native.mjs:312` → Page:1708/1721 带 generation/用户消息证据 | FA:927 → FW:27 → Page:1708/1721 | 同上 |
| 审批 / 提问 | 路由 :411 → 当前窗口点击；Chat:778 → UI:19 绑定当前 question | TA:433/434 → `server/cursor/task-native.mjs:160/176` → Page:1944/1984 的精确上下文动作、本地控件 | FA:948 → FW:33 → Page 的 permission/question 分支 | 同上 |
| 读写设置 | Menu:139/280、UI:301 → 原生模型/effort 菜单和 composer configuration | TA:436/438 → Old:875 或 `server/cursor/task-native.mjs:20` → Page:1750 `taskSetting`、`setModelConfigForComposer` | FA:611 → FW:41/14 → Page info/模型动作，写 composer 配置 | 同上 |
| 改名 / 归档 | `server/agent/session-actions.mjs:78` → Page:1996–2005，composer rename/delete | TA:468 → Old:859 → 同一管理调用 | FA:1046/1087 → FW 窗口绑定 rename/cleanup；无通用归档 | 同上 |
| 文件引用 | Chat:682 → UI:267 → 原生 picker/项目文件 | 无引用搜索 | FA:32/623 上下文，无原生引用搜索 | 同上 |
| 事件 | Watch:48 → CDP 页面更新钩子与 WS 投影 | TA:435 → `task-adapters/legacy-signals.mjs` → 窗口/目录信号 | FW:32 → Windows:414 同原生窗口通知 | 同上 |

## Devin

Devin 的本地会话目录由 `server/drivers/devin/overview.mjs` 合并。后台地址经 `server/drivers/devin/acp/task.mjs`（MCP）或 `acp/ui.mjs`（PWA）进入同一 `acp/driver.mjs` 和 `acp/state.mjs`。后台目录、读回、新建、发送、取消、审批和设置分别落到 `session/list`、`session/load`、`session/new`、`session/prompt`、`session/cancel`、`session/request_permission` 的原生应答和 `session/set_config_option`。PWA 与直接 MCP 队列复用持久空闲队列，跟踪任务的 `when=queue` 沿共享任务调度；CDP 的编辑器活回合路径继续使用下表。Fusion 的 Devin 路由仍为原窗口提供方。

| 动作 | PWA | MCP | Fusion | peer |
| --- | --- | --- | --- | --- |
| 发现 | `server/agents/registry.mjs:30` → `server/windows.mjs:20` Devin CDP | TA:75–109 → Old:525/535 → CDP 目录、ACP/legacy 能力 | FA:74/83 → FW:8 carriers/CDP | 无原生端点（PN:58/168） |
| 列会话 | `server/agent/projects.mjs:569` → UI:189 → CDP agents，ACP 可读 `session/list`（Page:235） | TA:349 → Old:525 → CDP/ACP 目录 | FA:296/353 → carriers、绑定候选，无独立全量目录 | 同上 |
| 读会话/历史 | UI:115 → CDP `server/page/chat-devin-transcript.js`/ `extract` | TA:359 → `session-history.mjs:39/50` → CDP 上下文与 `nativeSessionInfo(..., 'history')`，`server/devin/task-native.mjs:175` 任务归属 | FA:1000 → FW:42/45 → CDP turn/read、`extract` | 同上 |
| 新建 | UI:100 → 无项目时窗口新建控件；有项目时 UI:384/387 → Page:1450/1548 `session/new` | TA:370–387 → Old:473 → Dispatch:153 → Page:1471/1548 `session/new` | FA:353 → FW:15 → Page:1448–1469/:1548 `session/new` | 同上 |
| start / steer / queue | Chat:697 → UI:347/352 → Page:1572 `devinSubmitComposer`，无 id 时 Enter；原生队列 UI:203，支持时 now 经 `server/page/devin.js:1299/1328` 走原生追加 | TA:186/388/389/423 → composer control → UI:352 → Page:1572 → `server/page/devin.js:1299`。任务可排队等空闲；直接发 now 依赖 ACP 能力，legacy 队列立即交付与同轮追加不同 | FW:23 → Page:1575/1625 `session/prompt`，无独立 steer/queue | 同上 |
| 取消 | UI:1191 → `server/apps/capabilities/window-actions.mjs:21` → Page:1680–1700，legacy stop 或 ACP `session/cancel` | TA:399 → `server/devin/task-native.mjs:205/262` → Page:1680–1700，原生活动 turn 核对 | FA:927 → FW:27 → Page:1649/1680/1728，窗口 stop/ACP | 同上 |
| 审批 / 提问 | UI:90/1198 → Page:1351/1377；原生同会话请求经 :1401/:1404 回复。普通 composer 问题 UI:1192 → 控件/原生自由文字回答 | TA:415/416 → `server/devin/task-native.mjs:80/101` → Page:1351/1377，校验 session/provider/turn | FA:948 → FW:33 → Page:1351/1377 | 同上 |
| 读写设置 | Menu:139/280、UI:210/372 → legacy 菜单或 ACP 当前配置 | TA:418/421 → Old:875 / Page:1774，模型配置送 `session/set_config_option` (:117/1746) | FA:611 → FW:41/14 → 读候选/设置，Page:1794 与 ACP 配置选项 | 同上 |
| 改名 / 归档 | `server/agent/session-actions.mjs:78` → Page:1413/1426 legacy rename 或 `_cognition.ai/session/rename`；管理动作按能力 | TA:428 → Old:859 → 同一管理路径 | FA:1046/1087 → provider 绑定 rename/cleanup，无通用归档 | 同上 |
| 文件引用 | UI:264/318 → Devin 项目文件（包含受绑定约束的文本/路径） | 无引用搜索 | FA:32/623 上下文，无原生引用搜索 | 同上 |
| 事件 | Watch:48 → CDP 页面更新钩子，Devin provider/Redux 投影 | TA:417 → `task-adapters/legacy-signals.mjs` → 窗口/目录信号 | FW:32 → Windows:414 | 同上 |

## Antigravity CLI（agy:acp）

本节路径相对 `server/drivers/agy/`。v538 没有 agy 接入。

| 动作 | PWA | MCP | Fusion | peer |
| --- | --- | --- | --- | --- |
| 发现 | `driver.mjs:23` | `task.mjs` 的 `probeRuntime` | `fusion.mjs` 的 `connected` | 无 |
| 会话目录 | `overview.mjs` 与 `ui.mjs` 的 `agents` → `state.mjs:107` `session/list`，按 cwd 过滤 | `task.mjs` 的 `listSessions` → 同一方法，叠加工作区授权 | 只用工作台绑定，按 ID 和 cwd 校验 | 无 |
| 新建、历史 | `ui.mjs` 的 `bind/send` → `state.mjs:156/168` `session/new/load` | `task.mjs` 的 `createSession/readSession` → 同一方法 | `fusion.mjs` 的 `create/open/content` → 同一方法 | 无 |
| start / steer / queue | `ui.mjs` 的 `send` → `state.mjs:261` `session/prompt`，queue 走 `queue.mjs` | `task.mjs` 的 `send/enqueue` → 同一发送。任务级 queue 复用 RA 账本，直接 queue 复用 `queue.mjs` | `fusion.mjs` 的 `submit` → 同一发送，无额外队列 | 无 |
| 停止、权限 | `ui.mjs` 的 `stop/click` → `state.mjs:360/373` 回送精确 optionId、发 `session/cancel` | `task.mjs` 的 `cancel/approve` → 同一调用 | `fusion.mjs` 的 `stop/interaction` → 同一调用 | 无 |
| 设置与附件 | `ui.mjs` 设置菜单 → `session/set_config_option`。图片上传和项目内 @ 引用 → `content.mjs` | `task.mjs` 设置及直接发送 → 同一调用、内容编码 | 创建时设置，提示词由 attempt 提供 | 无 |
| 管理与事件 | ACP 的关闭保留历史。PWA 没有原生改名或归档动作。聊天更新由 `state.mjs` 发布 | `manage_session close` → `session/close`；账本通过 `subscribeSignals` 观察 | 按 attempt 订阅同一事件；不提供归档/删除 | 无 |

ACP 无同轮插话和独立提问。主控借由 `fusion.mjs` → `fusion-mcp.mjs` → `mcp-stdio.mjs` 注入每会话的 MCP 工具，并从原生 ACP `tool_call` 读回调用和结果。依据见 [接入调研](agy-integration.md)。

## Antigravity Desktop（agy:desktop）

| 动作 | PWA | MCP | 最终原生操作 |
| --- | --- | --- | --- |
| 启动与发现 | `ui.mjs` 的 `launch/attach` | `task.mjs` 的 `probeRuntime` | `desktop/launcher.mjs` → 私有 pipe owner → CDP `Browser.getVersion` 与 renderer 探测 |
| 目录、打开、历史 | `overview.mjs`、`ui.mjs` | `desktop/task.mjs` 的 `list/readSession` | `desktop/runtime.mjs` → `desktop/renderer.mjs` 的本地项目元数据、会话链接与文本 DOM |
| 新建、续写 | `ui.mjs` 的 `sendDesktop` | `desktop/task.mjs` 的 `send` | 同一 `runtime.submit`，准备草稿后调用一次 `send-button`，首次发送读回原生会话 ID |
| 停止与单次权限 | `ui.mjs` 的 `stop/click` | `desktop/task.mjs` 的 `cancel/approve` | 同一精确绑定检查 → `input-cancel-button` 或原生权限选项与提交按钮 |
| 设置与归档 | `ui.mjs` 设置菜单及 `overview.mjs` 的会话管理 | `desktop/task.mjs` 的设置和会话管理 | 权限档原生选择与读回、模型只读、`conversation-archive-button` |
| 状态通知 | 同一驱动事件让聊天重新读取绑定 | 同一驱动事件触发账本读取 | 对已绑定的原生会话读取用户消息、回复、待审批及停止控件 |

桌面传输当前无独立新建空会话、队列、插话、提问、附件或 Fusion/peer 入口。原生选目录保留在桌面应用。启动与两份原生存储的边界见 [Antigravity 桌面接入](agy-integration.md#桌面传输)。

## 重复实现与分路径差异

- OpenCode 的普通发送、取消和审批各有四处构造原生调用。同 URL 的共享 HTTP 客户端或 SSE 状态本身不构成第五个实现。PWA 与 MCP 还各自实现模型/effort 选择写入，Fusion 用 attempt settings，peer 仅核对原生默认。会话管理是 PWA/MCP 已经共享的例子。
- Cursor 的 PWA 与 MCP 使用同一个 UI:283 composer 提交实现，Fusion 直接调用注入方法，三者最终汇聚到 Page:1620。方案中写的两处 Cursor 发送原生 I/O 同当前代码不符。Devin 的 PWA 与 MCP 共用 UI:352 → Page:1572 的 composer 路径；Fusion 独立走 Page:1625 ACP 发送。取消、审批中的 PWA 当前视图与 task 精确 ID 检查不同，下游可能共用相同原生方法。Codex 后台与窗口是两种真实传输，后台 PWA/MCP/Fusion 共用 CS:1222，窗口 composer 与任务 RPC 的上游仍分开。Claude 的三条可用入口共用 LS:652。
- MCP 与 Fusion 都采用 `server/agent/new-task-approval.mjs` 的默认值/回退。MCP 新建 Codex 后台经 CT:157/164 原生确认，其余所列无确认传输回 `native_default`。Fusion 新建 Worker 在 FA:705–718 也确认 Codex 后台或记录默认值。PWA 权限由其用户菜单控制。
- `67c1792` 的无显式模型/effort 继续创建并记录 `model_unconfirmed` 只命中 Old:473 和 Page:1471 的 MCP `createDispatch`；Fusion 调 `create`，PWA 有自己的新建入口。项目、忙碌、草稿守卫还在。
- `60f1576` 的 OpenCode 精确失败关联只由 MCP 发送注册与消费。OS 共同接收 SSE，但 PWA 有自己的 pending-send/错误处理，Fusion/peer 有独立提交回执。符合同会话、无用户消息及原 task 证据时，MCP 才落 FAILED。不能因同用 SSE 推定其他入口也有这项判定。
- Cursor 精确 steer 的 queue item/generation 与原生 bubble 证明在 MCP task 适配器和 Page:1136–1204；PWA 主动排队后点击的普通交付另有路径和保护。Fusion 没有这个入口。v566 相关实机证据与离线覆盖见 `docs/repair/v566-review.md`。

## 与 v538 的已核实差异

| 范围 | v538 源码证据及 v566 行为 |
| --- | --- |
| 注册与 Claude | v538 在 `server/apps/index.mjs` 和 `server/integrations/ra-mcp/native-apps.mjs` 路由，未含 `server/claude/` 或 Claude UI/provider。v566 的 Claude SDK、任务适配器和 PWA/Fusion 能力都是新增。peer 仍只有 OpenCode。 |
| Codex | v538 `server/codex/state.mjs:909/915` 已有 queue/add、steer/start，取消仍是 App Server 中断。v566 保留这些原生操作，MCP 加入精确绑定、任务/回执校验与后台新建审批确认（CS:681）。v566 的 VS Code/桌面候选与直接绑定恢复见 TA:85/95、CT，不应凭此推定所有窗口写操作已经实机通过。 |
| OpenCode | v538 `server/apps/opencode.mjs:286`、`server/fusion/opencode.mjs:81`、`server/peer/native-agent.mjs:215` 已分别发 `prompt_async`。显式模型请求体仍为 `{model:{providerID,modelID}}`。v538 `server/opencode/state.mjs:223` 已读 `session.error`，v566 新增 MCP 对原始提交的失败关联与 UNKNOWN 查账，而非引入 SSE 事件。 |
| Cursor / Devin | v538 `server/page/session-actions.js:1001` 直接进入 create，无 v566 的 `createDispatch` 模型预检。v566 只在显式设置无法核验时拒绝，隐式沿原生默认并记录；v538 UI:287（Cursor）和 :267（Devin）已走各自的 composer 与注入提交，MCP `native-apps.mjs:841` 已复用 UI 控制。v538 Page:1100 附近另有后台 native send；v566 在这条链加入目标守卫与请求证据，Cursor 再加精确队列插话。 |
| peer | v538 `server/peer/native-agent.mjs:171/215` 有独立 job 发送与原生 HTTP。v566 保留此 API，新增与本机 MCP/Fusion 共享的可用容量检查和终态复核（PN:59/146/175）。peer 文件接口与原生会话引用仍是不同入口。 |
