# 阶段 B2 · Task 写权移交与隔离验收（2026-12-07，lihe）

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](../refactor/core-unify.md) 与 [驱动接入](../refactor/adding-an-app.md)。

> 历史阶段记录。当前运行边界见 [Core 统一](../refactor/core-unify.md) 和 [内核契约](../refactor/kernel-contract.md)。

候选 `refactor/kernel-phase-b2` 起点为 B1 `84f5aa9e`。B2 在同一套可读旧格式目录上按对象分配写权，旧记录缺少 `owner` 时归 relay。新 Task 的创建 Operation、请求键和后续 Task 操作与原生回报均由内核持久化。一次 retry 若产生新 Task，按新建门控选择这个新对象的 owner。原 Task 保持归属。

## 切换与回退

- 通过本机 Unix socket 操作。启动内核后用 `npm run kernel_cutover -- status` 读取门控状态。 `cutover` 执行 pause → activate，两步也可单独调用。暂停发生在分配请求键之前，新建返回 `kernel_unavailable` 和 `retry=same_request`。激活持久化 `cutover_at` 和本代次 `boot_generation`。已有稳定请求键按原归属恢复。在暂停与内核故障期间，relay 名下对象继续走原路径。
- relay 负责入口授权、原生 Driver 连接与执行证据收集。内核校验所有者、前一版本、不可变标识与 Task 状态迁移，再持久化。原生回报通过 `driver_report` 提交。对原生副作用前的操作身份与创建、发送围栏先落盘。前后两边都拒绝越权写并记录诊断。公开 MCP 继续使用 v3 投影。内核不可用时，已提交的兼容记录提供最后一份读取快照，同时标明 `kernel_available:false`。
- 内核派发前携带其在途记录，从独立本机 IPC 回调 relay 取得席位判断。容量限额、按会话去重、队列顺序和派发前复查都用现有 relay 实现。 `event_read` 输出带稳定 ID 的持久 outbox 事件，relay 去重后交给既有订阅和 Webhook，并通过同设备的既有 `sessionLibrary` WebSocket 投影刷新 PWA。该帧附带精简 Task 事件和稳定 ID，现有 PWA 沿已有刷新路径消费。
- `rollback` 先暂停内核新建，等待仍活跃的内核任务结束，并核验 Task、Operation、请求键的关联完整性。导出到 RA 数据目录的 `kernel-rollback-v1/`。合并核验通过后转换导出记录的 owner，保留原 ID、请求绑定、原生围栏和 outbox。逐记录校验后才开放 relay 新建。检测到孤立请求键、版本差异或导出损坏时保留门控，阻止自动补派。
- relay 默认每 60 s 运行一次影子库存与占用对比，报告写入 RA 数据目录的 `kernel-shadow-diff.json`。同一差异指纹只发一次诊断事件。持续验证覆盖双方可见的 Task、Operation、请求键、owner、状态和 Task 占用。测试将周期设为 1 s 以采集运行中的样本。MCP 的既有事件订阅仍单独维护。

## 隔离结果

在独立临时 HOME、loopback relay 和 systemd 用户单元下复用阶段 A/B1 的 OpenCode HTTP/SSE 夹具，加上可控制的原生完成和 SIGKILL 注入。正式 relay PID、InvocationID 与 NRestarts 验收前后一致。隔离单元随验收清理。

| 验收项 | 结果 |
| --- | --- |
| 切换前、切换后的任务 | 5 个旧任务跨切换完成，30 个内核任务完成 |
| 暂停重试 | 暂停时拒绝新建。用原 `client_request_id` 在切换后成功提交 |
| 运行中持续对比 | 每侧 107 条记录，内核证据与 relay 计数均占 30 席，差异 0 |
| 故障注入 | 在 native POST 已接收、MCP ACK 返回前杀内核，原请求按原 Task、Operation 和消息 ID 对账 |
| 原生派发 | 共 37 次（含故障与恢复探针），37 个不同消息 ID，重复 0 |
| 事件投递 | 真实 MCP pull 收到 37 个唯一完成事件，重复 0。另用签名设备连接隔离 PWA WebSocket，收到了带稳定事件 ID 的完成帧 |
| 收尾持续对比 | 每侧 113 条记录，活动席位 0，差异 0 |
| 回退 | 32 条 kernel Task、32 条 Operation、32 个请求键转换。合并前后各有 37 条 Task、37 条 Operation、37 个请求键 |
| 回退读回 | relay 列出 37 条任务，原请求键查询回到原 Task。孤立绑定的负测维持暂停并拒绝合并 |

## 性能

RSS 为两个主进程就绪 8 s 后的 `VmRSS`。三次采样以最大值判定 RSS 门槛。恢复时间从 SIGKILL 到新代次首次 `hello` 或首笔成功的认证 Task 写入，含 systemd 1 s 重启等待。请求延迟通过真实 MCP HTTP 测量，OpenCode 端为隔离夹具。提交样本数 30，列表样本数 100。

| 指标 | 实测 | 阈值 |
| --- | ---: | ---: |
| relay 空闲 RSS P50 | 180,588 KiB | — |
| kernel 空闲 RSS P50 | 81,328 KiB | — |
| 合计空闲 RSS P50 / 最大 | 261,916 / 262,920 KiB | ≤ 276,000 KiB |
| SIGKILL → `hello` | 1.376 s | ≤ 2 s |
| SIGKILL → 首次认证写入 | 1.572 s | ≤ 3 s |
| `submit_task` → `ACKNOWLEDGED` P95 | 234.544 ms | ≤ 320 ms |
| `list_tasks` P95 | 2.895 ms | ≤ 5 ms |

前两次测得提交 P95 为 360.789 ms 和 346.751 ms。第三次在复用 IPC 连接、保留关键围栏持久化的基础上，OpenCode 继续监听其原有 SSE 证据，在收到精确的原生消息 ID 后立即结束等待，超时与历史读回逻辑仍可用。

复测入口 `python3 -B _shots/kernel-phase-b2/measure.py`。明细和机器可读差异结果为同目录的 `results.json` 与 `shadow-diff.json`，SHA-256 分别为 `d599b18e0c6b54c461ddf3d4c3e0f43e4d9a89b47de6eb105646f8d47986212a` 和 `436a02c2b0551fb1ebee6ef284e9d9b299af8c67c521a768134810c69242312e`。

PWA WebSocket 烟测的原始回包在 `_shots/kernel-phase-b2/ws-smoke.json`。
