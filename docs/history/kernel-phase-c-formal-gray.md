

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](../refactor/core-unify.md) 与 [驱动接入](../refactor/adding-an-app.md)。

> 历史阶段记录。当前运行边界见 [Core 统一](../refactor/core-unify.md) 和 [内核契约](../refactor/kernel-contract.md)。
# 阶段 C 正式灰度

lihe 和 NUC 运行同一产品提交 `1bc6e6daeea772dbf3cc6049530b907fdaef75b5`，产品 SHA-256 为 `1ed38e827bcc7ff2294546ad5a0217dcf5f8a38a3703293c5b70702f58bac46f`。灰度日期为 2026-12-08（UTC+8）。两机沿用 3939、现有 systemd 单元和 B3 账本存储代次。切版时确认活动 Task 为 0，核验正反补丁、保留账本哈希并在独立用户单元内切换。两机用最终提交分别通过正式静态检查、主动账本对照和后台自动对照。

| 主机 | 最终切版时间（UTC+8） | 确认时间（UTC+8） | 最终对照对象数 | 影子差异 | 重复派发 |
| --- | --- | --- | ---: | ---: | ---: |
| lihe | 06:03:10.886 | 06:04:21.586 | 16,426 | 0 | 0 |
| NUC | 06:04:40.213 | 06:06:08.737 | 3,752 | 0 | 0 |

## 实机结果

| 主机与场景 | 结果 |
| --- | --- |
| lihe · Codex PWA 和 MCP 复用、容量 | 390×844 正式 PWA 建原生会话并完成一轮。MCP 在同一会话继续运行，PWA 读到同一回复 ID。运行时一个席位，剩余两个。原请求重试返回原 Task。 |
| lihe · PWA 取消、断线重连 | 在同一会话取消新的活动轮次，原生状态为 `stopped`，重连后保持。MCP 历史读回三条唯一原生用户消息。测试浏览器的归档菜单与 B3 验收一样加载超时，随后经 MCP 归档并核对原生归档文件。临时配对已撤销。 |
| lihe · 最终提交冒烟 | Codex 新建任务完成，重复请求回到原 Task，原生会话归档。 |
| NUC · Claude Task | Haiku / low 实际使用 `claude-haiku-5-5`。只读 Bash 的单次审批保留原生请求与 tool-use ID。另一轮获准运行后按原 native turn 取消，返回 `CANCELLED`。 |
| NUC · AGY | 原生默认设置完成只读冒烟，保留原生消息 ID，测试会话原生关闭。 |
| NUC · 正式 Fusion | 默认设置下经签名 PWA WebSocket 创建 Claude 主工作台，原生审批后返回已消费的工具回执并确认完成。同一时段在另一个工作台对已进入原生审批的轮次发起停止，只有该轮次收到取消确认。两个工作台均归档原生会话并移除，临时配对已撤销。 |
| NUC · 独立进程故障 | 在首轮阶段 C 提交上强杀一条已运行的隔离用例所属 Claude Driver Host，正式 relay PID 保持。原请求重试返回原 Task，原生历史只有一条用户消息，原状态保留为 `UNKNOWN`。下一条新任务由新 PID 完成。强杀到下一条原生 ACK 为 10.448 秒，到其终态为 10.476 秒，含调用与原生执行耗时。故障用例的会话已归档，待对账记录保留。 |

## 灰度发现与处理

- B3 以来，Fusion 主工作台已有持久创建 ID，Claude 驱动收到的参数却缺少会话 UUID。修复后使用创建 ID 预留该会话，并保留显式指定的原生 UUID。
- 工作台停止以前只按带 Task ID 的方式查找 Claude 轮次。修复后 PWA 主会话按绑定和原生消息 ID 查找，旧 SDK 路径也须收到原 Host 的准确关闭回执才确认取消。
- NUC 首轮因 Fusion 初始化失败回到 B3，使用原存储代次读回 3,680 个对象。修复版首次正式工具测试未在测试窗口读到审批卡，随后以签名 PWA 刷新并按原请求单次批准的方式重跑。此前用例已停止并归档。正式默认配置的完成和并发的精确停止均经最终提交复验。
- 全量回归 **867 通过、0 失败**，静态检查全部通过。灰度前后的账本存储代次一致，灰度采样中影子差异和观察到的重复派发均为 0。

## 原始证据

| 范围 | 路径 |
| --- | --- |
| lihe 手机跨入口 | `_shots/kernel-phase-c-formal/pwa/` 下的 `observations.json`、`mcp-reuse-done`、`mcp-read-done` |
| lihe 最终上线 | `_shots/kernel-phase-c-formal/lihe-release/` 下的 `mcp-smoke.json`、`final-shadow.json`、`confirmed-status.json` |
| NUC 首轮故障与回退 | `/home/oem/atest/ra-agent-workspace/ra-c-gray-20261208/` 下的 `host-fault-evidence.json`、`mcp-cleanup.json`、`rollback-shadow.json` |
| NUC 最终上线 | `/home/oem/atest/ra-agent-workspace/ra-c-gray-20261208-final/` 下的 `fusion-live-default.json`、`fusion-live-stop.json`、`final-shadow.json`、`confirmed-status.json` |
