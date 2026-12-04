# 任务状态时间窗与同会话并发审计

基线为 106e4ce。以下值以毫秒计。按生产入口核对影响发送、创建、取消、审批、排队或账本对账的等待和证据关联窗口。界面动画、日志阈值、OAuth 到期与 webhook 投递重试各有独立生命周期。

## 共享路径

| 位置 | 基线 | 用途与到期结果 |
| --- | --- | --- |
| server/apps/capabilities/window-receipt.mjs:80,98,113,138 | 5,000，每 125 重读 | Cursor 与 Devin 对照基线读取用户消息和队列 ID。已触发而缺读回时保持待确认。 |
| server/cdp.mjs:23,63,103,129 | 轮询 25/40/60/100/150，连接 10,000，RPC 15,000，evaluate 30,000 | 就绪到期返回空读。连接超时关闭 socket。RPC 超时抛 CDP_TRANSPORT；已经触发的写保留原 ID，结果待核对。 |
| server/agent/dispatch-capacity.mjs:12,42,46,136 | 30,000，3 个周期后 holder 过期 | 探测占用、标记 holder 鲜度。过期 holder 释放容量。 |
| server/integrations/ra-mcp/tasks.mjs:438,483,960,1013 | 单次读取 10,000，2 个占用周期无证据 | 核对精确终态或原生等待。超期、确认已空闲且无结果、原生消失或重启后提交无法证明时记 UNKNOWN，释放容量。 |
| server/integrations/ra-mcp/tasks.mjs:36,343,1433 | 10,000，由 RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS 配置 | SDK 已接受取消时先保持 RUNNING，带 cancel_requested。原生终态先到即结算，期限耗尽无证据记 UNKNOWN。 |
| server/integrations/ra-mcp/task-dispatch.mjs:8,60,129 | 2,000 | RA 队列重读空闲状态，按原 task ID 继续派发。 |
| server/integrations/ra-mcp/late-receipts.mjs:8–20 | 250/750/2,000/4,000/8,000，包络 30,000，每次读最多 10,000 | 原始请求登记的补回执只读。超过包络或读次数后保留待确认，启动与容量核对跳过旧 UNKNOWN。 |
| server/integrations/ra-mcp/compact.mjs:22,111,120 | 默认 0，上限 25,000，复核授权 250，轮询 400 | 客户端 get_task 等待结束返回 timed_out 快照。账本状态由原生证据决定。 |
| server/drivers/shared/desktop-task-context.mjs:48,76,80,101 | 目标探测 4,000，evaluate 3,900 或 10,000 | 核对窗口、线程、项目。超时 preflight 可明确未发送，写入之后需对账。 |
| server/drivers/shared/desktop-task-runtime.mjs:139,140,266,280,287,335 | 创建就绪 3,000、轮询 100，目标读 4,000，编辑器就绪最多 45 次 × 100 | 避免在错误窗口或项目提交。读超时保留已创建绑定，将未提交提示与无法确认原生创建区分。 |
| server/drivers/shared/desktop-signals.mjs:4 | 6,000 | 无精确信号时重新读会话。到期只触发观察。 |
| server/ws/scheduler.mjs:232–236 | 30,000 | 中断 PWA 初次 attach 读并提示重试。 |

## 驱动与 Fusion

| 软件与位置 | 基线 | 用途与到期结果 |
| --- | --- | --- |
| Codex app-server/client.mjs:10,77,157,190 | 启动 8,000、RPC 30,000、审批 15,000 | RPC 到期返回 CODEX_RPC_TIMEOUT，有晚回执订阅时按原 RPC ID 保留回调。审批等待原请求 resolved 或回合结束。 |
| Codex app-server/state.mjs:346,739,745,1144,1210 | 写入权 15,000，审批初始化 RPC/读回 3,000/1,500，等原轮次中断 15,000，迟到 ACK 30,000 | 获取写入权或有效模式读回到期则拒绝下一步。取消与迟到写入沿原回合或请求 ID 对账。 |
| Codex task/task-native.mjs:110–119,156,416,593,640 | 原生台账读回 3,000，读取 8,000/10,000 | 缺精确消息、代际或轮次证据时停止积极判定。若已写入，沿原 ID 对账。 |
| Codex window/page/chat-codex-status.js:78、window/page/session-actions.js:368 | 窗口发送回执 5,000、设置读回 1,500 | 缺原生提交 ID 仍属待证。设置读回到期未确认有效值。 |
| Cursor page/session-actions.js:141,184,218,353,448,460、task-native.mjs:285 | 提交 yield 50，提交回执 120 × 50，插话核对 8 × 35/50，控件就绪 600 | 缺原生 ID 继续待证。已入队但无 steer 控件保持队列，原 generation 仍需精确匹配。 |
| Devin page/devin.js:313,1355,1388 | 加载 15,000、草稿门禁 1,000、重读 25 | 草稿门禁到期且 handler 未调用是未触发证据。调用后等待原生接受。 |
| Devin page/session-actions.js:152、task-native.mjs:188,327、ui.mjs:605 | legacy 取消 5,000，历史发送匹配上界 30,000，CDP 取消 3,000，队列读回 5,000 | 需同一轮次停止或递交证据。固定历史上界可能漏掉晚到的原生用户消息。 |
| Claude state.mjs:13,16,433,945,991、task.mjs:17,385 | 外部写入鲜度 10,000，元数据 20,000，认证观察 5,000，提交 20,000，审批 4,500，追加等待 2,500 | 原生认证错误可判 FAILED。ACK 到期仍缺提交确认。已应答的审批可保持 RUNNING，执行证据晚补。 |
| Claude ui.mjs:337,393、fusion.mjs:110、queue.mjs:172,180,223 | UI 追加 2,500，PWA/Fusion/下一轮 ACK 20,000，下一轮轮询和延迟 3,000 | 继续按原生查询与用户消息 ID 观察，已交给 SDK 的消息保持一次发送。 |
| OpenCode state.mjs:55,167,189,301、task-progress.mjs:22 | SSE/初始化和状态 10,000，健康 1,200，探测 1,500，进度 8,000 | 读失败意味着当前状态无法确认。与提交关联的 session.error 是失败证据。 |
| OpenCode task.mjs:35,39,178,190–194、ui.mjs:37,263,287–305 | 控制 10,000，POST 30,000，MCP ACK 4,500，SSE 前段最多 3,000、轮询 100、回读至少 250，PWA 首查 15,000、再查 3,000 | HTTP 或 ACK 等待到期后查原消息 ID。没有明确拒绝时保留待核对。 |
| Fusion agent.mjs:67,279,741,771 | 派发回执 30,000，预检或用量 5,000 | receipt 观察到期后保留已登记的 submit intent，尝试状态可能为 unknown。用量超时返回空证据。 |
| Fusion remote-peer.mjs:34,61,81、agent.mjs:528 | 远端任务观察 600,000，轮询 600 | 已提交 job 保留远端原 ID，继续查询可恢复结果。 |
| Fusion Codex fusion/app-server.mjs:38、Claude fusion.mjs:38、Codex window/page/fusion-tools.js:151,172 | 主控工具回执 3,000 | 超期后缺主控调用或管理工具回执证据。 |

## 写入边界

- PWA 的 scheduler 按连接排命令。普通 window lease 可同时存在多个 owner；部分 native route 和 stop 快路径直接到驱动。
- MCP 使用任务 ID 账本锁和操作 ID 幂等。不同 task ID、PWA 与 Fusion 的同一会话写入不共用账本锁。桌面驱动另有排他 window lease。
- Fusion 在复用选择和绑定时检查 MCP claim，派发前再读模型、原生状态和任务归属。代码的所有权单元是 attempt、controller 和 provider。
- 同一原生会话采用相同写入键。已授权者先核对身份及原生代际，再提交一次实际写入。即时冲突拒绝，明确请求的既有队列可以继续等待。停止和审批以上次精确原生回合或待办证明为准。完成确认与写入序列化分别处理。

## 配置入口

任务时限和轮询值定义在 [server/task-timing.mjs](../../server/task-timing.mjs)。中继进程可通过 RA_TASK_TIMING 传入 JSON 对象。

```sh
RA_TASK_TIMING='{"desktop_prompt_ack":10000,"late_receipt_deadline":60000}'
```

等待值填正整数毫秒，重试次数填正整数，退避序列填正整数数组。未指定或无效的值使用原默认值。RA_DISPATCH_OBSERVATION_INTERVAL_MS 和 RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS 的有效值优先于 JSON 中的对应键，兼容既有部署。中继初始化 CDP 注入工厂时把同一配置的 renderer 子集注入页面，部署时在启动进程前设置环境。

## 补充窗口

| 位置 | 默认值 | 到期结果及配置键 |
| --- | --- | --- |
| server/drivers/shared/desktop-task-runtime.mjs 的 waitForAck | 45 次 × 100 | 没读到精确桌面事件则保留原操作审计，desktop_event_ack_attempts / desktop_event_ack_poll。 |
| server/drivers/shared/window-session.mjs 的 readDesktopDispatchSettings | 4,000 | 当前窗口或同会话持有方的设置无法核实，路由不将缓存当成已确认的 idle，desktop_routing_read。 |
| server/drivers/claude/sdk.mjs 的 CLI agents 与 auth 探测 | 3,500 | 探测未完成返回 unknown，只有明确未登录才能给认证失败，claude_cli_probe。 |
| server/drivers/codex/app-server/directory.mjs 与 state.mjs 的原生目录和线程读取 | 3,000 | 读取超时不能确认原生线程归属，codex_native_directory_rpc。 |
| server/drivers/codex/ui/settings-owner.mjs | 30,000，120 或 30 轮询 | 找不到所选设置 owner 时退出，codex_settings_open / codex_settings_open_poll / codex_settings_move_poll。 |
| server/drivers/codex/ui/index.mjs 的 ensureCodexReady | 25,000，150 轮询，侧栏打开命令重试间隔 5,000 | 到期停止等待 WebView。重试的是打开侧栏命令，提示词没有发送，codex_sidebar_ready / codex_sidebar_poll / codex_sidebar_retry。 |
| server/agent/menus.mjs 的设置读回 | 1,200，30 轮询 | Fast 或桌面设置仍未核实，settings_readback / settings_readback_poll。 |
| server/drivers/cursor/ui.mjs 的输入框就绪 | 1,800，25/35/50/75/100/150 退避 | 无法核实所选输入框时阻止后续发送，cursor_composer_ready / cursor_composer_poll。 |
| server/fusion/controller.mjs 的工具回执复查 | 250 | 只沿既有 tool effect 复读回执，fusion_reply_poll。 |
| server/fusion/agent.mjs 的发送补证据 | 软期限保留 30,000，之后一次最多 5,000 的观察窗口 | 复用同一 attempt、binding、message 和 generation 的 observer。到期仍无证据才结束，fusion_receipt / fusion_receipt_grace。 |

## UNKNOWN 来源

get_task 与原 operation_status 的任务快照携带 unknown_origin，包括 phase、window、basis、reason 和 observed_at。命中已知配置窗口时附 configured_ms。证据不支持精确窗口的原生故障、断连和身份变化可返回 window=null。旧账本保持原记录，读取时标为 legacy。原任务后来恢复终态时，账本仍保留该来源用于审计。

MCP 的 ra_read action list_task_unknown_sources 接受可选 app。聚合当前配对设备仍为 UNKNOWN 的任务，按 app、phase、window、basis、reason 返回计数。汇总使用本机任务索引，含完整性标记。无需原生连接，且不会重新派发。

## 最终写入顺序

PWA 的发送、队列变更、停止及原生请求应答，MCP 的会话发送、任务停止及审批，Fusion 的派发、停止及交互共享会话写入占用。同一 Codex thread 的桌面与后台绑定落入同一个本机写入域。远端身份按宿主区分。

先进入原生预检和提交区段的操作持有占用直到初次调用结束。后来者在原生写入或记录取消、审批意图之前得到 native_session_claimed。已有持久队列继续按原 ID 等待并在真正写入时竞争，Claude next-turn 提升也遵循该规则。Fusion 在提交或停止的占用范围内重读同一原生回合。取消、批准、排队继续核对原生请求、回合和 generation。读历史、进度复查和其他会话不受该占用影响。
