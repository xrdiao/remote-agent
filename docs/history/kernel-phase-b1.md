# 阶段 B1 隔离验收（2026-12-07，lihe）

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](../refactor/core-unify.md) 与 [驱动接入](../refactor/adding-an-app.md)。

> 历史阶段记录。当前运行边界见 [Core 统一](../refactor/core-unify.md) 和 [内核契约](../refactor/kernel-contract.md)。

候选 `refactor/kernel-phase-b1`，从阶段 A 提交 `1c64ea84` 切出。B1 将内核作为独立 Node 进程运行。3939 relay 继续执行原有写入、调度、审批、原生回收和事件投递。

## 运行与诊断

- `server/kernel/index.mjs` 提供 v1 NDJSON `hello` 和 `event_read`。Unix socket 默认为 `~/.agent-remote/ra-kernel.sock`，绑定即为 `0600`。内核进程重启后使用新 boot generation，核验旧 socket 后恢复绑定。可用 `RA_KERNEL_SOCKET` 指定独立绝对路径。
- `event_read` 只读取现有文件。Task 包含热记录和 `archive-unknown-v1`，同 ID 以当前热记录为准。Operation 与请求键沿用 relay 的热记录、归档、难以确认时的恢复读取规则。不能映射或读出的条目进入 `shadow_issues`。快照携带符合当前设备、调用主体和项目范围的 Task/Operation 及其已有请求键。请求键保留旧 hash 与 Operation ID。
- 事件读取复用 Task 已持久化 outbox 的事件 ID。启动代次不同或游标超出保留范围时返回快照。分页冻结授权、过滤条件及高水位。分页不可继续时，调用方重新读取完整快照。Fusion/WebSocket、MCP 订阅及投递走原路径。
- 诊断入口用 `npm run --silent kernel_shadow_diff -- --device DEVICE_ID --principal CLIENT_ID`，可选 `--project PATH`、`--socket PATH`。它通过本机 IPC 拉取影子快照，逐条比较 relay 的 `list_tasks` 和 `get_task` 的持久状态投影。普通 `get_task` 可能持久化原生观察，诊断直接复用它的已存读路径，避免为对比写回。退出码 0 表示无不符与读取问题，1 表示报告含差异或账本问题，2 表示诊断无法完成。报告输出为 JSON。
- 用 `node scripts/deploy/render-service.mjs kernel INPUT.json` 渲染用户单元。输入包含绝对路径 `worktree`，可选绝对路径 `node`。服务配置 `Restart=always`、`RestartSec=1s`。本轮验证了渲染后的单元和同配置的隔离瞬态单元。

## 影子差异报告

| 验收项 | 结果 |
| --- | ---: |
| 影子 Task | 38 |
| relay `list_tasks` 可见 Task | 37 |
| 影子 Operation / 请求键 | 39 / 39 |
| 持久状态差分 | 0 |
| 实际 HTTP MCP `list_tasks` 验证 | 37 条，0 差异 |
| 实际 HTTP MCP `get_task` 验证 | 终态与归档各 1 条，0 差异 |
| 已解释的列表差异 | 1 条 |
| 无法读取或无法映射记录 | 0 |
| 对比前后逐文件 SHA-256 校验 | 111 个文件相同 |

唯一列表差异为 `archive-unknown-v1` 中的归档 UNKNOWN。现有 `get_task` 按 ID 可读，`list_tasks` 默认只列热记录。它在影子中映射为 `UNCONFIRMED`，原 `UNKNOWN` 仍随兼容状态保留。隔离工作负载复用了阶段 A 的 35 次真实 MCP 提交及 OpenCode HTTP/SSE 夹具，另加热 UNKNOWN、终态记录和存量归档文件。

## 性能复测

同一宿主、Node v22.16.0、临时 HOME、隔离 loopback 端口和 systemd 用户单元。空闲 RSS 取启动就绪后 8 s 的 `VmRSS`，取三个独立进程周期。RSS 单位 KiB；三次采样的 nearest-rank P95 为最大值。

| 指标 | n | 最小 | P50 | P95 |
| --- | ---: | ---: | ---: | ---: |
| relay 空闲 RSS | 3 | 170,544 | 171,720 | 173,644 |
| kernel 空闲 RSS | 3 | 59,144 | 79,432 | 80,360 |
| 两个主进程合计空闲 RSS | 3 | 232,788 | 249,976 | 252,080 |
| kernel 冷启动 → `hello`（ms） | 3 | 141.771 | 141.976 | 144.422 |
| kernel SIGKILL → 新代次 `hello`（ms） | 3 | 1,291.669 | 1,303.773 | 1,314.406 |

阶段 A 隔离 relay 空闲 RSS P50 为 172,440 KiB。两进程合计 P50 按每轮 RSS 求和后取中位数。空闲测量时未请求影子快照。完成对比后额外读得 relay 158,436 KiB、kernel 64,936 KiB，各一次。SIGKILL 后约每 10 ms 探测 `hello`，计入 systemd 的 1 s 重启退避。三轮的 `list_tasks` 与认证 `run_command(true)` 均在内核无运行 PID 时成功，relay PID 未变化。正式 relay PID、InvocationID 和 NRestarts 与验收前一致。

原始材料在 `_shots/kernel-phase-b1-20261207/`。复测入口为候选根目录的 `python3 -B _shots/kernel-phase-b1-20261207/measure.py`，同目录需要 `native.py`。`measure.log` SHA-256 为 `f0db8d249c3876951ff3299c9a4b7fa9e03c64a68468b9ffa8d77d3311027270`，`kernel-shadow-diff.json` 为 `6f2f0b50d7f27bcd266527bbeb1ffb552d39be894578a5142f853addb3c926df`。
