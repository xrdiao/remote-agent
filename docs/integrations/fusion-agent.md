# Fusion Agent 使用与验收

Fusion 使用 RA MCP 的 `ra_read` 和 `ra_control`。提交目标、工作区和稳定请求键即可开始。主 Agent 决定自己执行或召集原生 Worker，核对结果后登记交付。

| 操作 | 参数 |
| --- | --- |
| `ra_control.fusion_submit` | `project_path`、`prompt`、`client_request_id`。默认复用匹配的项目工作台，`session_policy=new` 新建。 |
| `ra_read.fusion_status` | 直接执行提交回执的 `next_call`。单独传 `work_id` 即可查看工作项，省略参数可发现工作台与执行器。 |
| 续做原工作 | 用 `fusion_submit` 传原 `work_id`、新 `prompt` 和新请求键，沿用原工作项与主会话。 |
| `ra_control.fusion_update` | 用 `run_id`、`client_request_id` 和 `op`。可选 `stop`、`resume`、`reconcile`、`answer`。旧 `action` 仍可用，与等价的 `op` 共用原回执。 |

提交回执确认入队。当前工作以 `works[].status=completed` 及该轮 `delivery` 为准。续做期间可能仍能看到上次交付。状态读取可用 `wait_ms` 等交付、阻塞或交互，单次上限 35 秒，触发条件后立即返回。到时仍在运行，可继续对同一 `work_id` 等待。用 `detail=true` 读原生 Attempt、工具调用和验收证据。需要恢复提交回执时，查询 `operation_status` 并沿用原请求键。遇到 `UNKNOWN`，用 `op=reconcile` 核对原生证据，证据不足时保留原 Attempt。

PWA 工作台订阅同一个工作流，展示派工、Worker 结果、待处理事项和最终交付。具备控制权限的 Agent 可用 MCP 处理待办。

## 待处理交互

`fusion_status.attention` 的用户问题直接给出 `next_call`，方案和原生审批从 `choices[]` 选择与用户决定一致的 `next_call`。保留调用里的 `response_id` 和请求键，只按 `required_fields` 补 `text` 或 `answers`。原生表单的 `answers` 按题目顺序填写，每题给出一组字符串。Codex 文本字段每题填一个字符串，例如 `[["第一项"], ["第二项"]]`。

响应 ID 对应当前工作台的具体待办和选项。原生执行器仍核对 Attempt、绑定、轮次和原生请求。回执未收到时按原请求键查询。同键重放返回原回执。若收到 `fusion_response_expired`，重新读取待办并核对用户决定。原请求已明确失败且待办再次可见时，用新的稳定请求键。已有调用方仍可提交原有的 `question_id`、`plan_id` 或 `attempt_id` 搭配 `native_action`。

## 主 Agent 派工与交付

- `dispatch` 一次派发独立子任务，每项填 `goal` 和项目相对路径 `scope`，默认只读。仅当前轮次绑定一个工作项时，`dispatch`、`deliver` 和 `ask_user` 可省略 `workId`。读接口统一使用 `query` 对象。
- 最多四项、无依赖的本地只读任务默认在同一次工具调用等候，最多 15 秒。短的本地只读 `continue_task` 也可在原轮次收到结果。需要立即交回控制时选 `wake=batch`，需要逐项唤醒时在 `dispatch` 选 `wake=each`，需要显式短等时选 `wake=inline`。等待到期时可收到部分状态，未完成的 Worker 继续执行，符合条件的结果会唤醒原主会话。
- 工具回执和唤醒消息提供 Worker 输出，若实际有变更则附变更摘要。能安全回读的小型项目文件会附原文片段。证据不足时用 `ra_fusion_read.read_task` 查原始记录。Worker 正常完成只进入待验收。
- `deliver` 把实际核对结论和最终 `summary` 一并写入事务。每项结论只需 `attemptId` 和核对 `summary`。有依赖任务时，可先提交 `conclusions` 释放通过验收的依赖，再交付整项工作。必需任务未验收或仍有阻塞时，系统拒绝最终交付。
- 用 `continue_task` 传原 `taskId` 和新 `prompt`，需要修订待核对结果时附 `reason`。需要用户决策用 `ask_user`，停止一项用 `cancel_task`。旧工作台仍可使用方案登记、逐项核对和旧交付动作结算在途工作。
- 调用者已明确拆分时，可在新 `fusion_submit` 里传 `batch.tasks`，由 Fusion 直接派发。Worker 结果聚合后仍由主 Agent 独立核对并交付。

## 实际能力边界

本地 Fusion Worker 按宿主和软件使用独立席位池。`fusionWorkerConcurrency` 配置每种软件的 Worker 并发上限，默认 3。普通 MCP/PWA 的席位独立计算。Fusion 主控按 `runId` 串行，同一轮可用 `wake=inline` 等待 Worker。主控只登记真实原生会话占用，同一 `session:<threadId>` 在普通任务、主控和 Worker 之间保持互斥。显式 `ask` 和原生沙箱继续生效。

调用 `list_app_capabilities` 查看 `dispatch.fusion_workers`，或在 `list_cluster_overview` 看各节点的 `agents[].fusion_workers`。其中 `limit`、`in_use`、`remaining_slots` 和 `complete` 描述 Worker 池。普通席位继续显示在原字段中。

### 本地 Codex Worker 直接调用 Peer MCP

新建工作项时用 `fusion_submit.peer_computers` 指定授权，例如 `{"<配对电脑ID>":"write"}`。主 Agent 派工或调用方预置 `batch.tasks` 时，在本地 Codex 任务的 `peerComputers` 中选择授权电脑 ID。该工作项的授权随原工作续做，新的工作项需要单独授权。此工作台的 MCP 控制沿用发起授权的调用方。普通本机任务无需这些字段。用 `worker_targets` 和 `target` 可另外选择在目标机启动原生 Worker 的流程。

本地 Codex Worker 的原生会话临时挂载 `ra-peer`。为尚未实现该挂载的 Worker 指定 `peerComputers` 会在派工时返回 `fusion_worker_peer_unsupported`。它可用 `list_peer_computers` 看名称、路线和有效权限。调用 `ra_read` 或 `ra_control` 时把 `computer_id` 放在顶层。Relay 复用已配对的签名直连或带授权的 Hub Peer，并核对当前原生线程和 Attempt。工作结束后撤下工具通道。

- `access: "read"` 只允许发现和读取。`access: "write"` 还要求调用方对同一电脑授予 `write`，而且当前 Peer 路由允许控制。签名直连的目标 Relay 继续核对指纹、`agentControlDevice` 和 `agentWorkspaceRoot`，Hub 路由继续检查 `peer-grant`。每次调用都会复核源端工作项授权与当前配对。
- 读取、创建、哈希补丁、命令、终端、文件传输及普通远端任务控制使用同一 RA MCP 契约。文件传输的源端也须列入任务授权，并满足双端传输校验。`run_command` 与终端的起始目录受目标授权校验，命令仍以目标机宿主账号权限运行。只给确需控制的任务授予写权限。
- 默认模式可在本轮 Worker 会话中直接使用已授权工具。显式 `ask` 保留原生审批，目标机上的原生任务审批继续生效。拒绝、丢失回执及目标机原始终态应分别处理。
- 写入使用稳定的 `client_request_id`。收到 `UNKNOWN` 后，在同一个 `computer_id` 上调用 `ra_read.operation_status`，传原 `action` 和 `client_request_id` 查回执。主控可用 `ra_fusion_read.read_task` 查看 Worker 的 `peerCalls`，或从 `fusion_status(detail=true)` 查看 `peer_calls`，按实际回执验收。

Hub 路线的实机验收覆盖 lihe 本地 Codex Worker 到 sysu 隔离 Relay 的读写、命令及断连后按原键取回回执。部署的实际配对路线见 [当前交接](../../HANDOFF.md)。

### 签名 Peer Worker

在目标 Relay 核对发起机指纹并明确授权工作目录，在源 Relay 登记该 Peer 工作区。向 `fusion_submit` 传 `worker_targets`，将别名映射到已登记的工作区 ID，例如 `{"lab":"<工作区 ID>"}`。主 Agent 派工时为子任务设置 `target: "lab"`，并用目标工作区的相对路径填写 `scope`。目标 Relay 只开放已确认默认模型的 OpenCode Worker，原生运行在目标机。普通 Hub 配对与 Peer 工作区授权分别核验。

`access: "read"` 是默认值。`access: "write"` 的文件编辑仍要通过目标原生单次审批，在 `fusion_status.attention[].paths` 核对请求中的路径，按用户决定选择对应的 `next_call`。目标 Relay 检查请求归属、路径、符号链接与任务范围。Fusion 的远端 Worker 权限规则禁止 shell、外部目录与二次派工。

只读和写入任务完成后，源 Relay 对 `scope` 中最多四个显式路径尝试签名回读。回读证据限于授权工作区内、每个至多 2 KiB 的 UTF-8 文件。主 Agent 可核对片段或 SHA-256，再提交实际验收结论。Git 差异与未列名文件需要另行核对。

链路失联后用 `op=reconcile` 查原 Attempt。丢失提交回执时，先读目标 Relay 的原任务回执。目标也缺原生提交回执时，从原会话核对已登记的消息 ID 与输入摘要，证实后才补回提交身份。证据不足时保留 `UNKNOWN`。

正式状态、最新同题数据及证据路径见 [当前交接](../../HANDOFF.md)。此前自主拆分和两个隔离 Relay 的实测证据保存在 `_shots/fusion-followup-20261209/`，上一版 PWA 签名观察证据位于 `_shots/fusion-observer-20261209/`。
