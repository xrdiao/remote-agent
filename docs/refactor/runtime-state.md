# 运行时状态与重启恢复审计

审计起点为 `d120545`。范围包括 `server/` 的磁盘记录、跨请求或跨回合的可变状态、进程与连接、浏览器注入状态和后台定时器。函数调用中的临时集合和只读枚举不属于运行时存储。表中同一行内的状态采用相同恢复策略。此前各派发来源的进入、释放和证据见 [派发占用审计](dispatch-occupancy-audit.md)。

## 任务、派发与原生状态

| 模块及状态 | 存储和写入时机 | 正常重启 | SIGKILL | 容量、终态和处置 |
| --- | --- | --- | --- | --- |
| `integrations/ra-mcp/task-store.mjs` 任务行、派发边界、原 ID、归属和原生绑定 | `ra-mcp-tasks-v1/*.json`，在创建和每次状态转换时写，原生提交前先写 fence | 首次加载重建 | 保留最后一次成功替换的文件，忽略残留临时文件。主机掉电不在此保证内 | 是。先凭原 ID 读原生证据。无法确认的已尝试提交降为 UNKNOWN |
| 同上 `active`、`byDevice`、`attention`、`invalid`、`loadedAt` | 内存，扫描磁盘或写入后更新 | 重建 | 重建 | 间接影响占用、审批待办和跨任务消息去重。坏记录可诊断 |
| `integrations/ra-mcp/tasks.mjs` `dispatch_intent`、顺序、调用者授权线索 | 与任务同一行，入队时写 | 保留原 ID 及顺序，派发前重新核查现有授权 | 同左 | 未触发的 RA 队列无占用。只有派发边界证明尚未触发时才可继续等待派发 |
| 同上 `pending`、审批/提问请求绑定、已尝试决策和回执 | 与任务同一行，观察到原生请求或发送应答之前/之后写 | 通过原生查询核对同一个请求及回合 | 同左 | 是。绑定仍有效就保留，原生已经应答就更新，丢失归属时降为 UNKNOWN。禁止恢复时重新答复 |
| 同上 `cancel_requested`、原取消操作 ID、回合/代际、取消期限、`cancelTimers` | 前几项与任务同一行，SDK 接受中断后写。定时器在内存 | 原生核对后按原期限重建定时器 | 同左，发送中断与写回执之间仍只能凭原生证据判定 | 是。过期也先读取一次，确认中断才写 CANCELLED，其余按原期限降为 UNKNOWN |
| 同上 `LOCKS`、CDP/操作上下文、短时晚回执跟踪 | 内存，操作进出及原生信号时更新 | 丢失，锁重新建立 | 同左 | 通过磁盘 fence 恢复，锁和未返回的 Promise 无法跨进程复用 |
| `integrations/ra-mcp/task-dispatch.mjs` `starting`、`pending`、idle 重试 | 内存，调度或收到容量信号时更新 | 按持久任务重建 | 同左 | 是。启动先核对原生，再给同软件的排队任务补位 |
| `agent/dispatch-capacity.mjs` `activity`、`waiters`、`reconciliations`、`listeners`、观察定时器 | 内存，注册来源、合并在途读取或订阅时写。原生时间由各来源提供 | 注册来源，刷新当前原生状态 | 同左 | 是。每个占用必须有期限或新证据，内存 holder 无需持久化 |
| `agent/task-events.mjs` 原生订阅和事件消费者、`agent/native-task-signals.mjs` 桥接 | 内存，驱动和观察者注册时写 | 重新订阅 | 同左，离线事件可能不可重放 | 间接。启动读原生快照补齐漏掉的可查事件 |
| `drivers/claude/queue.mjs` `entries`、append 回执、绑定、顺序及请求者 | `claude-next-turn.json`，入队、编辑、写入提交 fence、收据到达时整表原子替换 | 重新加载。已提交且失去所属 SDK 查询的短暂状态应落盘 UNKNOWN | 同左，临时文件可能残留 | 是。保留 QUEUED；提交过的条目保留原 ID、回执与不可重新确认原因。新 ACKNOWLEDGED 另记所属查询是否仍活跃，并区分终态回执。旧 ACKNOWLEDGED 表示历史接收，查不到活动查询就无 holder |
| 同上 `pending`、`deferred`、`listeners`、`authorizeMcp`、`wake` 和轮询 | 内存，升队、退避、授权初始化和订阅时写 | 重建，只有通过现有授权的排队意图可以调度 | 同左 | 是。租约只跟随活动升队或同 ID SDK 查询 |
| `drivers/claude/receipts.mjs` 精确 SDK 终态收据 | `claude-receipts/` 按绑定与任务 ID 写一次，包含结果 ID、终态和必要错误 | 原任务在启动占用读取中可取回精确收据 | 保留已落盘的证据。单有 transcript 用户消息时不能补造终态 | 是。仅有结果 ID 的旧收据可确认状态，可能没有输出正文 |
| `drivers/claude/state.mjs` `#active`、`#mutating`、`#finished`、`#lastMessage`、`#listeners`、`#viewers`、`#metadata`、`#settingsProbes`、`#contextLimits` | SDK 查询、流帧、设置探测及订阅在内存；Claude 另有自身磁盘 transcript，设置偏好由 `settings.mjs` 写 relay 状态 | 查询和工具/审批回调失去归属，重新读 native transcript 和设置偏好 | 同左，可能缺结束帧 | 查询影响占用和终态。只采用绑定匹配的历史结果，窗口或会话的 busy 不能代替旧 SDK 查询证据 |
| `drivers/codex/app-server/state.mjs` `metadata`、`statistics`、`records`、`archivedThreads`、`managedThreads`、`threads`、`childChats`、`childParents`、`observedTurns` | 原生历史与磁盘目录投影，加载、通知、历史读取时更新内存 | 目录缓存重读，其余从原生补齐 | 同左 | 回合绑定的原生终态可用于恢复。缓存缺失本身不能证明回合终态 |
| 同上 `requests`、`queues`、`submissions`、`queueReads`、`queueRevisions`、`queueContinuations`、`commands` | 内存，原生请求、队列、回合、RPC 通知和读取时写 | 重建可见原生队列与回合，旧连接所持 pending 可能已消失 | 同左 | 是。新的进程/连接不沿旧请求重发；无法确认读取结果时按占用存活规则释放 |
| 同上 `drafts`、`draftTimes`、`nativeDrafts`、`goals`、`manualCompactions`、`loading`、`writers`、`using`、`reading`、`releasing` | 内存，编辑、读取与原生操作时写；部分内容由 Codex 自己保存 | 重新读原生可见内容，临时任务消失 | 同左 | 临时写入和界面功能；不能据此完成 MCP 任务 |
| 同上 `fusionProfiles`、`phoneTools`、`phoneCalls`、`retrySettings`、`retryAttempts`、`retrying`、App Server 连接和传输 pending | 内存，连接、工具登记、自动重试和各次调用时写 | 旧回调和工具连接消失，Fusion 根据持久绑定重新连接，重试运行态清空 | 同左，旧进程可独立存活，必须再观察 | 后台 holder 必须有本代原生活动和回合绑定。未知提交交给任务账本核对 |
| `drivers/opencode/state.mjs` `sessions`、`childSessions`、`todos`、`messages`、`historyPages`、`statuses`、`permissions`、`questions`、`models`、`listeners`、流连接 | 内存的 HTTP/SSE 投影，原生数据库独立保留 | 重连并读取原生 session、消息、状态和交互 | 同左，断线期间一次性事件可能丢失 | 是。用原生历史和当前请求恢复，缺失终态留 UNKNOWN |
| 同上 `taskPromptSubmissions`、`autoReplies`、`approvalErrors`、`automaticSessions`、`selections` | 每次发起提交/决策及收到 SSE 更新内存；自动审批会话选择写入 relay 状态 | 短时 SSE 收据丢失，设置按现有存储读回 | 同左 | 是。已落盘的 fence 可从原生消息证明提交。只有旧内存收过的错误不能重建 |
| `native-windows.mjs` `windows`、`catalogListeners`、`catalogReads`、发现/连接定时器；`window-targets.mjs` `targetReads`；`window-use.mjs` `locks`、`exclusive`；`cdp.mjs` `helperInstalls` | 内存，连接、读窗口、锁定或注入时写 | 重新发现并注入 | 同左 | 间接。恢复仍核对窗口、项目、会话和代际，短暂不可读有有限观察期限 |
| `native-windows.mjs` 每窗口的 `clients/listeners/sends/retrySettings/retryAttempts/claimed/focus/itemCache/previews/runStates/conversations/codexOwners/contexts/foregroundLeases/backgroundReads` | 内存，原生连接、派发、设置、焦点、会话、读取或上下文租约变更时写 | 重新接入窗口与 renderer，送出等待状态按持久 fence 观察 | 同左 | 窗口锁和旧指令回执不持久化，原生会话、消息和代际共同决定在途证据 |
| `drivers/shared/desktop-task-runtime.mjs` `desktopWindowDispatches`；`drivers/cursor/ui.mjs` `cursorUiReads`；`drivers/devin/ui.mjs` `devinTurnEnds`；`drivers/codex/window/discovery.mjs` `codexContextFiles/Checks/Reads/Cache` | 内存，窗口提交、读取和 renderer 信号时写 | 重读原生窗口和有归属的历史 | 同左 | 是。短时 Promise、读缓存或前台输入框不能证明发送 |
| `drivers/*/page/` 中的 renderer 信号、提交回执、轮询/观察器和 Fusion bridge | 桌面 renderer 内存，注入、绑定、提交时写 | renderer 若仍存活，可能读到本轮原生状态；重新注入后按实际代际核对 | 同左，窗口进程也退出时消失 | 有匹配的原生消息、会话和代际才使用。旧 handler 未返回不可重发 |
| `drivers/claude/overview.mjs` `sessions`、`mutated`；`file-mentions.mjs` `cache`；Claude UI 轮询 | 内存，历史列举、原生写操作、文件索引、打开外部回话时写 | 重读 transcript、SDK 和本机文件 | 同左 | UI 缓存，不决定容量和终态 |
| `fusion/store.mjs`、`fusion/state.mjs` 的工作、任务、尝试、原生绑定、事件、效果、审批、停止意图 | Fusion 目录磁盘，状态提交时原子替换各记录 | 读取绑定、事件和效果，`runner.recover` 接回已归属原生状态 | 同左，跨记录部分提交按现有恢复逻辑判断 | 是。保留停止意图和已经发出的原生效果边界 |
| `fusion/state.mjs` `records`、`dispatchObservers`、`#listeners`、`failures`；`fusion/store.mjs` `unreadable`；`fusion/run-index.mjs` `indexes` | 内存，加载或提交时写 | 从磁盘重建索引与观察者 | 同左 | 占用投影由盘上尝试和新原生证据支撑 |
| `fusion/runner.mjs` `jobs`、`stops`、`waiters`、`runners`；`fusion/scheduler.mjs` `mainSlots`；`fusion/agent.mjs` `live`、`active`、`mainProjects` | 内存，恢复 runner、拉起和调度回合、停止或关闭绑定时写 | 由盘上尝试、绑定和原生观察重建 | 同左 | 是。无原生所有权的内存槽位不能作为持久 holder |
| `fusion/controller.mjs` `pending/waiting/delivering`；`fusion/mcp.mjs` `listeners/channels/pending/claimed`；`fusion/presenter.mjs` `fusionViewers`；`fusion/model-catalog.mjs` `observed` | 内存，连接、工具请求、应答和界面订阅时写 | 新连接重建，持久的事件和 effects 仍可核对 | 同左 | 工具回执可能无法再读，按原生绑定和效果判定，不能用连接成功代替任务完成 |
| `peer/native-agent.mjs` 请求行、原生绑定和 `locks` | 任务记录落盘，锁在内存，接单和原生回执时写 | 注册后读原绑定和原生状态 | 同左 | 是。`native-peer` 的活动由同 ID 证据支撑。普通 peer shell job 属于另一套状态 |
| `peer/jobs.mjs`、`peer/workspace.mjs` 任务/PID、输出、终端、`pendingTerminals`、`seen` | job 元数据和输出落盘，管道、终端、请求和去重在内存 | 现有 job 读取按子进程归属判定中断，终端需重连或新建 | 同左 | 影响该 job/终端；无 MCP Agent 容量 |

## 传输、授权与界面

| 模块及状态 | 存储和写入时机 | 正常重启 | SIGKILL | 容量、终态和处置 |
| --- | --- | --- | --- | --- |
| `integrations/ra-mcp/operation-archive.mjs` 与 `ledger-file.mjs` 操作记录、幂等键和归档 | 文件，操作进入/结束时写并原子替换 | 按原 ID 查询 | 最后一次成功写仍在 | 操作结果与任务状态独立。核对任务不会把旧请求重新执行 |
| `operations.mjs` `#entries`、`#events` | 内存，PWA 命令和回执时写 | 原 WebSocket 操作链丢失 | 同左 | 影响客户端回执；原生任务结果从原生和持久账本独立取证 |
| `integrations/ra-mcp/events.mjs` subscriptions、wakeups、事件/投递存档 | 持久数据按订阅、事件与投递进展写。内存 Map 为运行视图 | 重载记录，按原事件 ID 核对或处理既有记录 | 同左，外部收到 HTTP 与本地确认之间可能重复，按 ID 去重 | 影响结果通知，不改任务终态 |
| 同上 `verifications`、`verifyRates`、`requests`、`active`、`pendingOutbound`；`egress.mjs` `pending`；`proxy-dns.mjs` `cache` | 内存，挑战、请求跟踪、出站及 DNS 时写 | 调用/挑战重新建立，已确认订阅另有存储 | 同左 | 无任务占用 |
| `integrations/ra-mcp/server.mjs` trace、会话状态和 relay URL 观察；`compact.mjs` `readsInFlight`、`waitingByDevice`；`tools.mjs` `locks`、`terminalOwner`、`durableTaskDispatch` | 内存，会话/读操作/终端/授权初始化时写 | 重建 MCP 连接和授权读取，未完成读请求由调用方重查 | 同左 | 授权不缓存为永久凭证，终端/读操作不占 Agent 容量 |
| `integrations/ra-mcp/authorization.mjs`、`lib/auth.mjs`、Hub/peer 配置、工作区授权 | 配置、设备配对、OAuth 令牌与授权写本机数据目录；请求上下文内存 | 读回，按原授权判定 | 同左，短期在线握手丢失 | 授权只用于确认可见范围和继续派发，不改原生任务终态 |
| `ra-core/journal.mjs` SQLite 操作日志和 lease；`ra-core/service.mjs`、`origin.mjs`、`registry.mjs` 运行视图 | 操作事务落盘，连接与路由读模型内存 | 重新获取独占锁并读操作账本 | SQLite 恢复已提交事务 | RA Core 操作状态独立于派发名额 |
| `ws.mjs`、`ws/recovery.mjs` `#contexts`、`ws/scheduler.mjs` 消息、`#metadataRevisions`、`#pendingMetadata`、`#tasks`、`imageTransfers`；`ws/send-lifecycle.mjs` `requestsBySignal`、`#requests` | 内存，WS 连接、UI 元数据/图片和派发请求时写 | 旧上下文无法续接，客户端可重新打开原会话 | 同左 | 客户端回执可能丢失，MCP 终态仍从有证据的账本读取 |
| `session/*` 及 `agent/context.mjs` UI 活动会话、草稿投影、itemCache、订阅、聊天轮询；`visual/capture.mjs` `viewers` | 内存，打开、切换、编辑和连接时更新；收藏和原生历史等各自另存 | 浏览器/UI 重连再读取 | 同左 | 无独立容量，丢失 UI 草稿或操作回执不能证明原生提交 |
| `http/transfer.mjs` `downloads`、`http/transfer/resumable.mjs` `uploads`、`http/transfer/peer.mjs` `active/paused`；`chat-images.mjs` `reading` | 续传检查点在磁盘，当前传输和图片读取在内存 | 已检查点可读，连接和 in-flight I/O 需重新打开 | 同左，最后一段临时传输可能不完整 | 无 Agent 容量 |
| `http/entries.mjs` `requests`；`http/ratelimit.mjs` `failures`；`http/static.mjs` `verifiedBodies`；`integrations/ra-mcp/platform/windows-secure-files.mjs` `requests` | 内存，配对请求、失败计数、静态校验和文件 helper 调用时写 | 短期计数与等待的连接清空 | 同左 | 无 Agent 容量 |
| `launch.mjs` `inFlight/launched`；`project-windows.mjs` 扫描/关闭 Maps 和清理定时器；`index.mjs` 启动/预热状态 | 内存，发现、启动、关闭窗口或预热时写 | 重扫宿主状态，重新注册定时器 | 同左 | 可影响原生窗口的可见性，无独立任务终态 |
| `hub/adapter.mjs` `seen`、`transferPending`；`hub/hub-server.mjs` `open`、`pending`；`publish/tunnel.mjs` 子进程/心跳/轮询 | 内存，连接、RPC、文件传输、隧道健康变化时写；绑定和隧道地址另存 | 重新拨号，重新建立请求响应通道 | 同左，旧请求仍可按原操作 ID 查账 | 传输断开不代表原生任务停了 |
| `phone/session-registry.mjs` `#hosts`、`#tickets`、`#sessions`；`phone/control.mjs` 心跳；`terminal-service.mjs` 进程/终端状态 | 内存，登记、授权窗口、打开/关闭会话和启动进程时写 | 短期控制凭据和进程控制句柄失效 | 同左，外部进程存活需重新探测 | 无 Agent 容量 |

定期触发器分别负责容量、队列、Claude 外部会话、Cursor renderer、桌面信号、Hub、MCP relay URL、原生窗口、手机、窗口清理、隧道、聊天和 WebSocket 心跳。Fusion 另为未核实提交启用单次回执截止定时器，恢复后对原尝试启用。它们由对应进程或连接重新创建。任务取消的截止时间需要跨进程保存，任务账本已有这个字段。短期去重、退避和缓存时钟丢失后可以重建。切勿以补写本机时钟代替原生观察。

| 其他模块及状态 | 存储和写入时机 | 正常重启 | SIGKILL | 容量、终态和处置 |
| --- | --- | --- | --- | --- |
| `project-windows.mjs` 项目窗口持久清单、`visual/capture.mjs` 配置、`agent/task-routing.mjs` `taskSessionSettings` | RA 数据目录，发现/管理窗口或用户改配置、任务核对设置时写 | 重载并查窗口实际状态 | 保留最后一次写入 | 影响可用窗口和路由偏好，设置记录不能证明回合活跃 |
| `hub/storage.mjs` hub SQLite、`control-log.mjs` 近期控制记录、`integrations/ra-mcp/egress.mjs` 已保存出站配置 | 持久注册、审计或设置更新时写 | 重开存储 | SQLite 保留已提交事务，配置按最后写入读取 | 影响路由、鉴权及追溯，无独立的 Agent 占用 |
| `voice/service.mjs` `runtimes`、最近引擎，`voice/config.mjs` 本地配置 | 引擎进程/句柄在内存，最近引擎和配置落盘 | 需要时重新初始化引擎 | 同左 | 无 Agent 占用 |
| `chat-images.mjs` 生成的缓存图片、`http/api.mjs` 与本地文件入口的上传 | 文件落盘，处理/验收请求时写；传输状态见上表 | 重用已落盘文件 | 可能有未完成文件或传输，原接口校验其完整性 | 无 Agent 占用 |
| `integrations/chatgpt/dispatch.mjs` 与 `local-files.mjs` 的桥接输入、工作区文件及本机套接字 | 文件按请求写入，桥接与会话连接在内存 | 按已有配置重建套接字，文件继续可读 | 同左，旧请求连接消失 | 桥接请求与 MCP 派发账本分别核对 |

## 实施决策

1. 启动时逐软件用现有占用读取核对 MCP 任务，由原来的账本 reducer 判定原生完成、失败、等待、在途和取消。现有 Fusion 与 peer 观察器一并启动读取。UNKNOWN 只供人工核对。没有原生派发的 QUEUED 意图按原授权与 ID，随后走正常调度。
2. 写入提交边界后若重启，保留边界，先读原生，证据仍无法绑定的旧提交写 UNKNOWN 并释放名额。项目归属变化、原生会话已不存在、空闲且缺终态也释放占用。短暂读取失败沿用原生存活的有限观察窗口。
3. 持久的取消期限先用原生状态核对，再决定重挂计时器或写 UNKNOWN。若原生已确认中断，立即落 CANCELLED。
4. Claude 队列中已越过提交边界且无法重新连接所属查询的条目，保留回执与原 ID，持久化 UNKNOWN 和原因。旧 ACKNOWLEDGED 的历史含义保留，SDK 查询已经脱离时不再占名额。新条目在确认接收时标记活动查询，查询结束后另记已验证的终态和结果 ID。
5. Fusion 后台连接、SDK 查询对象、WebSocket、内存租约和其他运输句柄按原生绑定重建，保留磁盘任务和事件证据。进程内对象和认证临时态继续存内存。
