# Hub 会话寻址与反馈进度

反馈 `5554588b-50bd-47af-a631-74a6206a7949` 和 `49f37efc-6087-4c84-90ea-5b929d238c0c` 来自固定 Work 的 `b53daa9e8528`，分别对应会话地址和反馈回执投影。两项共用候选制品。原跨机传输修复已随该运行版本上线，原操作 `31a0bbcc-5142-42d4-97f2-232225933b2c` 从固定 Hub 读回 COMPLETED，12,299,044 字节与制品 SHA-256 匹配。该操作是本轮运行版本的背景证据。

## 会话地址与客户端发现

固定 Work 的 `describe(send_message)` 返回原生地址字段。候选为 `list_sessions` 的可寻址会话生成稳定 `session_id`，由现有节点和原生会话地址得出。它可用于 `send_message`、`read_session` 与 `submit_task`，Hub 根据 ID 选择节点，Relay 沿原路径验证工作区、会话和授权。原生地址、默认复用及请求回执继续适用。隔离 HTTPS OAuth Hub 的双 Relay 测试通过同一 ID 读取会话、直发以及在同一原生线程开始受跟踪轮次，并验证了显式目标冲突、混用地址和同键恢复。原生对接使用 OpenCode 测试夹具。

异步交互沿用原操作与任务结果、事件拉取、独立 ACK 和已有订阅唤醒。固定 Work 上已有传输条件等待和反馈结果返回证据（`_shots/feedback-batch-transfer-work/work-receipts.jsonl` 与 `_shots/self-adaptation/work-results.jsonl`）。本轮反馈未提供结果漏投或唤醒丢失的事件 ID，沿用 25 秒窗口。

线上 `describe(feedback)` 返回现有目录和指纹。调用者报告的外层 action 枚举拒绝发生在客户端，插件刷新后恢复。RA 的 `tools/list` 与 `describe` 使用当前目录，宿主旧枚举在请求抵达前参与校验。候选将会话 ID 用法放入现有工具说明和动作示例，保留外层动作枚举；宿主何时刷新工具清单由客户端控制。

## 反馈处理状态

固定 Hub 按原反馈 ID 读到 SUCCEEDED，结果有 `maintainer_configured` 和 `feedback.resolved`，缺少处理进度。候选在提交、原键重查和 `operation_status` 中投影现有报告与维护批次记录，区分凑批、达到阈值、等待前批、派发、已绑定维护任务和已解决。回执显示待处理数、当前配置的触发条数、最长等待和截止时间。现有结果事件仍沿原反馈 ID 提取。默认触发点为 5 条或最早反馈等满 24 小时。批处理回归覆盖首次提交、进入维护、等待前批、完成以及重启后按原提交时间触发。

固定 Hub 的只读证据在 `_shots/feedback-session-batch/live-evidence.json`。候选运行指纹 `f88ef981792d1d14cf70fc2fe890ba74e60a8a52cc2497cd42bfd7fb090865dc`，项目源码指纹 `7529166a6c5ae092e491d9fff22d733a480ce89f986f3a6d160d28b274249389`。候选在 `_shots/feedback-session-batch/candidate-session-feedback.tgz`，包含当前 dev 上已有的改动，校验值见同目录 `SHA256SUMS`。本轮候选尚未正式发布。

最终代码静态检查通过，冻结包使用随包 Core 完成 714 项回归，0 失败。全量包括 HTTPS Hub 传输与会话回归 27 项、MCP 契约 12 项、批处理 2 项。交付归档更新了交接和验证说明，运行清单、二进制和测试文件与通过全量回归的归档逐字节一致。见 `_shots/feedback-session-batch/frozen-final-regression.log`、`final-*.tap` 和 `delivery-equivalence.txt`。
