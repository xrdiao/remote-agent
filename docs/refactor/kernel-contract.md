# RA 内核契约 v1

本契约以 [现状所有者清单](kernel-current-owners.md) 和 [阶段 A 基线](baseline-2026-12-07.md) 为依据。对象与消息使用 [JSON Schema Draft 2020-12](../../schemas/kernel/)。`x-transitions` 和 `x-legacy-*-state-map` 是一致性测试读取的规范数据；JSON Schema 校验单条消息，版本选择、状态迁移、证据与授权由运行时校验。阶段 A 只交付契约、映射和离线测试。

## 1. 本机协议与身份

- v1 使用 Node.js ESM 和本机 IPC。Linux/macOS 使用 RA 数据目录内的 Unix domain socket，`0600`，同一 OS 用户。Windows 的目标为当前用户 ACL 的 named pipe。受配对权限保护的 HTTP、WebSocket、OAuth、MCP 继续由 relay 监听 3939。
- UTF-8 NDJSON。请求为 `{id,schema_version,method,params}`，回复为 `{id,schema_version,result}` 或 `{id,schema_version,error}`。`id` 为连接内的关联符，一条连接支持在途请求，按 ID 对应，回复可乱序。一次写入一行，行末 LF，内部换行按 JSON 转义。错误含 `code`、`retry`，可含 `message`、`details`。IPC 断线后各方丢弃半帧，原操作按身份查询。毫秒时间戳使用 Unix epoch 整数，游标及标识使用字符串。
- 握手用 `hello` 引导格式 v1。双方确认支持的最低共同版本，返回 `boot_generation` 与能力列表。无共同版本返回 `unsupported_schema_version` 并断开。每次内核启动生成新的 UUID，持久操作、任务、原生标识和事件 ID 保持。兼容版本只增加可选字段，字段弃用至少跨一个版本，增删方法或封闭枚举值须通过版本或能力协商。
- `authority` 是 relay 按当前认证和工作区授权生成的上下文，含调用主体、目标电脑和设备、动作、可审计授权引用及可选 scope。每次查询按当前授权校验归属，后台派发重新检查仍有效的派发授权；同 OS 用户 IPC 边界外无需携带 OAuth 凭据。Driver 回报还须验证连接角色与被分配的 attempt 和原生对象。临时断链后恢复时核验原身份。
- 写请求使用稳定的 `client_request_id`。v1 去重键是调用主体、目标电脑、设备、动作及客户请求 ID。键绑定一次 `operation_id` 与 `intent_digest`，相同意图返回原回执，摘要不同返回 `operation_id_conflict`，保留原记录。摘要由所有者按规范化真实路径、精确原生地址和执行参数计算，含 session policy 与 continuation。重复 ID、跨路径回执丢失和 `UNKNOWN` 都走原操作查询。存量请求键、旧摘要与操作 ID 原样保留，兼容读取按源格式核验；迁移时不可通过重新规范化改变历史去重身份。
- 本机 IPC 失败时入口可从最后一次权限匹配的完整快照服务读取，标注 `kernel_available:false`。在确定请求从未交给内核时，写返回 `kernel_unavailable`，retry 为 `same_request`，入口无影子队列。发送后失联且受理未知时，返回原请求关联的不确定回执，retry 为 `query_original`。恢复后的同键提交只允许查询到已有记录或使用同键在保证范围内重试，不能根据失联直接再次派发原生副作用。

## 2. Operation 生命周期

| 内核状态 | 含义及证据 |
| --- | --- |
| `RECEIVED` | 通过授权并完成持久受理／去重。尚未越过派发边界。 |
| `DISPATCHED` | 已为派发写入 attempt 围栏，交由执行者处理。native preflight 与真正可能施加副作用的边界分别记证据。 |
| `ACCEPTED` | 执行者或原生受理已证实。ACK 可先于真正运行。 |
| `RUNNING` | 原生开始的证据已到。停在原生审批、等资源或传输暂停可保持生命周期，另存原因、原生子状态和占用证据。 |
| `SUCCEEDED` | 该操作定义的完成点已证实。短命令的协议回执和 `exit_code` 分开，任务实际效果以 `verification` 记录。无外部副作用的内核操作可从受理直接成功。 |
| `FAILED` | 有明确失败或确认未执行的阻断证据，保存原生错误与原因为准。 |
| `CANCELLED` | 确认在派发前取消，或原生证实对应目标已取消。请求取消、原生停机及取消操作自己的回执分别记录。 |
| `UNCONFIRMED` | 越过派发边界后，无足够证据确认结果。旧崩溃记录也可按原证据导入该状态。 |

内核是这些记录的唯一状态写者，入口负责授权，原生执行者提供证据。`RECEIVED → DISPATCHED → ACCEPTED → RUNNING` 是常见链路。允许跳过中间瞬态，例如原生一次返回精确终态。派发后可进入 `UNCONFIRMED`，只在 `reconcile` 读到与请求、attempt 和精确原生对象一致的可信证据后向已证实状态迁移。终态不再转换，可补齐同状态的证据。时间阈值只把 `UNCONFIRMED` 标为 `stale`。停止条件和去重记录不因超时或 stale 清除。

## 3. Task、Session 与容量

| 当前 Task 状态 | 内核 Task 状态 | 保留的差异 |
| --- | --- | --- |
| `QUEUED` | `QUEUED` | `phase=awaiting_start` 为已暂存；有持久 dispatch intent 时才是 `awaiting_dispatch`。 |
| `STARTING` | `DISPATCHING` | 选路、创建或重返提交前阶段。 |
| `CREATED` | `DISPATCHING` | 原生会话已建。还未证实任务消息发送。 |
| `SUBMITTING` | `DISPATCHING` | `dispatch_boundary` 区分 preflight 与真正可能发送的边界。 |
| `ACKNOWLEDGED` | `ACTIVE` | `native_queued` 保留原生队列和 `phase=native_queued`，普通受理保持 `phase=executing`。 |
| `RUNNING` | `ACTIVE` | 原生实际运行。 |
| `WAITING` | `WAITING_INTERACTION` | 待审批、问题或尚未核实的等待。保存原生请求 ID 和等待证据；没有可信请求时保持查询。 |
| `UNKNOWN` | `UNCONFIRMED` | 不占自动调度容量，保留恢复资格和证据，归档只读。 |
| `COMPLETED` | `SUCCEEDED` | 任务原生结束，并可独立验证效果。 |
| `FAILED` | `FAILED` | 确认失败。 |
| `CANCELLED` | `CANCELLED` | 确认取消。 |

保留 `task-state.mjs:assertTaskTransition` 的旧阶段级规则。粗粒度允许 `DISPATCHING → QUEUED` 时还须通过旧语义要求的派发意图、idle queue 或 fenced preflight 证据，已经施加副作用的 attempt 不重新排队。Task 与操作分别进入终态，重试用稳定的新请求 ID 和新 task ID，`retry_of` 指向原 Task，按现行规则仅接受 `FAILED` 或 `CANCELLED` 的 Task。

Session 以电脑、app、transport、真实项目、thread/window 绑定。Driver 可识别无窗口 transport；不能把不同 transport 同名 thread 归到一起。原生请求、消息、轮次、generation、queue 和结果 ID 独立保留。同一会话按当前源 `taskSessionKey` 去重，占用判断保留每来源的预留、观测时间、失效时间与 `complete`。Task 状态只是容量的候选条件：`DISPATCHING`、`ACTIVE`、`WAITING_INTERACTION` 加可信预留或未失效的占用证据才计入。Fusion、Driver、Peer 的本机占用也要归并，UNKNOWN 单列，不把读取失败当作空闲。限额按设备 + app，缺省 3；保持跨项目队列顺序和每会话的 native queue。多条 Interaction 各自用原生 ID 定位，禁止用最近一条代答。

## 4. MCP v3 对外回执与存量账本

以下对应 Operation 收到的兼容投影。一个公开回执可引用当前 Task，Operation 自己的进展仍以该方法的证据为准。保留旧 receipt 层级、状态来源、`original_receipt`、`observed_receipt`、`current_task` 及相应的 `result`。例如取消可能暂时回显任务 `RUNNING`，取消 Operation 是否受理须按取消证据判断。

| 旧回执值 | 内核解释／v3 投影 |
| --- | --- |
| `STARTED`（存量热回执） | 运行时受理／派发阶段由围栏证据区分；恢复读取仍无更强证据时为 `UNCONFIRMED`。v3 `presentReceipt` 输出 `UNKNOWN` 和 `unconfirmed_outcome`。 |
| `QUEUED` | `RECEIVED`；旧 Task 排队回执仍为 `QUEUED`。 |
| `STARTING` / `CREATED` / `SUBMITTING` | `DISPATCHED`；关联的旧 Task 状态照旧投影。 |
| `ACKNOWLEDGED` | `ACCEPTED`，保留原生排队和消息证据，仅对明确的具体作用点认定受理。 |
| `NATIVE_SUBMITTING` / `NATIVE_QUEUED` / `NATIVE_RUNNING` | Claude 原生队列的状态依据，分别对应 `DISPATCHED` / `ACCEPTED` / `RUNNING`，仍保留原生队列 ID、原有返回位置及可观察状态。 |
| `RUNNING` / `WAITING` / `PAUSED` | 执行未终结，保留公开原因和子状态。`WAITING` 来自 Task；`PAUSED` 来自传输 checkpoint。 |
| `UNKNOWN` | `UNCONFIRMED`，MCP v3 继续投影 `UNKNOWN`。持有 `waiting_reason`、`next_action`、`note`、`error`、原生证据，并遵循已有精简／detail 字段规则。 |
| `COMPLETED` / `SUCCEEDED` / `CONFIRMED` | `SUCCEEDED`。Task 完成与传输沿用 `COMPLETED`，通用完成沿用 `SUCCEEDED`，已读回设置等沿用实际返回的 `CONFIRMED`。 |
| `FAILED` / `BLOCKED` | `FAILED`，保留原公开值。`BLOCKED` 是已证实的阻断，例如现有手机动作策略。 |
| `CANCELLED` | `CANCELLED`，保留证据与目标身份。 |

Hub/Peer 转发缺证据也可能返回 `UNKNOWN`；请求键未找到时的 `UNKNOWN` 不建立虚构账本记录。Case-sensitive 的嵌套状态，例如 `approval_response.state=UNCONFIRMED`、`result.process_state=timed_out`、`native_append.state=NATIVE_SUBMITTING`、Fusion/WebSocket 状态和事件自身的状态，按各自命名空间处理。旧账本导入读热记录、归档与原请求键，保留 `UNKNOWN` 的原始证据和原始关联，源账本只读；遇到不认识的值保留原记录并报告不可映射，不能默认为失败、取消或可重发。

## 5. IPC 方法

参数 `A` 为 `authority`，`K` 为稳定 `client_request_id`；方括号表示可选字段。成功数据还须按关联请求的 `$defs/<method>_result` 校验。下面的方法均为本机协议，阶段 B 切换的公开范围限定为 Task/Operation、会话关联和调度。

| 方法及方向 | 参数 | 成功结果 |
| --- | --- | --- |
| `hello` relay → kernel | `supported_versions[]`, `role` | `selected_version`, `boot_generation`, `capabilities[]` |
| `submit_task` relay → kernel | A, K, `prompt`, `app` + `project_path` 或 `continue_task_id`; [`session_policy`, `when`, `native_ref`, `model`, `effort`, `fast`, `approval_mode`, `exclusive_approval`] | `operation`, `task` |
| `get_task` relay → kernel | A, `task_id` | `task` |
| `list_tasks` relay → kernel | A, [`app`, `project_path`, `project_match`, `state` 或 `legacy_state`, `cursor`, `order`, `limit`, `include_capacity`] | `tasks[]`, `next_cursor`, `matched`, `counts`, `complete`, `observed_at`, [`capacity[]`] |
| `cancel_task` relay → kernel | A, K, `task_id`, [`native_ref`] | `operation`, `task` |
| `approve_task` relay → kernel | A, K, `task_id`, `native_request_id`, `kind`, `decision` 和／或 `answers` | `operation`, `task` |
| `retry_task` relay → kernel | A, K, 原 `task_id` | 新 `operation` 与 `task` |
| `operation_status` relay → kernel | A, `operation_id`，或原 `action` + 原 K | `operation`, [`current_task`] |
| `reconcile` relay → kernel | A, K, `operation_id` 或 `task_id` | 对账 `operation`, [`subject_operation`, `task`]；对原生侧只观察 |
| `capacity_snapshot` relay → kernel | A, [`app`] | `capacity[]` |
| `capacity_report` relay / Driver Host → kernel | A, `source`, `source_generation`, `revision`, `app`, `observed_at`, `holders[]`, `waiters[]`, `complete` | `recorded`, `capacity` |
| `dispatch_claim` relay / Driver Host → kernel | A, K, `app`, `source`, `action`，预留带 `waiter_id`、释放带 `claim_id`，[ `native_ref`, `seat_key` ] | `admitted`, `capacity`, [`claim_id`, `expires_at`, `reason`] |
| `driver_execute` kernel → Driver Host | A, 原 `operation_id` / `task_id` / `attempt_id`, `action`, `arguments`, [`native_ref`] | 带关联和证据的 observation |
| `driver_observe` kernel → Driver Host | 原 `operation_id`, `reason`, [`task_id`, `attempt_id`, `native_ref`] | 带关联和证据的 observation |
| `driver_report` Driver Host → kernel | observation，含稳定 `observation_id` | `observation_id`, `recorded`, `duplicate` |
| `event_read` relay → kernel | A, [`cursor`, `limit`, `app`, `project_path`, `task_id`, `snapshot_token`] | `cursor_reset`, `cursor`, `has_more`, `events[]` 或 `snapshot` + [`next_snapshot_token`] |

`list_tasks` v3 精确状态筛选走 `legacy_state`，保留 `ledger` / `attention` 顺序和原分页语义。`capacity_report` 用来源代次与单调 revision 幂等发布同 app 的完整观察切片，不凭报告自动新增预留。分离进程中的已有调度来源用 `dispatch_claim` 请求或释放内核预留，按全来源的等待顺序、对象去重和实际限额给出结果。B3 的 relay 汇报各来源队首，等待项带 `source`。已绑定原生会话通过 `seat_key` 归并，同一会话已有占用时无法再次预留。MCP Task 用内核账本的实际绑定，其他来源提交本机已授权绑定。内核启动代次变化后，原预留失效，恢复依据持久派发围栏。`driver_execute.arguments` 使用能力声明的参数 schema，实际原生提交前由执行者核对授权引用、工作区以及原生目标。网络或本机调用失败后，只凭错误字符串不能重放。只有持久派发边界经确认未越过，或原生协议的幂等保证覆盖旧 attempt，才允许对同一意图继续执行。

## 6. 提交流程与事件

1. relay 收到 MCP `submit_task`，完成入口授权和身份规范化，经 IPC 请求内核受理。内核写入去重键和 Operation，建立 Task 并记录认证主体与派发意图。
2. 内核按 app、真实工作区、原生配置与会话可用性挑选已有会话或创建意图，按来源合并容量。无可用席位时仅持久保留已有授权的待派任务。可以派发时写入 attempt 围栏，再调用 Driver Host。
3. Driver 负责原生创建、设置和发送的 fence 与读回，将原生关联、响应和观测上报。内核先提升持久状态版本，再提供同一变更对应的事件。入口可根据原生受理与任务状态投影出 v3 回执。ACK、原生终态和效果证据各有归属。
4. 待审批／提问、队列和终止按原生对象精确回报。有终态时释放占用并唤起下一个 waiter。失去确认时释放已无证据的占用，保持原关联。通过 `operation_status` 查询，再对符合条件的对象只读对账。

事件 ID 来源于原来稳定的业务身份，游标 `<boot_generation>:<sequence>` 只是内核内续读位置。旧、过期或其他代次的内核游标使一次读取返回 `cursor_reset:true`，并提供经过权限过滤的完整快照与同一高水位。需要分页时令牌绑定权限、高水位和过滤条件，快照页全部消费后从高水位增量恢复。内核游标和 v3 每订阅数字游标各自持有。relay 在内部 reset 后恢复并按稳定事件 ID 去重，保留 v3 的订阅、游标、待处理列表、Webhook 与 Work 唤醒。PWA WebSocket 保持当前模型层级、折叠、设置读回、多审批卡片、流式输出、重连以及 Fusion binding 行为。真实投递、已读和已处理分别保留证据。

## 7. 切换边界与目标

阶段 B 首个宿主为 lihe 的完整 Ubuntu x86-64 用户服务。轻量候选为 ARM64 Linux 单板机配置（仅宿主文件／命令／传输和受控状态服务，后续实机复核）；MCU、RTOS 与板卡选型延后。Windows 和 macOS 记录目标 IPC，监管路径按实际启动入口验证。

3939、OAuth 授权、配对、现有订阅和 UI 投影留在 relay。内核独占 Task、Operation、请求键及随对象保存的 outbox。阶段 B 采用单写者移交，旧执行所有者先排空无法附着的对象。回退导出包含 Task、Operation、原请求键与关联的 outbox／确认，以及原 fencing 和摘要；任何潜在副作用发生前，须有可恢复的围栏。回退先停止新写者并验证导出水位、顺序和完整性，再离线合并新产生的旧格式记录。若无法证明完整，保留新账本证据并阻止旧写者自动补派。迁移前通过差分和故障注入门槛，再考虑移交写权。

Phase A 的回归骨架固定旧状态匹配、迁移图、读取存量 UNKNOWN 及 JSON 消息边界。阶段 B 才将同一骨架接到内核实现，加入影子差分、进程故障注入、Driver 事件回放和真正的写者切换验证。

## 8. 阶段 C 的 Driver Host 边界

共用会话身份由 `server/session/identity.mjs` 提供，按主机、app 和 Driver 声明的 transport 范围收敛。原生 Task 信号另核对项目、设备、transport 以及已登记的请求、消息、轮次、generation 或队列 ID。账本与跨来源席位协议继续沿用 B3，MCP、PWA 与 Fusion 的入口授权和公开事件格式保持。

Claude Agent SDK 在 relay 按需启动的 Node 子进程内运行。子进程以私有 Node IPC 承接 SDK 查询、只读历史和会话管理，按原调用关联输入流、审批、取消和 Fusion 的内置 MCP 工具。Host 断开时，未决调用失去确认，原生历史和持久回执仍可核对。旧版 SDK 的关闭确认必须由持有原 query 的 Host 返回。第 5 节描述跨内核边界的 Driver 执行目标，当前 Claude SDK 通道位于 relay 与子进程之间。
