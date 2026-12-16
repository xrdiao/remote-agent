# Fusion Agent 使用与验收

Fusion 使用 RD MCP 的 `rd_read` 和 `rd_control`。提交目标、工作区和稳定请求键即可开始。主 Agent 决定自己执行或召集原生 Worker，核对结果后登记交付。

## 主 Agent 决策原则

- 先判断任务是否需要协作。单一、短小或强耦合任务通常直接执行；可独立并行、需要不同专业能力或跨设备资源的工作适合派发。按预期收益决定，不为使用 Fusion 而拆分。
- 派工只传目标、必要上下文、工作区范围、约束和可核对的交付物。除非依赖本身需要，不预先规定 Worker 的内部步骤。
- Worker 在获授权范围内自主选择实现方式。主 Agent 负责处理依赖、资源冲突、用户决策和最终结果整合。
- Worker 的完成状态表示执行回合结束，不等于业务验收。主 Agent 按交付物和原始证据核对后再登记结论。
- 等待、续接和恢复始终围绕原 `work_id`、`run_id`、`task_id` 与请求键进行。遇到 `UNKNOWN` 先对账，不重复派发。

本文件后续章节是操作参考，按当前任务读取相关章节即可；不要求每次调用前通读全部文档。

| 操作 | 参数 |
| --- | --- |
| `rd_control.fusion_submit` | `project_path`、`prompt`、`client_request_id`。默认复用匹配的项目工作台，`session_policy=new` 新建。 |
| `rd_read.fusion_status` | 直接执行提交回执的 `next_call`。单独传 `work_id` 即可查看工作项，省略参数可发现工作台与执行器。 |
| 续做原工作 | 用 `fusion_submit` 传原 `work_id`、新 `prompt` 和新请求键，沿用原工作项与主会话。 |
| `rd_control.fusion_update` | 用 `run_id`、`client_request_id` 和 `op`。可选 `stop`、`resume`、`reconcile`、`answer`。旧 `action` 仍可用，与等价的 `op` 共用原回执。 |

项目级提交的 `app` 是硬选择，`preferred_app` 是软偏好。省略 `app` 时先复用匹配的已绑定主会话，再从就绪且支持所需模型与强度的主控选择。原 `run_id` 或 `work_id` 继续使用原绑定。工作项消息的 `receipt` 分别报告 `stored`、`delivered` 和 `read`，原生受理仅确认投递。

提交回执确认入队。先看 `work_phase`。`delivered` 表示已有本轮交付，`work_status=completed` 表示目标已完成，`work_status=failed` 及 `delivery.outcome=failed` 表示已交付失败报告。失败不算验收通过，不能解除成功依赖。续做期间上次交付列在 `previous_delivery`。指定 `work_id` 后，`status` 和 `work_status` 都表示当前工作项，`run_status` 是可复用的工作台状态。单独停止工作项时，工作台仍可处于 `waiting`。

主控已成功结束、没有在途工作且未交付时，`wait_ms` 会提前返回 `awaiting_delivery`。检查 `works[0].main_result.output` 和实际产物，预览截断时用 `detail=true`。若返回 `recovery.reason=worker_failure_reported`，直接执行 `next_call`，用 `fusion_update(op=reconcile)` 对账已核对的失败报告。其余情况若仍需正式交付，用原 `work_id` 和新请求键调用 `fusion_submit`，明确需要核验和交付的内容。`fusion_update(op=reconcile)` 可以同时带 `run_id` 和 `work_id`，只核对该工作项的现有尝试，不补造成功结果，也不会重新派发。

状态读取可用 `wait_ms` 等交付、阻塞或交互，单次上限 25 秒，触发条件后立即返回。到时仍在运行，可继续对同一 `work_id` 等待。用 `detail=true` 读原生 Attempt、工具调用和验收证据。需要恢复提交回执时，查询 `operation_status` 并沿用原请求键。遇到 `UNKNOWN`，用 `op=reconcile` 核对原生证据，证据不足时保留原 Attempt。

PWA 工作台订阅同一个工作流，展示派工、Worker 结果、待处理事项和最终交付。具备控制权限的 Agent 可用 MCP 处理待办。

通过 Hub 订阅 `fusion.main_terminal` 时，以 `task_id=work_id` 和 `run_id` 选择工作项。预置批次的复核轮次由工人结果触发，不能用工人派发 ID 代替主控 `attempt_id`。事件里的 `completed` 只表示主控原生轮次已结束。收到后读取对应的 `fusion_status`，根据交付结论和原目标决定是否接续下一批。

## 待处理交互

`fusion_status.attention` 的用户问题直接给出 `next_call`，方案和原生审批从 `choices[]` 选择与用户决定一致的 `next_call`。保留调用里的 `response_id` 和请求键，只按 `required_fields` 补 `text` 或 `answers`。原生表单的 `answers` 按题目顺序填写，每题给出一组字符串。Codex 文本字段每题填一个字符串，例如 `[["第一项"], ["第二项"]]`。

响应 ID 对应当前工作台的具体待办和选项。原生执行器仍核对 Attempt、绑定、轮次和原生请求。回执未收到时按原请求键查询。同键重放返回原回执。若收到 `fusion_response_expired`，重新读取待办并核对用户决定。原请求已明确失败且待办再次可见时，用新的稳定请求键。已有调用方仍可提交原有的 `question_id`、`plan_id` 或 `attempt_id` 搭配 `native_action`。

## 主 Agent 派工与交付

以 `work_status` 和对应交付判断单项任务是否结束。若交付已登记、原生主控仍在退出，相关回合 ID 列入 `native_finishing`，不再计入该项的 `main_activity`。仅剩收尾时工作台显示 `waiting`，其他工作仍在执行时可以保持 `running`。原生席位在实际退出后释放，无需重新派发。

- `dispatch` 一次派发独立子任务，每项填 `goal` 和项目相对路径 `scope`，默认只读。仅当前轮次绑定一个工作项时，`dispatch`、`deliver` 和 `ask_user` 可省略 `workId`。读接口统一使用 `query` 对象。
- 最多四项、无依赖的本地只读任务默认在同一次工具调用等候，最多 15 秒。短的本地只读 `continue_task` 也可在原轮次收到结果。需要立即交回控制时选 `wake=batch`，需要逐项唤醒时在 `dispatch` 选 `wake=each`，需要显式短等时选 `wake=inline`。等待到期时可收到部分状态，未完成的 Worker 继续执行，符合条件的结果会唤醒原主会话。
- 工具回执和唤醒消息提供 Worker 输出，若实际有变更则附变更摘要。能安全回读的小型项目文件会附原文片段。证据不足时用 `rd_fusion_read.read_task` 查原始记录。Worker 正常完成只进入待验收。
- `deliver` 把实际核对结论和最终 `summary` 一并写入事务。每项结论只需 `attemptId` 和核对 `summary`。有依赖任务时，可先提交 `conclusions` 释放通过验收的依赖，再交付整项工作。必需任务未验收或仍有阻塞时，系统拒绝最终交付。
- 工人正常结束并明确报告失败时，可用 `deliver` 提交失败摘要，并在 `conclusions` 引用失败的 `attemptId`。若需继续验证，可先续做。只有单工作项复核轮次确实收到对应结果、留下结论、没有待答问题或在途执行时，系统才可据此收尾。原生异常、取消和缺回执不会据此结案。
- 用 `continue_task` 传原 `taskId` 和新 `prompt`，需要修订待核对结果时附 `reason`。需要用户决策用 `ask_user`，停止一项用 `cancel_task`。旧工作台仍可使用方案登记、逐项核对和旧交付动作结算在途工作。
- 调用者已明确拆分时，可在新 `fusion_submit` 里传 `batch.tasks`，由 Fusion 直接派发。Worker 结果聚合后仍由主 Agent 独立核对并交付。

## 实际能力边界

本地 Fusion Worker 按宿主和软件使用独立席位池。`fusion_status` 不指定工作项或工作台时，优先列出占用本机 Worker 的工作台。`worker_pools[].host_in_use` 是整机共用的实际占用，`listed_in_use` 是当前列表能看到的占用。列表受调用身份、工作区、项目筛选和分页范围限制。`runs[].occupied_workers` 可定位自己有权读取的工作项，列表为空时不能据此释放其他工作台的席位。`fusionWorkerConcurrency` 配置每种软件的 Worker 并发上限，默认 3。普通 MCP/PWA 的席位独立计算。Fusion 主控按 `runId` 串行，同一轮可用 `wake=inline` 等待 Worker。主控只登记真实原生会话占用，同一 `session:<threadId>` 在普通任务、主控和 Worker 之间保持互斥。显式 `ask` 和原生沙箱继续生效。

调用 `list_nodes` 按应用、在线状态、有效访问或执行能力筛选目标。节点目录提供有时间戳的缓存观测。需要实际软件状态、模型和思考强度时，只对选中的节点调用 `list_app_capabilities`，传 `app`，按需增加 `detail:true` 和 `include_models:true`。其中 `dispatch.fusion_workers` 描述本地 Fusion Worker 池，远端 Worker 使用目标 Core 的普通席位。

### 本地 Codex Worker 通过 Hub 操作获授权节点

新建工作项时用 `fusion_submit.peer_computers` 指定授权，例如 `{"<配对电脑ID>":"write"}`。主 Agent 派工或调用方预置 `batch.tasks` 时，对本机 Worker 用 `peerGrants` 按电脑 ID 请求额外权限。文件路径限定只适用于 `{"access":"read","paths":["/absolute/path"]}`。写权限使用 `{"access":"write"}`，沿用目标节点与工作项的显式授权。该工作项的授权随原工作续做，新的工作项需要单独授权。此工作台的 MCP 控制沿用发起授权的调用方。普通本机任务无需这些字段。用 `worker_targets` 和 `target` 可另外选择在目标机启动原生 Worker 的流程。

本地 Codex Worker 的原生会话临时挂载 `ra-peer`。为尚未实现该挂载的 Worker 指定 `peerComputers` 会在派工时返回 `fusion_worker_peer_unsupported`。它可用 `rd_read(action=list_nodes)` 看名称和有效权限，调用节点动作时把电脑 ID 放在顶层 `target`。Relay 使用当前 Hub 授权并核对原生线程和 Attempt。工作结束后撤下工具通道。

- `access: "read"` 只允许发现和读取。`access: "write"` 要求调用方对同一电脑授予 `write`，同时通过发起端和目标端的 Hub 策略。每次调用都会复核源端工作项授权与当前配对。
- 读取、创建、哈希补丁、命令、终端、文件传输及普通远端任务控制使用同一 RD MCP 契约。文件传输的源端也须列入任务授权，并满足双端传输校验。`run_command` 与终端的起始目录受目标授权校验，命令仍以目标机宿主账号权限运行。只给确需控制的任务授予写权限。
- `fusion_peer_authorization_unconfirmed` 表示源端未确认授权。`submission=not_submitted` 表明操作还未发送，连接恢复后沿用请求键重试即可。`fusion_peer_not_authorized` 要核对原工作项与两端有效授权。发送后失去授权时，写入状态为 `UNKNOWN`，恢复权限后只按 `next_call` 查询原回执。
- 默认模式可在本轮 Worker 会话中直接使用已授权工具。显式 `ask` 保留原生审批，目标机上的原生任务审批继续生效。拒绝、丢失回执及目标机原始终态应分别处理。
- 写入使用稳定的 `client_request_id`。收到 `UNKNOWN` 后，用原 `target` 调用 `rd_read.operation_status`，传原 `action` 和 `client_request_id` 查回执。主控可用 `rd_fusion_read.read_task` 查看 Worker 的 `peerCalls`，或从 `fusion_status(detail=true)` 查看 `peer_calls`，按实际回执验收。

历史 Hub 实测涵盖 lihe 本地 Codex Worker 到 sysu 隔离 Relay 的读写、命令及断连后按原键取回回执。证据见 [交接归档](../history/HANDOFF-before-slim-20261213.md)。

### 目标 Core 上的原生 Worker

主 Agent 可以在 `dispatch` 中用 `target: {target:"lab",workspace:"/authorized/project",app:"opencode"}` 选择当前工作项已有写授权的电脑。`lab` 可为电脑名或 ID，工作区按目标 Core 解析。`model` 和 `effort` 省略时沿用原生默认。预先指定的 `fusion_submit.worker_targets` 也可在派工时按别名引用。

- 受限 Worker 要求 `scoped_execution:true`。`access:"read"` 是默认值，`scope` 使用目标工作区相对路径。`access:"write"` 的编辑由原生工具请求单次审批。用 `fusion_status.attention[].paths` 核对实际路径，再选用户决定对应的 `next_call`。目标 Relay 检查目录、符号链接、权限与任务归属。Shell 和范围外工具禁用。
- 需要原生 shell 或普通应用能力时，由调用方在本工作项的 `worker_targets` 里明确选择 `mode:"core"` 并绑定电脑、工作区和应用。主 Agent 用该别名派工。目标应用沿用普通 Core 任务的原生沙箱、权限和审批。受限 Worker 不会自动换到普通模式，派工描述中的路径和目标也不会替代原生权限检查。

目标 Core 提供任务终态和 `read_task_output`。主 Agent 可在当前 Hub 权限允许时调用 `read_file` 或 `transfer_file` 核对交付文件的内容和 SHA-256，再登记验收结论。目标 Core 使用普通任务队列，同一 native session 由 Core 统一占用。续接引用原 Core task 并保持原生工作区及路径范围。

链路失联后沿原 Fusion Attempt 查账。丢失写入响应时按原 `client_request_id` 查询目标 Core 的 `operation_status`，或通过 `fusion_update(op=reconcile)` 对账 Fusion 已记录的操作。已有 task ID 时沿原目标观察。`task_observation.available=false` 表示观察中断，状态和原生归属保留。任务完成后如果输出暂不可读，继续核对原 task 的输出。无法确认的写入或原生结果记 `UNKNOWN`，沿原键核对。已确认失败可明确创建新 Attempt。使用独立 Core 动作时，已有失败 task 可按原 task ID 和新请求键调用 `retry_task`。历史签名 Peer 工作区、预设和任务只供追溯。

正式状态、最新同题数据及证据路径见 [当前交接](../../HANDOFF.md)。此前自主拆分和两个隔离 Relay 的实测证据保存在 `_shots/fusion-followup-20261209/`，上一版 PWA 签名观察证据位于 `_shots/fusion-observer-20261209/`。

## Worker 的执行目录和附加电脑

Worker 的 `scope` 以实际执行目录为基准，可以填写该目录下的绝对路径。用 `target.workspace` 指定授权远端 Worker 的执行目录。在本机开发时用本机路径作为 `scope`，用 `peerGrants` 在同一请求按电脑 ID 指定附加权限。形如 `{"access":"read","paths":["/srv/project/input.json"]}` 的 grant 只允许访问指定路径。工作项创建时的 `peer_computers` 是上限，目标实际权限与原生审批继续生效。

派发、续接回执和 `read_task` 的 `permissions` 提供本轮请求的本地范围、附加节点授权、原生确认状态与当前工作项的授权上限。指定 `attemptId` 可核对对应历史尝试的请求与原生确认。
