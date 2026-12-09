# Fusion Agent 使用与验收

沿用 RA MCP 的 ra_read 和 ra_control。调用方给出目标、授权项目和约束，Fusion 维护主会话、Worker、任务记录和回执。

| 工具 | 动作 | 常用参数 |
| --- | --- | --- |
| ra_read | fusion_status | 省略参数可发现工作台和原生主控。传 run_id 读工作台，传 work_id 聚焦工作项，detail=true 读取原生证据与待处理交互。 |
| ra_control | fusion_submit | 传 project_path、prompt、client_request_id。默认复用匹配的工作台。session_policy=new 创建新工作台。 |
| ra_control | fusion_submit | 传 run_id、work_id、新 prompt 和新 client_request_id，续接原工作项和原主会话。 |
| ra_control | fusion_update | 传 run_id 和稳定 client_request_id。action 选择 stop、resume、reconcile 或 answer。 |

提交回执记录已入队的 Attempt。用 fusion_status 读取实际交付，传 work_id 和 wait_ms 可等待交付、待处理交互或阻塞，单次最多 20 秒。回执丢失时通过 operation_status 查询原 action 和 client_request_id。遇到 UNKNOWN 时用 reconcile 核对原生证据。stop 和 resume 修改执行意图，已停止的 Attempt 不自动重派。

用 detail=true 取得 question_id 或 plan_id。answer 可带 text 回答问题，带 decision 处理方案。原生审批需要相同的 attempt_id 和 native_action。Codex 块使用 kind=codexRequest、id、bindingId、n 和 fields，选择和字段来自该原生请求。

主 Agent 可以自行完成目标，也可一次 dispatch 多个独立任务。每项提供 goal、scope 和 acceptance。默认只读，dependsOn 声明需要先验收的前置任务，workerId 可指定复用的 Worker。省略的执行设置沿用原 Worker 或主控的原生候选，系统保留实际来源。显式数字预算仍需相应单位的成本证据。

Worker 结果回传后可唤醒原主会话，并带上输出摘要。用 ra_fusion_read 读取完整证据，review 提供 taskId、verdict 和实际核对的 summary。用 continue_task 传 taskId 和 prompt，在原任务及 Worker 上追加。完成后用 finish 提交 workId 和 summary，系统在原生轮次结束并通过必要验收检查后登记交付。

MCP 创建的工作台受原项目和现有持久授权约束。其 Codex 主会话在 approve_for_me 模式为该线程的两个 Fusion 工具设置工具级授权。显式 ask 继续呈现原生审批。沙箱、通用审批策略和其他工具继续由各自的原生权限控制。现有 PWA 工作台仍可使用。参见 [Codex MCP 工具审批配置](https://learn.chatgpt.com/docs/config-file/config-reference)。

## lihe 验收

基线为 ba0b5e04 的 fusion-oce-smoke-20261209。同题验收使用相同输入文件和模型，主控 GPT-6.2-Sol medium，两个 Worker 均为 low。基线从原生发送确认计时，候选从 MCP 提交计时，时钟终点是已登记交付。候选客户端首次读到交付耗时 53.08 秒。

| 指标 | 基线 | 候选 |
| --- | ---: | ---: |
| 人工流程依赖的原生审批 | 7 次，由外部脚本逐次应答 | 0 次 |
| 外部工具调用 | 至少 47 个 PWA WebSocket 业务调用 | 6 次 RA MCP |
| 主控 Fusion 工具调用 | 22 次，其中 7 次控制调用 | 9 次，其中 4 次控制调用 |
| control-error 和纠正 | 1 次，wait 时已有待审结果，后续改为读取和验收 | 0 次 |
| 提交至持久交付 | 211.91 秒 | 53.05 秒 |
| alpha / beta 原生执行 | 5.351 / 5.804 秒 | 11.043 / 6.863 秒 |
| Worker 原生执行区间重叠 | 0 秒 | 6.749 秒 |
| 主控验收和交付 | 两项验收，合计 124 | 结束首轮，结果唤醒原会话，验证两项并交付 124 |

基线外部调用按探针初始化、可见轮询、结果审计和审批操作推得下界。原生工具调用总数来自同一主线程的 thread/read 记录。候选使用隔离 Relay 的真实 MCP 接口、真实 Codex App Server 和独立临时工作区。

基线两项任务同批入队，且都无前置依赖。beta 在 alpha 终态后 14 ms 才获准准备，79 ms 后建立绑定。旧 Fusion 队列按项目折叠候选，调度遍历与共享席位仲裁分别排序。两者不一致时，准备就绪的任务会被拒绝至下一次唤醒。主控、Worker 和普通任务仍按应用共享设备席位。基线未留当时的共享席位快照，无法从归档中确认该次等待是席位用尽还是队首等待。候选让队列遍历与准入共用顺序，依赖与已有 Worker 的互斥按任务判断，并按需保留候选入队时的容量拒绝证据。验收保持默认三席。

另外完成以下场景。

- 相同请求键重放返回原操作和 Attempt。原工作项、原主线程以及 alpha Worker 的原线程经过第二轮复核，alpha 最大值 23，合计仍为 124。
- 显式 ask 触发真实原生审批。使用精确请求和 Binding 通过 MCP 放行一次。取消读到真实原生停止，恢复同一线程且没有重派。
- 隔离接收链路丢弃真实 turn/start 回执，落盘 UNKNOWN。重放原请求没有第二个 native start，原生证据核对恢复到原轮次的停止终态，无交付。
- 文件缺失时 Worker 如实报告失败，工作项等待用户，未登记交付。MCP 用户答复随后唤醒原主线程。
- 普通 submit_task、get_task、read_session 和 PWA attach/chat 从同一真实原生线程读回 FUSION_QA_ORDINARY_OK。补齐了仅启用 Codex 时总览错误查找禁用驱动的问题。
- 跨设备路由覆盖接口回归。实际使用和故障注入均在 lihe。

原始材料在候选树的 _shots/fusion-agent-20261209/。matched-medium/final.json 和 mcp.jsonl 是同题验收，native-tool-counts.json 是基线及候选原生工具计数，live-final/iteration.json 是第二轮，native-approval-answered/、native-unknown-v2/、failed-work-and-answer/ 和 ordinary-mcp-pwa-v3/ 分别记录异常、回执和入口复验。
