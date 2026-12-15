# AF627 Task 与 Fusion 生命周期

在 dev 基线 `ac186a39` 上开发并隔离验收。变更涉及 Core 任务台账、Codex 任务观察、Fusion Worker 和对应状态投影。

## 行为

- **原生完成且缺 Worker 回执**。普通非隔离任务保存原生 `COMPLETED`、原输出及 `worker_task_status=awaiting_review`。原有 fallback 回执仍可查，状态投影提供 `result_evidence=worker_report_missing` 和输出核验入口。同类历史 `FAILED` 记录保留原台账，通过已有核验入口读取输出，Core 拒绝把它当作失败任务重试。原生明确失败时，即使 Worker 先报成功，任务仍为 `FAILED`。
- **Fusion 结果复核**。已核对原生完成且有输出的非隔离 Worker 可进入 `awaiting_review`，主控仍须登记验收。隔离 Git 交付沿用显式 Worker 报告与合入要求。原生完成且缺报告时重置连续失败计数。
- **结果提取**。Codex 按对应用户消息及轮次选取助手回复，接续消息之后的回复不会归入原任务。超过 16,000 字符的 Codex Task 输出保留受限预览及真实末行 Worker marker。输出读回版本也覆盖生命周期和结果证据变化。
- **续接与恢复**。Core 在续接时核对原任务的会话绑定，拒绝显式异会话或未确认的原任务。Fusion 沿原提交请求键与 task ID 恢复，校验已知线程、消息和轮次。远端状态已终结而输出暂缺时，继续从原 task 取回输出，保留原生终态证据和观察可用性。
- **取消**。Fusion 重启后需要先核对仍活跃的目标任务，再沿该 Attempt 的取消请求键处理。Core 将中断回执与原生取消终态分开，应用终态证据前核对轮次。确认终态后清除旧停止等待和超时文案。Codex 冷读到缺结束时间的 `interrupted` 时保留未确认语义。

## 隔离验收

| 状态 | 范围 | 证据 |
| --- | --- | --- |
| PASS | 新增 2 项独立 Core 契约测试。使用真实 Rust Core 子进程、SQLite 和 stdio，模拟原生驱动回复。两项均实际 SIGKILL 后启动新进程，验证原键取回、缺报告结果、同会话续接、错误轮次拒绝、停止只发送一次以及确证后释放席位。 | [Core 契约日志](../../_shots/af627/life-validation/new-core.log) |
| PASS | 新增 6 项独立离线回归。覆盖远端运行观测及输出读取两次断连、UNKNOWN 查账、取消身份、Codex 长输出、读回版本及 Fusion 待验收状态。 | [生命周期回归日志](../../_shots/af627/life-validation/new-regression.log) |
| PASS | 既有 Fusion、Codex 和 MCP 状态回归 99 项，Rust 单元 22 项。既有 stdio 排队 1 项、stdio 恢复 2 项和 Fusion Mail 契约 1 项通过。 | [证据目录](../../_shots/af627/life-validation/) |
| PASS | 语法、导入、协议、应用壳、驱动架构和 Core 边界检查。 | [静态检查日志](../../_shots/af627/life-validation/check.log) |
| BLOCKED | 标准测试启动器的 Node 同步子进程收集及 HTTP、Unix socket 监听在沙箱返回 `EPERM`。可在 stdio 运行的用例已重跑。 | [启动器日志](../../_shots/af627/life-validation/core-contract.log)、[HTTP 样例](../../_shots/af627/life-validation/rust-mcp.tap)、[socket 样例](../../_shots/af627/life-validation/rust-recovery.tap) |

本次验证采用 fixture 原生回复，未做已登录原生客户端、跨机链路、完整 Relay 进程重启或小时级持续运行实测。普通 Worker fallback 邮箱凭据的既有 10 分钟有效期及 Relay 监听端点重建未纳入本次变更。其他原生驱动的长输出截断和文本提取沿用各驱动的行为。正式服务未加载此候选。
