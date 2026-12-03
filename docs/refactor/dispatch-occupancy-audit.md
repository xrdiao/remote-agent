# 调度占用审计

审计基于 `repair/v566` 的 `1cf7cf3`。实机证据来自交接记录，本轮未查询或操作 lihe 和 NUC 的正式中继。

## 登记与释放路径

| 来源 | 进入占用 | 当前释放 | 遗留路径 |
| --- | --- | --- | --- |
| MCP 任务账本 | `task-dispatch.mjs` 按账本状态预留名额。启动、建会话和提交期间保留名额，原生接受后由 `tasks.mjs` 投影 `ACKNOWLEDGED`、`RUNNING` 和 `WAITING`。绑定保留设备、项目、窗口、会话和原生消息或回合 ID。 | 精确终态、显式 `UNKNOWN`、取消确认超时、失败或撤销排队释放。原生事件、容量满时的派发重试、同会话核对走自动终态对账。后台队列定时器用于检查已排队意图。 | 自动终态读取会跳过无精确结果的空闲、读失败和已脱离的查询。缺少对全部占用任务的周期探测。窗口关闭、会话删除、进程退出和断连可以永远缺少终态事件。没有赶到原生提交的内部异常也可能留下旧的占用记录。 |
| Fusion | `fusion/state.mjs` 从持久化运行记录投影共享容量的主控回合、本机 worker 回合和正在创建的会话。来源也投影状态为小写 `unknown` 的 attempt 或 creation。 | `fusion/agent.mjs` 用绑定身份读取原生回合。终态写回、attempt 设置 `endedAt` 或 run 移除时，状态提交通知调度。 | 窗口或 provider 断连、读取失败和观察到原生离开该回合会结束监听。仍未核对的记录可保留小写 `unknown` 并继续计容量。Fusion 未注册容量层对账函数。 |
| Fusion 后台 | `drivers/codex/app-server/state.mjs` 从内存中的 `fusionProfiles` 投影正在启动的 profile，或绑定线程上仍为 busy 的回合。 | 启动结束时清除启动标志。回合结束后 busy 消失，App Server 断连后线程标记 disconnected，释放 profile 时删除映射。 | 启动标志能独立占位。连接未走完整清理、读取的 busy 来自旧缓存或启动操作卡住时，读容量无法识别。投影没有回合 ID 和原生观察时间。 |
| Native peer | `peer/native-agent.mjs` 从持久化 `peer-native-requests.json` 投影 `opening`、`open`、`stopped` 且无 `terminal` 的记录。绑定为 grant、项目、会话及发出的原生消息。 | 原生完成或失败且匹配原会话和消息时，写入 `terminal` 并通知调度。处理取消等请求时也会更新账本。 | 容量对账仅扫描 `open/submitted` 且有消息 ID 的记录。卡在 `opening` 或 `stopped`、grant 已撤销、会话丢失、连接失败、空闲却没有终态时，扫描跳过或在读取出错后退出。 |
| Claude next-turn | `drivers/claude/queue.mjs` 在内存 `pending` 集合预留提升名额。提升后，通过原任务 ID 与 SDK 活动查询匹配来投影占用。 | 提升流程的 `finally` 删除 `pending`。活动查询结束时精确匹配失效。队列停止时清除来源。 | SDK 启动中的异步工作挂起时，`finally` 不会立即执行。查询结束后来源投影可停止计数，但队列的原生通知主要用于唤醒本地 next-turn，没有独立的新鲜度和失联诊断。 |
| 容量层异常占位 | `agent/dispatch-capacity.mjs` 的来源读取抛错时构造 `source-read-failed` 并占一席。 | 来源恢复读取后，下次计算不再构造该占位。 | 持续异常会无限占一席，即使该来源没有任何已知活动任务。`otherDispatchHolder` 另外直接读来源，未过滤 `occupies=false` 或 `UNKNOWN`，因此名额已经释放的记录仍可能挡住同会话派发。 |

## 故障与证据

- **回合结束但没有结果。** MCP 与 peer 的释放主要取决于可配对的终态。原生已经空闲而消息或结果缺失时，旧回合没有统一的退场依据。Fusion 则可能已经写入未决状态，容量仍统计该记录。
- **进程退出或连接断开。** Claude 当前驱动可在精确 SDK 查询失去持有者时返回 detached。Codex App Server 连接异常会给线程标记 disconnected。MCP 账本可继续保留较早的活动状态，Fusion 后台也仍可能有独立的启动占位。OpenCode peer 联机读失败会跳过终态写入。
- **窗口关闭或会话删除。** Fusion 的 CDP 关闭会终止活跃监听。MCP 桌面驱动和 peer 的读取返回缺失或异常时，原有自动读回对缺少终态的处理相同。应区分权威发现确认缺失、窗口切换及临时读取失败。
- **中继内部异常。** 账本和 Fusion/peer 各自保留提交边界。只要没有终态，原有容量计算无法区分异步操作进行中和占位已失去实际持有者。来源缓存的读取时间、行的最近写入时间也不能证明原生仍活动。
- **Claude 认证失败。** lihe 正式记录中的任务 `250e3737-9772-43a9-a2b4-6221aea4337a` 收到 `Not logged in` 后仍显示活动，取消无法证明原生回合，手动结束子进程后才释放。当前分支已有对结构化认证失败和已知原生提示的识别。即使当时未取得可归属的错误帧，后续定期检查也必须能在查询脱离时释放。仅凭同会话 busy 或另一认证上下文的状态无法证明原任务仍活动。
- **重启的影响。** 重启会清除 Fusion 后台及 Claude next-turn 的内存状态。MCP、Fusion 和 peer 的记录写入磁盘，重启后仍存在。仅凭重启后恢复，无法判定用户遭遇的是哪个来源。

## 现有诊断的缺口

`list_dispatch_capacity` 目前按会话对来源去重，只有能匹配调用设备的行才展示详情。行的 `state_observed_at` 取自来源写入时间，`fresh` 固定为 false。来源的读取时间来自本次本地取数。当前没有独立的原生读回时间、统一的绑定投影、按年龄判断的诊断或持续探测。
