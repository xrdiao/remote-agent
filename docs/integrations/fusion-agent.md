# Fusion Agent 使用与验收

Fusion 沿用 RA MCP 的 `ra_read` 和 `ra_control`。给出目标和授权项目即可开始。主 Agent 可以直接执行，也可以把独立工作交给多个原生 Worker。

Agent 的常用路径只有三步。提交目标后，直接执行回执的 `next_call` 等待结果。需要续做时，使用原 `work_id` 和新指令。主控自主决定是否拆分，子任务完成后核对实际证据并一次交付。

PWA 的工作台直接展示相同的工作阶段、Worker 结果、阻塞和最终交付。打开和关闭工作台只订阅或释放视图。原生审批需要响应时，Agent 沿 `fusion_status.attention` 的 `next_call` 调用原授权入口。

| 工具 | 动作 | 常用参数 |
| --- | --- | --- |
| `ra_read` | `fusion_status` | 省略参数可发现工作台和主控。传 `run_id` 查看工作台，单独传 `work_id` 即可查看该工作。用 `wait_ms` 等待交付或阻塞，单次最多 20 秒。 |
| `ra_control` | `fusion_submit` | 传 `project_path`、`prompt` 和 `client_request_id`。默认复用匹配的工作台，`session_policy=new` 创建新工作台。 |
| `ra_control` | `fusion_submit` | 传已有 `work_id`、新目标和新请求键，即可续接原工作项及主会话。 |
| `ra_control` | `fusion_update` | 传 `run_id` 和请求键，用 `op` 选择 `stop`、`resume`、`reconcile` 或 `answer`。旧内层字段 `action` 仍可用。 |

回执确认入队，实际结果以 `fusion_status.works[].delivery` 为准。回执丢失时用 `operation_status` 查询原请求键。遇到 `UNKNOWN`，用 `op=reconcile` 核对原生证据。停止后恢复工作台会保留原线程与 Attempt。重新执行需要新的明确指令。

`fusion_status.attention` 会给出待处理交互。问题使用 `next_call`，方案和原生审批使用对应的 `choices[].next_call`。提供真实的用户答复或确认，按 `required_fields` 补全输入即可调用。选项附带绑定、请求和幂等键。用 `detail=true` 查完整执行证据。

## 分工与交付

- `dispatch` 一次接受多个子任务。每项用 `goal` 和 `scope` 给出目标和范围，默认只读。可指定 `workerId` 复用上下文，用 `dependsOn` 等待前置任务通过核对。模型和 effort 默认沿用所选执行器或已有 Worker。
- 最多四项、无依赖的本地只读任务默认在当前派工调用等候，最多 15 秒。其它批次在整批终态后唤醒原主线程。`wake=batch` 可显式结束当前轮次等待批次结果，`wake=each` 可逐项唤醒，`wake=inline` 可显式短等。失败、阻塞和原生审批可提前通知。
- 唤醒消息附实际 Worker 输出、文件变更摘要，以及能安全读取的小型项目文件原始片段。完整记录可用 `ra_fusion_read.read_task` 查询。上层仍需独立判断结果。
- `continue_task` 接受原 `taskId` 和新 `prompt`。已验收结果需要修订时附上 `reason`。同一 Worker 只有上一轮结束后才接续新轮次。
- `deliver` 一次提交工作 `workId`、交付 `summary` 和已核对子任务的 `conclusions`。每项引用实际 `attemptId`，提交独立核对的 `summary`。系统从 Attempt 绑定解析任务 ID。写入子任务结论与交付时使用同一次状态事务。省略最终摘要可先验收依赖任务。主控可用 `ask_user` 等待答复，或用 `cancel_task` 停止单个任务。
- 外部调用者已经知道如何拆分时，可以随 `fusion_submit` 传 `batch.tasks`。每项需要 `goal` 和 `scope`，可另外指定原生执行设置。Fusion 先派发原生 Worker，结果聚合后由主 Agent 做独立核对和交付，省下一次原生规划轮次。
- 已授权签名 Peer 工作区可随 `fusion_submit` 声明为 `worker_targets`，格式为目标别名到工作区 ID 的映射。子任务以 `target` 选择别名，目标 Relay 判定原生模型、席位与访问权限。当前支持现有 OpenCode Peer 执行通道。只读任务在原生终态后通过独立的签名文件回读附上证据。源 Relay 按目标、工作区、任务和原生线程身份匹配状态。状态读取暂时失败时沿原任务有限重查，写入只提交一次。

已授权 Fusion 主线程通过工具级授权运行协作接口。显式 `ask`、原生沙箱和其他工具的审批沿用原有规则。持久工作台和原生历史继续供读取。已有旧协议的原生工作台可以结算在途工作。

## 归档实测

以下耗时记录来自前两轮候选。当前工作流验收以目标、派工、原生结果、核对和持久交付为准。

### lihe 同题实测

同题为两个只读原生 Worker 分别读取 alpha 和 beta，主控独立核对两份小计并交付合计 124。新旧候选均使用 GPT-6.2-Sol medium 主控和 low Worker、默认三席。计时截至持久交付。正式基线从原生发送确认计时，候选从 MCP 提交计时。

| 指标 | 正式基线 `ba0b5e04` | 前一候选 `ee585c26` | 本轮自主拆分 | 本轮调用方提供拆分 |
| --- | ---: | ---: | ---: | ---: |
| 人工审批 | 7 | 0 | 0 | 0 |
| 外部工具调用 | ≥47，PWA | 6，MCP | 5，MCP | 5，MCP |
| 主控 Fusion 读 / 写 | 15 / 7 | 5 / 4 | 0 / 2 | 0 / 1 |
| `control-error` / 纠正 | 1 / 1 | 0 / 0 | 0 / 0 | 0 / 0 |
| 提交至持久交付 | 211.91 s | 53.05 s | 31.64 s | 20.84 s |
| alpha / beta 原生执行 | 5.351 / 5.804 s | 11.043 / 6.863 s | 5.118 / 5.761 s | 5.806 / 5.099 s |
| 执行区间重叠 | 0 s | 6.749 s | 4.842 s | 5.099 s |
| 主控自主核对、交付 124 | 是 | 是 | 是 | 是 |
| 主会话续接 | 单轮完成 | 同一线程被结果唤醒 | 同一线程聚合唤醒，续用原工作项和 alpha 线程 | 同一工作台主线程仅需一个核对轮次 |

自主拆分保留 11.25 秒原生规划轮次。调用方已给出拆分时，两个 Worker 结束后 2.46 秒进入核对轮次，真实交付在 20.84 秒入账，客户端在 20.85 秒读回。另一轮得到 24.01 秒，并从原生线程读回成功的 `deliver`。自主拆分另跑得 37.88 秒，首轮额外做一次模型查询。

同一工作项第二轮复用原 alpha 任务和线程，核对最大值 23，仍交付合计 124。实测还包括通过 `next_call` 放行一次明确的原生审批、旧 `action` 字段取消和恢复、缺失文件及用户答复、丢失原生确认后用原 Attempt 恢复，以及普通 RA MCP 与 PWA 从同一真实 Codex 线程读回结果。

证据位于 `_shots/fusion-fast-20261209/`。同题记录使用 `same-work-native`、`confirmed-caller-batch-medium` 和 `caller-batch-medium`，原生线程调用清单为 `native-tool-counts.json`。前一候选的记录保留在 `_shots/fusion-agent-20261209/`。

## 自主拆分与跨节点复验

纯目标提交使用原始 alpha/beta 输入，只约定两个原生 Worker、只读、并行和主控独立核对。MCP 请求未提供 `batch.tasks`、Worker 子目标或唤醒参数。Fusion 把可选 effort 注入主控上下文，主控直接派工。两名 Worker 的并行结果和独立读取的文件片段直接随派工调用返回，主控在同一原生轮次交付。

| 路径 | 主控 / Worker effort | 提交至持久交付 | 外部调用 | 主控管理读 / 写 |
| --- | --- | ---: | ---: | ---: |
| `fd57df75` 同一纯目标 | medium / low | 31.121 s | 5 | 0 / 2 |
| 本轮最终代码 | low / low | 25.410、29.507 s | 各 5 | 各 0 / 2 |
| 本轮最终代码，同配置 effort 对照 | medium / low | 26.836、28.083、28.375 s | 各 5 | 各 0 / 2 |

25.410 秒这一轮的 Worker 执行分别为 6.022 和 4.968 秒，重叠 4.968 秒。初版修改的 medium 实测曾达到 25.613 秒，也出现 37.983 秒。26.53 秒目标按真实样本验收，主控推理时延仍有波动。

lihe 的两个隔离 Relay 使用独立身份、数据目录和工作区。目标 OpenCode 1.18.34 使用真实 Big Pickle 运行。源节点的同名文件小计为 73，远端文件是 7、31、48。远端原生线程 `ses_da704b0c8ffebQVkpA6tEYZ1I0` 只读目标文件并报告 86，源主控从授权 Peer 单独回读该文件，复算后在原线程交付 86。原生历史保存了唯一用户消息、成功的 read 和正常结束的最终消息。该案例持久交付耗时 26.996 秒。

进阶验证的原始材料位于 `_shots/fusion-followup-20261209/`。`optimized-final-low-1/` 包含纯目标提交和交付。`peer-delivery-native/` 包含源 MCP 轨迹、目标原生历史与最终交付。所有 Peer 验收均在 lihe 的隔离 Relay，正式服务进程与其他物理节点未参与。
