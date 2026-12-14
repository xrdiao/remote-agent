# 阶段 B3 · 独立 Task 账本与统一席位

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](../refactor/core-unify.md) 与 [驱动接入](../refactor/adding-an-app.md)。

> 历史阶段记录。当前运行边界见 [Core 统一](../refactor/core-unify.md) 和 [内核契约](../refactor/kernel-contract.md)。

候选分支为 `refactor/kernel-phase-b3`，基于 B2 灰度交接 `1f59358e`。首版已在 lihe 隔离环境验证。lihe、NUC 正式均保留 B3。灰度和回退见 [B3 正式灰度](kernel-phase-b3-formal-gray.md)，手机 Web 和第二台机器验收见 [B3 收尾](kernel-phase-b3-closeout.md)。首版产品 SHA-256 为 `87b626aaf58a55ad92d290d7518b1ab7abe5bd7aca0b6953931e7f1bceea06bd`。

## 第一块 · Task 账本

Task、关联 Operation 和请求键迁移到 `~/.agent-remote/kernel-ledger-v1/<storage_generation>/` 下的三个目录。内核是该组对象的唯一写者。原 Task ID、`client_request_id` 绑定、摘要、`archive-unknown-v1`、原生派发围栏、outbox 和投递状态保持可读。非 Task 操作的回执继续使用原存储。relay 根据代次刷新本机只读索引，内核不可用时提供最后快照和既有重试语义。

两个进程加载 B3 候选且仍以 B2 写权运行时，按顺序执行：

1. `node cli/kernel-cutover.mjs store-pause` 暂停新建。新建收到 `kernel_unavailable` 和 `retry=same_request`。等待旧任务及其在途审批、取消和原生排队结束。
2. `node cli/kernel-cutover.mjs store-activate` 暂停该组对象写入，独立复制旧数据，复读核对记录及源数据，发布新存储代次与 `storage_cutover_at`。如果有在途工作，命令报错，系统回到仅暂停新建，可继续等它完成。只有新的指针发布后才恢复创建。旧文件此时还是迁移前的内容。
3. `node cli/kernel-cutover.mjs status` 核对新代次。也可在激活前用 `store-resume` 取消迁移并恢复 B2 新建。

回退时保留 B3 内核运行，执行 `rollback-pause` 暂停新建并排空，再执行 `rollback`。内核导出完整对象组并记录 SHA-256，依据迁移时保存的旧账本修订校验合并目标，写回旧格式并复读，再恢复 relay 写权。发现记录缺失或目标变化时保持写入冻结，修复来源后可重新执行 `rollback`。核对 `status` 为 `relay`、合并计数与原记录读回后再切换代码。旧的批量 UNKNOWN 归档命令在 B3 存储激活或写入冻结期间会拒绝改写退役目录。

lihe 正式账本的私有副本导入了 486 条 Task、671 条 Task Operation、635 个请求键，合并回退后计数一致，旧格式回执及请求键均逐条读回。历史 `RUNNING` 回执有的已经带结算时间，原样保留。故障后仍为 `STARTED` 的回执要有同一设备、同一操作的可核验终态证据才允许回退。合并保留原回执和派发围栏，原请求读回终态。

## 第二块 · 容量与排队

独立账本启用后，内核通过 `capacity_report` 接收 relay 的原生占用和各来源队首，再用 `dispatch_claim` 对共享限额做最终判定。MCP Task、Fusion 本机队列、Claude 与共用 ACP 队列、Peer 原生作业使用同一仲裁。已有本地启动和原生客户端侧的活动由 relay 观察，按原生会话身份去重并计入占用。各入口的 Driver、授权、原生回执和业务存储保持原归属。

内核先预留、再接受带该预留的持久 Task 启动。内核重启会废弃旧预留，已存的任务状态、原生身份和派发围栏用于恢复。其他受控队列在 relay 同步登记执行意图后归还临时预留，后续容量由该来源的实际占用计算。来源报告过期或不完整时暂停新的席位申请，先按原路径恢复观察。影子对比在内核响应前后各采一次 relay 数据，配对稳定快照再判断差异，持续变动的采样独立记为 `shadow_snapshot_unstable`。

## 隔离验证

- 容量 3。旧 relay 和 B2 内核各有 1 个任务跨迁移暂停完成。B3 下三条运行、第四条排队，释放一个席位后自动补位。活跃快照 20 条、终了快照 23 条，均零差异。7 次原生提交对应 7 个不同的原生消息 ID。MCP 从订阅时刻收到 5 条唯一完成事件。
- 排队中 SIGKILL 到 `hello` 为 1.318 秒，派发后 SIGKILL 到 `hello` 为 1.184 秒。派发后沿原请求查到了完成结果。回退后分别读回 7 条 Task、7 条 Operation 和 7 个请求键。
- 基线同口径复测使用独立 HOME、loopback、systemd 用户单元、OpenCode 协议夹具和真实 HTTP MCP 调用。5 个旧任务完成后迁移，30 个新任务压测，另有 2 个恢复探针。37 次原生提交和 37 条完成事件均唯一。活跃 30 席、终了 0 席，107 与 113 条记录的快照均零差异。回退验证 Task、Operation、请求键各 37 条，数量和原请求身份一致。
- 离线回归 859 项通过、0 失败，六项静态检查通过。签名 PWA WebSocket 收到一次带稳定 ID 的 OpenCode 完成事件，原生提交一次。
- 正式账户仅被读取，隔离演练前后正式 lihe relay 的 PID、启动代次和重启次数一致。真实驱动的 B3 运行留待单机灰度验证。

| 指标 | 实测 | B2 阈值 |
| --- | ---: | ---: |
| 两进程合计空闲 RSS，3 次取最大值 | 267,156 KiB | ≤ 276,000 KiB |
| SIGKILL 到 `hello` | 1.321 s | ≤ 2 s |
| SIGKILL 到认证写入成功 | 1.507 s | ≤ 3 s |
| `submit_task` 到 ACK，30 次 P95 | 264.572 ms | ≤ 320 ms |
| `list_tasks`，100 次 P95 | 3.158 ms | ≤ 5 ms |

原始结果在 `_shots/kernel-phase-b3/`。关键文件包括 `dry-production-rollback.log`、`integration-results.json`、`measure-results.json`、`measure-shadow-diff.json`、`ws-smoke.log`、`final-static.log` 和 `regression.log`。
