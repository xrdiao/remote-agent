# RA 的任务编排与隔离验收

本轮只在 lihe 的 dev 开发。参考 [stablyai/orca](https://github.com/stablyai/orca) 的派发、消息和决策分离，以及 [weill-labs/orca](https://github.com/weill-labs/orca) 的卡住检测和串行合入。沿用 RA 任务、Fusion 工作项与 Attempt，不另建任务系统。

## 调用入口

公开协议由 `ra_read` 和 `ra_control` 两个工具承载。在候选 Relay 调用下列对象。经 Hub 操作时把执行节点的 `target` 与 `action` 并列。查看完整字段可传 `{"action":"describe","params":{"action":"mail_send","detail":true}}`。下表每个动作都可换进同一查询，完整原始返回保存在 `_shots/orca-1213/{hub,relay}-describe.json`。占位 ID 要换成回执中的实际值。

| 工具 | 动作 | params 示例 |
| --- | --- | --- |
| ra_control | mail_send | `{"to":"task:<id>","kind":"question","body":"哪一项检查失败？","client_request_id":"q-1"}` |
| ra_read | mail_wait | `{"wait_ms":25000}` |
| ra_read | mail_peek | `{}` |
| ra_control | mail_read | `{"client_request_id":"read-1"}` |
| ra_control | mail_ack | `{"message_id":"<id>","client_request_id":"ack-1"}` |
| ra_read | mail_status | `{"write_action":"mail_send","client_request_id":"q-1"}` |
| ra_control | worker_result | `{"task_id":"<id>","dispatch_id":"<id>","status":"succeeded","summary":"复核完成，发现一处差异","client_request_id":"done-1"}` |
| ra_control | task_abandon | `{"task_id":"<id>","dispatch_id":"<id>","client_request_id":"release-1"}` |
| ra_control | lease_file | `{"project_path":"<root>","path":"README.md","ttl_ms":120000,"client_request_id":"lease-1"}` |
| ra_control | release_file | `{"project_path":"<root>","path":"README.md","lease_id":"<id>","client_request_id":"unlock-1"}` |
| ra_control | gate_create | `{"work_id":"<id>","question":"验证范围？","options":["快测","全量"],"client_request_id":"gate-1"}` |
| ra_read | gate_status | `{"gate_id":"<id>"}` |
| ra_control | gate_resolve | `{"gate_id":"<id>","answer":"全量","client_request_id":"answer-1"}` |

### 邮箱和唤醒

- 外部调用方的默认邮箱随原 OAuth 主体和节点授权确定。无需自报 app、电脑或发件人。旧 Hub 的 `register_agent` 保留给自定义的通信身份。对任务和受管会话使用 `task:<id>`、`session:<thread_id>` 或 `dispatch:<attempt_id>`，由 Core 根据现有绑定解析。不要拿 Hub 的 ras1 路由字符串当作原生线程 ID。
- `work:<id>` 发给本工作项其余可达成员。Hub 支持 `node:<alias>@idle`，直连 Relay 使用本机 computer_id。空闲枚举只涵盖内核能核实归属和空闲状态的受管会话。广播按各收件人的消息分别消费。回复可以省略 to，传 `reply_to_message_id`。
- `delivered_at` 表示已入收件箱。`mail_read` 按最早未读顺序取一封并写 read_at。查看用 `mail_peek` 或 `peek:true`。`mail_ack` 写明收件方的显式确认 ack_at，同时确认读取。业务是否完成仍看派发结果。等待不消费，沿用原节点和 next_call，超时可返回 unchanged。每次新消费都用新请求键，重取原回执用原键。
- note、progress、heartbeat 只记录。question、result、escalation 请求唤醒。原生忙时延至下轮，注入指向信箱的短提示。Fusion 已结束的 Worker 保留通知，不能通过一封消息自动再派它执行。外部宿主可一直用 mail_wait。
- 回调标记 true 表示验证了 webhook，false 表示该订阅是 pull，unknown 表示只提供申请参数、宿主接受情况未知。另见 callback_reason。建议订阅不会证明 Work 已醒。轮询可查 fusion_status、feedback 原 operation_status 或 pull_events。

### 派发与决策

dispatch_id 唯一标识一次执行，失败也只上报一次。完成但发现问题报 succeeded 并在正文说明。只有未完成才报 failed。对已证实退出而未上报的执行，Core 发一次兜底结果。普通任务的 state 记录这次执行，worker_native_state 保留原生证据，worker_task_status 描述同一目标在重派链上的状态。前两次连续失败是 retryable，第三次为 failed。重派须显式发起。原生确认取消与未确认的审批写入各自保留原证据。

停止无法确认时是 stop_unknown。沿原请求键或 operation_id 查回，不能自动重发。明确 task_abandon 才释放未确认派发的席位，保留 UNKNOWN 和放弃时间。此操作不证明后台进程已停。Fusion 通过 run_id 指定对应运行。

gate 挂起新的派发或继续动作，已启动的原生进程需协作等待。仅 requires_human 会升级给人。首个答案生效，异答复拒绝。协调方可附理由拒绝原生权限，仅在用户明确授权时可批准。详见 [决策门](decision-gates.md) 与 [健康配置](../integrations/worker-health.md)。

### 隔离与合入

`submit_task` 示例为 `{"app":"codex","project_path":"<root>","prompt":"修改并提交约定的文件","isolation":"worktree","base":"<commit>","target_branch":"dev","client_request_id":"dev-1"}`。默认 current。隔离新建会话，clone 使用完整副本。Fusion 的 tasks 条目接受同名字段，目标为具有项目根写权限的 Core 路由。操作在执行节点完成。

要求 worker 留下已提交且干净的工作区。原生终态和显式报告均成功后才可进入队列。Core 串行 rebase，执行项目检查，确认目标未变化后快进并清理。ra-dev 的检查是 npm run check。冲突、检查失败保留失败现场和输出邮件，不能当作合入成功。中断未证实的合入保持 UNKNOWN。共享文件租约用于协作，save_file / patch_file 仍须 expected_sha256。

### 旧入口

被退役的公开动作返回 status=retired、replacement、hint 和只读的 next_call，不隐式执行替代写入。未知名字仍按参数错误处理。原操作可用 operation_status 查回。

## 通用 CLI Agent 评估

建议定位为受限能力的后台驱动。只有确实缺少原生 API 或 ACP 的软件才使用。本轮没有实现和注册新驱动。

- 在驱动目录用 manifest 声明可执行入口、允许的参数、平台和传输，用 binding 接入已有注册表。复用终端的 PTY 和输出分块能力。调用方选择已配置的 app，不能通过 prompt 指定新的启动命令。
- 驱动只负责启动、向指定会话写入一条消息、读带游标的输出和观察进程退出。Core 绑定 task、dispatch、席位、会话、工作区授权和请求键。写入有明确确认前保留 UNKNOWN。重启后无法证明进程身份时只返回最后证据，交给协调方决策。
- list_app_capabilities 的设计示例为 `{"transport":"cli","launch":true,"inject":true,"exit_observation":true,"terminal_output":true,"native_approval":false,"turn_identity":false,"worker_report":false,"structured_history":false,"resume":false}`。具体命名需映射既有 operations 字段。无终态上报通道时不宣称可承担要求显式上报的派发。退出码、空闲提示符和屏幕文字都不能代替任务结果。
- 估算 Linux 首版 4–6 人日，其中注册和能力投影约 1 日，PTY 和输出游标约 1–2 日，退出与重启恢复约 1 日，集成验收约 1–2 日。另预留 2–3 人日验证 Windows ConPTY、换行、信号与进程树。主要不确定性是交互式程序对多行输入及退出的确认。未计入产品特有的审批、登录和深度协议。

## 隔离验收与范围

原始文件相对 lihe 的 `/home/lihe/atest/ra-dev/_shots/orca-1213/`。节点上的正式 Relay、Hub 和接收器未切换。

| 场景 | 观察结果 | 原始记录 |
| --- | --- | --- |
| 不注册收信 | 外部 MCP 直接发送 question。真实 Codex 空闲时被唤醒并回复，wait 在约 8.7 秒返回。忙时下一轮送达，空等约 25 秒返回 unchanged | A/native-final2.jsonl、A/accepted-idle-evidence.json、A/accepted-idle-codex.jsonl、A/native-busy2.jsonl、A/accepted-busy-evidence.json |
| 组地址 | Fusion 同工作项过滤、排除发件人，节点空闲会话和 Hub 别名解析 | F/contract.log、F/groups.log、F/regression.log |
| 无动态工具 | 用原生确认的轮次输出末行显式上报，查回原回执。短期邮箱端点由夹具验证，真实原生沙箱拒绝连接本地 socket | A/fallback/final.jsonl、A/fallback/native-terminal-summary.json、A/fallback/test.log |
| Fusion 两个真实 Worker | 一个显式成功，另一个在执行中强制停止原生轮次，确认结束后 Core 兜底 failed。没有杀掉整个宿主。主控对失败任务显式续派一次，新 Attempt 成功 | B/live-native-final-retry.jsonl、B/live-native-final-retry-core.json |
| 本机 Fusion 隔离 | 两个真实 Codex Worker 分别在 worktree 和 clone 写文件并提交。首轮 clone 缺少仓库级提交身份，确认失败。修复后用新仓库从 be20e20 顺序合入 6571c8c 和 ef4a074，校验两个文件和两条回执。原失败未重发 | B/local-iso/integration.jsonl、B/local-iso/changed.jsonl |
| Git 合入 | 三个真实 Codex 工作树从同一基线开始。两项先后通过 npm run check，第三项在 alpha.txt 冲突，失败输出入邮箱。核对目标分支及回查原回执。另测完整 clone | C/worktrees/verified.json、C/worktrees/wire.jsonl、C/worktrees/cleanup.json、C/native/verified.json |
| Feedback | 隔离 dev 快照上的两个批次分别建工作树，检查并快进。使用真实 Feedback 协调器、Core、Git 和项目检查，Worker 传输用测试夹具。外部 Work 领取批次时需使用 task_submission 才进入该链路 | feedbackdone.log |
| 决策 | 协调方首答有效，异答 answer_conflict。人工 gate 在配对 PWA 展示，经用户授权代录「继续」，原任务恢复派发。之后 Devin 认证失败。微信只验证通知路由，未实投 | D/pwa-c.json、D/gate-human.png、D/display.json、D/pwa-b.json、D/gates.tap |
| 卡在审批 | 隔离 MCP 和 Core 配合模拟审批驱动，先 nudge 再 escalation。停止未证实，放弃后席位从 1 到 0，原派发仍为 UNKNOWN。按请求键和操作 ID 回查 | E/acceptance-5.json、E/acceptance-5.tap |
| 旧 UNKNOWN | 只读核对可见的 lihe c84de399 和 rong e5f17fdf，两条用原 ID 和合成授权、路径及操作 ID 离线回放。正式端无本次新动作，线上记录未变 | unknown.mjs、unknown.jsonl |

没有动态工具时，服从本次派发提供的 `RA_WORKER_RESULT` 末行格式，使用本次 task_id、dispatch_id、稳定的 client_request_id、status 和可选 summary。只有 Core 核实轮次完成且字段匹配才记为 native_report。普通任务的临时邮箱凭据最长十分钟，需原生环境允许访问本机端点。本机 Fusion 的非实时驱动经轮次输出汇报，消息随续接输入到达。本机隔离 Fusion 通过普通 Core 执行池提交。跨机验证使用隔离的独立 Relay 和签名 Hub，未在其他正式节点部署候选。

验证索引见 check-done.log、rust-done.log、contract-verify.log、regression-full.log、fusionverify.log、describe-final.log 和 errors.json。完整回归后对本机非实时派发及隔离提示及 clone 提交身份的修改重跑了受影响套件。开发工作树包含开工时的 Feedback、PWA 和微信等改动。独立提交排除了这些改动。单独从旧 HEAD 提取时，三处私有导入依赖 Feedback 72235207 的在途修复，见 stand-head.log 和 stand-real.log。共享 HANDOFF 的两段更新单独保留为 handoff.patch，以免带入他人的整份交接改版。
