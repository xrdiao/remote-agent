# v611 单线发布记录

首轮四机发布产品为 `ae24bde0529723c348bf6a93c7573fbd7353ed11`，运行时指纹为 `15202297033cbd8418cc4dc1c3862107c70096ee55fd68ddbbd311a29a3ad553`。唯一主线、各机当前进程和证据目录见 [HANDOFF](../../HANDOFF.md)。

## 合入内容

| 范围 | 内容 |
| --- | --- |
| MCP 易用性 | 合并 P0–P2、`ba0b5e04` 的请求校验、可操作错误、失败写入回执、目录创建、审批别名、精简状态和拓扑投影。终端启动目录依现有授权工作区判断。 |
| 驱动与平台 | 合入 ACP 共享运行时、Grok 与 Devin 工作区上下文、Grok 模型缓存和窗口路由、Claude 验收修复、Windows 文本补丁 ACL 修复及 Rust 写入边界。 |
| Fusion | 合入 MCP 提交和续接、签名 Peer Worker、短批并行、精简交付及只读 PWA 观察。包含 `8d00f9e2` 的 `response_id`、原请求回执、短只读续做和 35 秒状态等候。 |
| 只读转发与参数 | Relay 全局读在 Peer 调用前按契约拒绝，转发读使用相应纠错提示。Fusion 的 `op` 与事件订阅独立校验，`action` 仍沿用兼容别名。 |
| 版本与规范 | APP_VERSION、资源查询串和 Service Worker 同步为 v611。更新单一工作树和唯一 vNNN 主线约定，整理 Fusion 与 MCP 指南。 |

原生终态、主控验收和业务交付分别记录。`UNKNOWN` 使用原身份查回执与原生证据，旧任务和原账本继续保留。

## 验收

| 测试 | 结果 |
| --- | --- |
| 静态及离线 | `npm run check` 全通过，回归 647 项通过，Rust 单元 2 项通过，两种传输契约各 162 项通过，差分 0 |
| lihe 隔离 | 两个真实 Codex Worker 并行并交付 124，耗时 28.35 s，外部 MCP 4 次，重叠 5.10 s。普通 MCP、签名 PWA、原生读回、原生审批、失败答复和 UNKNOWN 对账通过 |
| lihe 正式 | 相同目标独立核对 51 和 73，持久交付 124。同键查回原操作，隔离输入哈希维持一致。历史 MCP 席位使两 Worker 先后执行，耗时 143.77 s |
| NUC 和 sysu | v611 的 PWA 资源、原生软件能力目录、线上文件创建、读回和同键原回执均通过。NUC 保护摘要 4/4 |
| Windows DXR | 隔离原生 Rust stdio、SQLite、HTTP 和 PWA 通过。正式 v611 的 MCP 创建、哈希补丁、读回、回执通过。启动沿用原计划任务账号 |
| rong 边缘 | 发行清单启动 Linux Lite，容器限额 1 核与 512 MiB。真实 OAuth 配对、权限、文件、命令与原回执测试通过 |
| rong 安卓 | API 30 x86-64 模拟器完成 APK 构建、安装、冷启动和界面证据采集。同一 AVD 的独立 HTTPS 探针返回 HTTP 200 并读到 v611 应用壳，证据见 `android-probe-app.log` 与 `guest-probe/result.xml` |

已有账本逐条保留。lihe 原 623 条任务、13970 条回执、11791 条请求键。NUC 原 138、2280、2145 条。sysu 原 2、7347、7280 条。Windows 原 18、1030、1008 条。lihe 的本次三条正式验证线程已归档。

## lihe 本地 Codex Worker 接入 Peer MCP

lihe 后续正式加载 `7d988e74097c75c0f16c9eebdef7ba2b00469c37`，指纹 `5597a2c50e8b805dc7d44d15390e3b1d7e87c69b0557b90c80f5332e6bdf6f14`。本地 Codex Worker 在指定原生轮次挂载 `ra-peer`，沿授权和签名直连或配对 Hub 访问目标。lihe 与 sysu 实体机隔离 Hub 验收耗时 77.99 s，真实 Worker 发出 8 次 Peer 工具调用并完成读、建、哈希补丁和远端命令。丢失创建回执后用原请求键恢复，目标只写一次。主控核对目标文件 SHA-256 后交付。原始证据见 `_shots/v611-fusion-hub-sysu/verification.json`。

发布目录为 `~/atest/ra-agent-workspace/v611/cut-fusion-peer-7d988e74/`，包含切换脚本、原账本备份和核验。该次回退目标为 `ae24bde0`。NUC、sysu 与 Windows DXR 延续首轮 v611。

## 首轮切换和回退

lihe 首次切换的 drop-in 按文件名排序先于旧 drop-in，实际工作目录仍指向旧版，Rust 探针未找到候选。旧版重新监听 3939，并从线上 MCP 读回。第二次用优先级更高的 drop-in，在启动前核对 systemd 实际工作目录，再验证 HTTP、Rust 提交和 SQLite。所有 Linux 正式切换由独立用户 unit 执行，确认前保留回退挂钩。Windows 由独立计划任务执行，正式启动动作继续沿原任务维护，源码与核心制品位于 NTFS 的既有 AppData 发布目录。

回退前核对在途任务，备份当前活账本，再通过独立单元撤下本轮 drop-in，并重新载入上一版。lihe 的回退目标为 `ea77471a`，NUC、sysu 与 Windows 的回退目标为 `ba0b5e04`。Windows 以 `task-before.xml` 和切前动作恢复计划任务，然后核对 3939、Rust stdio 和历史账本。各机的 SQLite 备份用于核对和恢复证据，普通版本回退沿用当前活账本。rong 测试使用隔离容器和 AVD，测试退出即释放实例。
