# Remote Agent 当前交接

## Core 统一 · 架构收尾阶段一

2026-12-08 16:04（UTC+8），lihe 的 24 小时观察脚本及收尾服务、定时器均已停止，相关定时复查已暂停。16:04 至 16:34 的五次即时采样中，Rust PID 836909、RSS 49,548 KiB、FD 12、WAL 8,804,472 字节与 NRestarts=0 保持稳定。样本范围见 [阶段一收尾](docs/refactor/core-unify.md#阶段一架构收尾)。当时 lihe 正式运行包含同一 Fusion 席位修复的 `e8c98028`。

阶段一候选 `58cb4cd0` 的静态检查、Linux 全量回归 880 项、Rust 专项 11 项和 Cargo 2 项通过。Linux 与 Windows 的 JS/Rust 共享契约各 148 项通过，差分为 0。Windows 真实 Codex 拒绝审批已闭合。原审批 Operation 为 ACCEPTED，原生轮次为 CANCELLED，按原键重放与按 ID 查询命中同一回执。Windows 的 MCP/PWA 派发、Codex 同线程续接、原生取消和强杀后原回执恢复证据见 [Windows 实机复验](docs/refactor/core-unify.md#windows-实机复验)。

2026-12-08（UTC+8），三台正式主机已按 lihe 候选源码统一为 Rust `8477ff1d`，产品指纹 `c25108397811f06e74635e108ed117432b4ed3000ad1beb5d85026e7e03cdc02`。NUC 19:23:18 切换，PID 1910730。lihe、sysu 19:25:47 切换，PID 分别 1105097、9099。三台均为 NRestarts=0，3939 健康，二进制为 `~/.local/share/remote-agent/bin/ra-core-8477ff1d`，IPC 确认 WAL、FULL、1000 ms busy timeout。

lihe 和 NUC 双向签名原生任务均已完成并按原键重放。lihe 的 PWA/Fusion 真机复验记录到同一 Codex 轮次和一条消息。NUC 的 Haiku 直连、四项保护摘要均通过。sysu 的旧 125 项本机改动已校验归档，正式工作树使用 lihe 同源代码；签名互控和旧账本校验通过。Windows 在相同候选提交复验了真实 Codex 拒绝审批、共享契约及 Rust 崩溃恢复。

阶段一和二已通过。双内核标签 `core-unify-dual-20261208-8477ff1d` 与备份分支 `archive/core-unify-dual-20261208-8477ff1d` 已归档并从 bundle 复原校验。三机各自在 `~/atest/ra-agent-workspace/core-unify-archive-8477ff1d/` 保留源码、SQLite、二进制及 systemd 配置，SHA-256 与 SQLite 完整性检查通过。JS 写路径仍在，须完成两机连续 7 天零差异、零重复派发的正式运行门禁。详见 [三机对齐与退役前归档](docs/refactor/core-unify.md#8477ff1d-正式对齐与退役前归档)。


## Core 统一 · Fusion 席位修复原生复验

`fbc918be` 已叠加到 lihe 正式基线 `363a1706`，冻结发布提交 `e8c98028`。隔离 RA 账本与真实 Codex 验证通过：PWA 与 Fusion 同时记录同一线程、轮次和消息时仅占一个席位；同一会话的独立 Fusion 预留被拒绝；应用席位满时，独立 MCP Codex 任务排队，释放后沿原 Task ID 完成，原生历史各只有一条测试消息。lihe 于 2026-12-08 16:01:57（UTC+8）正式切换至 `e8c98028`，16:02:32 完成确认。生效二进制为 `/home/lihe/.local/share/remote-agent/bin/ra-core-e8c98028`。正式 PWA 与 Fusion 再次读到同一个真实 Codex 轮次，原键重放仍只有一条原生消息，SQLite WAL 核验通过。见 [Fusion 实机复验](docs/refactor/core-unify.md#fusion-席位修复实机复验)。

## Core 统一 · 上一次 Rust 安装和契约加固

lihe 上一次正式服务于 2026-12-08 15:23:59（UTC+8）从新安装路径启动 Rust，15:25:09 确认验收。正式提交 `363a1706beb509a43a964873f43a6d9150f2f292`，产品指纹 `fe4a6dc2be72783338f155d3522beffdf3b9577dd3a7d9fe82f39efbc783adcc`，当时的 `RA_RUST_CORE_BIN=/home/lihe/.local/share/remote-agent/bin/ra-core-363a1706`。NUC 正式保持 JS，提交 `2b01499dc07fa028fbf64c92c998c123a77b2b3c`。

实现提交 `f3e2c9f7` 和 lihe 冻结提交的全量回归均为 878/878，JS 和 Rust 契约各 148/148，148 项差分零差异，SQLite 事务中途 SIGKILL 后完整回滚通过。正式 PWA、MCP 新任务和原回执冒烟均通过，同键重放核对到一条原生消息。Rust 写连接报告 WAL、FULL 和 1000 ms busy timeout。见 [正式安装验收](docs/refactor/core-unify.md#lihe-正式安装验收)。

旧观察脚本和定时收尾单元现已停止，见上文。

## Core 统一 · 首次 Rust 上线后的链路复验与 Fusion 候选修复

Peer 与工作区 API 的 lihe 正式链路通过。NUC 发出的签名 Peer 请求只生成一条 OpenCode 原生用户消息，重放返回同一 ID。工作区 API 读取 NUC 临时文件成功，重放及独立回执查询命中原记录，授权额度只使用一次，临时授权已撤回。

Fusion 的工作台、真实 Codex 绑定、PWA 重放和原生历史均确认了同一条消息，但正式 Rust 把 PWA 与 Fusion 对同一轮次的观察判成席位冲突，正式 Fusion 写入仍受影响。修复候选 fbc918be 已通过针对性 5 项、全量 878 项与静态检查。隔离真实 Codex 两次在发现工具清单时超时，该次复验保留 lihe 正式 3795c00e，Fusion 修复留在候选分支，后续实机复验见上文。两个受影响的测试工作台保留为复验用例，对应原生会话已归档。

lihe 的 9 个测试会话已归档或确认关闭，另关闭 2 个临时 Peer 会话。NUC 的 13 个测试会话已归档或关闭，正式仍为 JS 2b01499d。见 [正式链路复验](docs/refactor/core-unify.md#lihe-正式链路复验与-fusion-修复)。

## Core 统一 · Rust 五路入口

PWA、Fusion、Peer、工作区授权与跨入口回执已接入 Rust 的 SQLite 写入路径。lihe 隔离验证了真实 Codex、Cursor、Devin、OpenCode，NUC 隔离验证了真实 Claude Haiku、AGY。六个 Driver 的 PWA 原生发送均可在 MCP 按同一原生消息 ID 读回。Fusion 实测复用原生 Codex 会话，Peer 实测以相同 job ID 读回原 OpenCode 消息。隔离同库 Rust → JS → Rust 回滚演练通过。

带 534 条历史任务的同口径压测中，Rust 提交 P95 157.914 ms、列表 P95 2.640 ms、空闲 RSS 峰值 152,696 KiB，SIGKILL 至 HTTP 可用为 1.305 s。JS 对照为 244.596 ms、2.856 ms、153,088 KiB、1.275 s。两组各 32 次原生发送，重复派发为 0。全量回归 878/878，JS 与 Rust 契约各 8/8，13 个差分观察一致。见 [Core 统一](docs/refactor/core-unify.md)。

lihe 于 2026-12-08 14:02:24（UTC+8）首次上线 Rust `3795c00e88716ef155f17751be89838b12f7a39e`，产品指纹 `0a01c6df6bcdb644921358eadcda00cb0952956e0274e1ce0993636e2d27045a`，当时 `RA_RUST_CORE_BIN=/home/lihe/atest/ra-agent-workspace/ra-core-unify-rust-prod-20261208/ra-core`。14:03:17 回切同版本 JS，用同一 SQLite 读回原 Task、Operation 和原生消息，14:03:55 恢复 Rust。正式 PWA 在首次切换和恢复 Rust 后均验收通过。正式 MCP 的原始请求完成，回切重放保留原 ID。切换前快照含 34,683 个可恢复文件，已有业务账本的 34,660 个文件复核哈希无变动。NUC 正式仍为 JS 2b01499d。正式证据及回滚步骤见 [Core 统一](docs/refactor/core-unify.md)。

## Core 统一 · Rust 持久调度与 MCP 接入续做

Rust 的 Task、请求键和排队意图同事务写入 SQLite。进程重启后保留原 ID，自动观察在途任务并补位，支持排队取消和已确认终态的新重试。共享席位采样合并持久任务与外部报告。lihe 隔离真实 Codex 自动复用同一会话，原生 ACK 后 SIGKILL 约 242 ms 由宿主自动恢复，查回同一个原生消息。

该轮隔离 MCP v3 HTTP 接入 Rust。lihe 的 Codex、Cursor、Devin 与 NUC 的 Claude Haiku、AGY 通过真实提交、原回执重放、任务读回、列表和输出。执行范围见 [Core 统一](docs/refactor/core-unify.md)。

## Core 统一 · 第一步：单进程正式验收收尾

2026-12-08（UTC+8），lihe 与 NUC 正式运行 `aa3c37e7cfc0e96b0c3e243237857695a501e76d`，产品 SHA-256 `a1df2140bfb5663d7331f25919e50527e4ad8e2a08139acac6ec27d98002978c`。lihe 10:49:07、NUC 10:54:54 由 `ra-kernel.service` 接管 3939。两台的正式 MCP 执行与原回执读回、PWA 配对与签名会话列表均通过。冻结分支为 `refactor/kernel-monolith`。

六个真实驱动覆盖新建、复用、取消和原生审批，观察到的重复派发为 0。回归 878 项通过。隔离复测提交 P95 186.249 ms、列表 P95 2.562 ms、最高空闲 RSS 140,600 KiB、SIGKILL 到 3939 可用 1.307 s，按原 ID 对账完成。双机切换前的源码和账本快照校验通过。见 [单进程内核验收与回滚](docs/refactor/kernel-monolith.md)。

| 主机 | Driver | 新建 | 复用 | 运行中取消 | 原生审批 |
| --- | --- | --- | --- | --- | --- |
| lihe | Codex | 通过 | 通过 | 通过 | 通过 |
| lihe | Cursor | 通过 | 通过 | 通过 | 通过 |
| lihe | Devin | 通过 | 通过 | 通过 | 通过 |
| NUC | Claude | 通过 | 通过 | 通过 | 通过 |
| NUC | AGY | 通过 | 通过 | 通过 |
| lihe | OpenCode（补充） | 通过 | 通过 | 通过 | 通过 |

两台用户服务的描述已统一为 `Remote Agent single-process daemon`。通过 systemd 重新加载单元配置，lihe PID 300658 与 NUC PID 1811510 保持，两台 3939 健康检查通过。阶段一复用已完成的同一提交实机证据。

## Core 统一 · 第二步：JS 正式运行

任务执行、席位、回执、旧数据导入和持久事件迁移到 `server/core/`。两台隔离环境的六个真实驱动已从 PWA 提交并在 MCP 读回完成记录，旧 MCP 原生测试另行覆盖。隔离强杀按原 ID 恢复，32 次原生调用无重复。提交 P95 242.469 ms，列表 P95 2.411 ms，空闲 RSS 峰值 145,200 KiB。`npm run test:regression` 878 项通过，JS 契约 8 项通过，七项静态检查通过。详细见 [Core 统一](docs/refactor/core-unify.md)。

两台正式运行 JS 提交 `2b01499dc07fa028fbf64c92c998c123a77b2b3c`，产品 SHA-256 `b46d1ef129d0c69ee1456ff5a28af0114434db8dcaccbb12f60d0a694c5cec96`。2026-12-08（UTC+8），NUC 于 11:47:47 上线，lihe 于 12:14:06 恢复上线。两台已通过正式 PWA 配对与签名会话列表，正式 MCP 的 Codex 和 Claude 用例均完成且按原 Task ID 读回。

lihe 首次启动时，高优先级 systemd drop-in 的 `ExecStart` 仍指向旧入口，导致 3939 暂停服务。在用户修正 drop-in 后，通过 `systemctl show` 核实实际入口为 `server/daemon.mjs`，旧任务 `15b8dad1-3d65-4b22-85de-b4cec5168eec` 的原 ID 仍可读到 COMPLETED。两台旧账本均保留，正式快照校验通过。备份、导入数量和回滚步骤见 [Core 统一](docs/refactor/core-unify.md)。

## Core 统一 · 第三步：Rust 隔离候选

`crates/ra-core` 可独立打开同一个 `core.sqlite`，通过 NDJSON 与 Node Driver Host 双向通信。lihe 隔离通过 Codex、Cursor、Devin，NUC 隔离通过 Claude Haiku、AGY，五个新建任务均沿原 ID 读回。Codex 另通过显式复用、原生审批和运行中取消。相同请求重放得到原操作和原任务，隔离样本未观察到重复派发。

JS 与 Rust 契约样本各 8 项通过，13 个差分观察一致。模拟 Driver 已在原生发送后、回执提交前强杀 Rust，沿原 ID 读回终态，只发送一次。随后关闭 Rust，JS 打开同一数据库并按原请求键读回原生消息。详细证据、性能测量口径和待补范围见 [Core 统一](docs/refactor/core-unify.md)。

此次隔离验收时，两台正式主机运行 JS 提交 `2b01499d`。后续 Rust 启动、五路接入和同口径压测记录见上文。

## Core 统一 · 第四步：交付记录

分支 `refactor/core-unify` 从 `aa3c37e7` 开始。第一步 `4ba6cbd4`，第二步 `2b01499d` 与正式记录 `2b9447c9`，第三步隔离候选 `b29021a6`。回归 878/878，七项静态检查通过。

该阶段正式验收为 JS。lihe 与 NUC 的 3939 健康，源码工作树干净，PID 分别为 416324、1833303，systemd 重启计数为 0。旧数据快照和检查清单保留在两台的交付目录。完整接口表、原生驱动结果、导入数、性能口径和回退顺序见 [Core 统一](docs/refactor/core-unify.md)。

## 历史验收记录

## 原生运行时重构 · 阶段 E 跨链路取消与恢复通过

2026-12-08（UTC+8），候选分支 refactor/kernel-phase-e。直连 OAuth 可预领限定原 Task 和取消请求的执行票据。签名 Peer 和 Hub 使用原取消 ID 和原生轮次。rong 完整链路 19 项、Linux Lite 17 项、OpenCode 接口夹具 25 项、强杀后恢复 1 项、Lite 镜像冒烟 1 项均通过。原生中断只发送一次，证据不足保留 UNKNOWN。完整回归 873 项通过。见 [跨链路取消与执行恢复](docs/refactor/kernel-phase-e-cancel-recovery.md) 和 [跨链路回执恢复](docs/refactor/kernel-phase-e-receipt-recovery.md)。

## 原生运行时重构 · 阶段 D Linux Lite 验收通过

2026-12-08（UTC+8），候选分支 refactor/kernel-phase-d 完成 Linux Lite。rong 同一基础镜像、1 核 / 512 MiB 实测，镜像 1,352 MB → 245 MB，空闲 RSS 193,944 → 94,032 KiB，首次认证读取 811.9 → 350.5 ms。断网和强杀后按原 ID 查回，两个用例均只执行一次。签名 Peer / Hub 传输在相同限额下 15 通过，完整回归 868 通过，静态检查通过。详见 [验收记录](docs/refactor/kernel-phase-d-linux-lite.md) 和 [部署步骤](deploy/linux-lite/README.md)。ARM64、MCU、设备功耗与整机掉电待实机验证。

## 原生运行时重构 · 阶段 C 正式灰度通过

2026-12-08（UTC+8），lihe 和 NUC 均正式运行 `1bc6e6daeea772dbf3cc6049530b907fdaef75b5`，产品 SHA-256 `1ed38e827bcc7ff2294546ad5a0217dcf5f8a38a3703293c5b70702f58bac46f`。两台 3939 正常，保留 B3 原账本存储代次。lihe 于 06:04:21.586 确认灰度，16,426 个对象一致。NUC 于 06:06:08.737 确认灰度，3,752 个对象一致。灰度采样中影子差异和观察到的重复派发均为 0。

lihe 核对正式 PWA 与 MCP 复用同一 Codex 会话、活跃时一个席位、按原轮次取消及重连回读。NUC 核对 Claude 审批和取消、AGY 只读冒烟、Claude Fusion 工具回执及双工作台并行时的精确停止。真实 Driver Host 故障用例保留原 Task 和原生消息，下一条原生 ACK 用时 10.448 秒。新建 Fusion 的会话 UUID 和工作台停止的原生轮次识别已修复，相关测试会话已归档或关闭。

全量回归 867 PASS / 0 FAIL，静态检查全通过。详见 [阶段 C 正式灰度](docs/refactor/kernel-phase-c-formal-gray.md) 和 [阶段 C 隔离验收](docs/refactor/kernel-phase-c.md)。

## 原生运行时重构 · B3 收尾通过

lihe、NUC 均运行正式提交 `dfab9d5708e8c3733c4ab27793b848768492e40e`，产品指纹 `958e747f066f00b5af411eb999f6d1dc5d0b3e03158eb04fcab53bbf9ef08652`。两台 3939 正常，sysu 保持原版本。详见 [B3 收尾](docs/refactor/kernel-phase-b3-closeout.md) 和 [首轮灰度与续测](docs/refactor/kernel-phase-b3-formal-gray.md)。

- lihe 正式复测 15 个真实任务，OpenCode 原取消回执修复已验证。此次正式 PWA 另核对 390×844 视口下的完成、运行中取消和断线重连，MCP 回读与两个原生消息 ID 一致。测试身份已撤销，测试会话已归档。relay PID `4080505`、kernel PID `4083230`。
- NUC 正式回退演练合并读回 111 条任务、225 条操作回执、225 个请求键，98 条旧回执留在原归档位置。重新激活后 Claude、AGY 各 5 条，均覆盖新建、原会话复用、只读审批和取消。10 条终态 MCP 事件、10 个原生消息 ID 均唯一，影子差异、重复派发和未确认记录均为 0。relay PID `1656009`、kernel PID `1656001`，重启计数均为 0。

B3 的正式运行情况见本节，阶段 C 候选进度见上节。

## 原生运行时重构 · 阶段 B2 lihe 单机灰度（2026-12-07）

B2 灰度期间，lihe 正式源码保持干净的 `67258409`。首轮和首次续测各发现一条 Devin 跨采样点差异并回退；同一记录稳定复读一致后，于 2026-12-07 21:40:19.506（UTC+8）保持内核写权并完成 60 个有效压力用例，每驱动 15 个。60 个原生消息 ID 唯一，终了 15,314 个对象稳定对比零差异，重复派发 0。Codex 完成原生单次审批；运行中和排队时两次 SIGKILL 分别用 1.238 和 1.376 秒恢复 `hello`。NUC 首次切换因旧 transient unit 退出后仍为 failed 而中止；用户启动原 relay 后，改为启动仍加载的同一单元，于 2026-12-07 22:04:54.991（UTC+8）干净部署与 lihe 相同的 `67258409`。NUC 回退演练 3,357 个对象前后相同，最终 cutover 为 22:06:53.165。Claude 5 条、AGY 10 条均进入完成或取消终态，两个驱动都覆盖新建、复用、单次审批和取消。15 个原生消息 ID 唯一，最终 3,416 个对象影子差异 0，重复派发 0。NUC relay PID 1626651、kernel PID 1627161，两机均保持内核写权。详见 [正式部署追溯与压测](docs/refactor/kernel-phase-b2-production-load.md)。

lihe 正式仓库于 2026-12-07 21:21:04.156（UTC+8）切为干净的 detached checkout `672584091550542ec7adb749d1e13c53b450eeec`，产品 SHA-256 `54e975b023b57d1f10c12c56a6d3244d11aa177577123fbfdfa900eceb8353d2`，与候选冻结提交相同。切换前指纹 `f07ca147bf5e37af49e28bd2fc7941a35b68d13a402c695885189e2abd34ba9b`，六处差异均为 app 静态资源及前端样式。旧正式工作树含暂存、未跟踪内容，已通过 `refs/ra-deploy/lihe-pre-67258409` 保留。在零活动 Task 时重启 relay，当时 PID `4002040`，启动代次 `e89c4e8f9ea44cbea4a9aad0f539009a`。kernel PID 与启动代次保持，切换状态文件逐字节保持，仍为 kernel 模式。

候选分支 `refactor/kernel-phase-b2-gray` 基于 B2。详见 [隔离验收与正式预检](docs/refactor/kernel-phase-b2-gray.md)。真实 Codex、Cursor、Devin 的已适用用例通过，合计核对 12 个原生消息 ID 和 12 对 MCP/PWA 终态事件。影子差异与观察到的重复派发均为 0。Claude 原生端未登录。新增只读 `npm run --silent kernel_gray_status`，全量回归 854 PASS / 0 FAIL，六项静态检查通过。

lihe 正式环境已灰度，`cutover_at` 为 2026-12-07 21:07:12.750（UTC+8）。零字节历史索引已按授权删除，完整回执保留。正式 MCP Codex 和 OpenCode 免费模型各完成一项，OpenCode 另取消一项。回退合并 11 条记录，14,980 个对象 ID 前后一致，正式 MCP 逐条读回。再次切换后 SIGKILL 到 `hello` 为 1.371 秒，relay 老任务和 kernel 新任务均完成。正式影子差异和观察到的重复派发均为 0。relay PID 3991611，kernel PID 3993266，后者系统重启计数 1。正式证据在 `_shots/kernel-phase-b2-gray/formal/`。NUC 和 sysu 未部署。

## 原生运行时重构 · 阶段 B2（2026-12-07）

候选 `refactor/kernel-phase-b2` 源自 B1 `84f5aa9e`。已交付 [B2 隔离验收](docs/refactor/kernel-phase-b2.md)，包含对象级写权移交、`kernel_cutover`、双向席位 IPC 及 60 秒影子对比。Task、Operation 与请求键随新 Task 进入内核写权，旧组按原路径完成。3939、授权、Driver 接入、席位判定及事件投递仍归 relay。

lihe 隔离结果为 5 个旧任务跨切换完成、30 个新任务完成。运行中 30 席对齐，收尾 113 条记录一致。原生 37 次发送无重复。回退前后各有 37 条 Task、37 条 Operation、37 个请求键，全部可由 relay 读回。合计空闲 RSS 最大 262,920 KiB，SIGKILL 到 `hello` 1.376 s、到认证写 1.572 s，提交 P95 234.544 ms、列表 P95 2.895 ms。正式服务仍为 v603，PID 3846473、NRestarts 0。

原始结果与日志在 `_shots/kernel-phase-b2/`。产品指纹 `1c75e76186f6b8a9edb546591aa6b098378ade30ab265ba672e64817c2864fd4`。全量离线回归 852 PASS / 0 FAIL（新增 6 项），六项静态检查通过。实际 MCP pull 和签名 WebSocket 收到完成事件。本轮止于 B2。

## v603 已确认上线

冻结源码 `829628d53037ccdca52526e23f0e25a91693edb6`。正式三机均为 PWA v603 / MCP Action API v3，产品指纹 `d60c92d77672d9d517ec4d01650b8074c6edd4bcaddcc77742f002d0ada14212`。全部正式服务 `NRestarts=0`，原服务路径和单元名保持。

| 机器 | 正式目录 | 单元 | 确认 PID | 交付目录 |
| --- | --- | --- | --- | --- |
| lihe | `/home/lihe/adxr_ws/src/remote-agent` | `remote-agent.service` | 3846473 | `/home/lihe/atest/ra-optimization-batch1/_shots/v603-agent-repair/delivery/frozen-829628d53037ccdca52526e23f0e25a91693edb6` |
| NUC | `/home/oem/atest/ra-v590-sync-20261205/candidate` | `ra-nuc-relay-v590-fixed.service` | 1533571 | `/home/oem/atest/ra-v603-experience-delivery.a0ANTPCm` |
| sysu | `/home/sysu/dxr_ws/remote-agent` | `remote-agent.service` | 251431 | `/home/sysu/atest/ra-v603-experience-delivery.Nvlo6pUv` |

- Devin Fusion 分层与状态判定 `2f59aed1`。lihe 实测 63 个单模型和一个 Fusion 入口，实际写入并读回 `fusion-claude-opus-5-5-medium-sidekick-swe-2-1-medium`。隔离原生会话关闭并保留历史。等待、运行、空闲及重启读回有离线回归。F6 `cb623d32` 加上旧显示标签回显，实测 Grok 原生 `high`。F7 `1fa73974` / `a49d1962` 实测 `notResident` 关闭回执和原用户记录历史读回。第一次隔离 Grok 尝试没有助手输出，保留原记录并使用同一原生会话复核关闭与历史。v603 资源基线 `3c5ccbbf`。
- 额度 `5f36702c`、`bccf179e`。Grok 冷读约 4.85 秒，缓存读约 12 毫秒。Devin 在已登录隔离桌面从原生状态栏读到每周已用 27%，用途来源标记 `devin-desktop/statusbar`，未连接 Desktop 时明确提示。Claude 3 条额度记录，AGY CLI 和 Desktop 路由各读回 2 条。OpenCode Go 付费额度实测依用户要求记 `SKIPPED`，本机凭据回退与过期保留覆盖离线。NUC 四项保护配置摘要均与基线一致。
- 依赖告警 `43641ac3`。sysu 真实无 gh、隔离模拟未登录均拒发无效配对码，未写配对文件。隔离 PATH 测试同时屏蔽 cloudflared，postinstall 明确告警并正常退出。
- 互控 `829628d5`。签名直连与三机自建 Hub 都已实测。lihe、NUC 到无 Agent 的 sysu 均完成一步命令、分片读、搜索、条件写和 2,097,481 字节二进制传输，SHA-256 一致。Hub 真实慢链路沿原 ID 缩块恢复并核对同一摘要。正式六个方向文件读回通过。正式 lihe 和 NUC 的跨机 `submit_task/get_task` 完成并读回预期输出；验收会话均已归档。正式 sysu 到 lihe 的 102,890 字节传输核验通过。每台的直连授权根为对应用户目录的 `~/atest/ra-agent-workspace`，只登记本轮三个机器身份，原配对记录保留。
- 门禁 `npm run check` 全通过，全量离线 **834 PASS / 0 FAIL**，日志 `_shots/v603-agent-repair/final-adaptive.647X1aXl/regression.log`。三机按 lihe、NUC、sysu 依次切换，增量包与反向回退已做隔离校验。旧热账本逐字节保持，lihe 416 项含 19 项 UNKNOWN、NUC 93 项含 1 项 UNKNOWN、sysu 原为空。现有配对 ID、主密钥和令牌均保留，NUC 一条 `lastSeen` 正常更新。
- sysu 模型评测按用户批准从 RA 服务组迁移到 `ra-preserved-model-eval-20261207.scope`。Python PID 239811、llama-server PID 239818 的启动时间保持，RA 重启后两进程仍在同一独立作用域且 CPU 时间增长。评测文件和命令未更改。
- 未触碰 rong，未执行 git push。旧 Work 原生事件入口不在本轮变更范围。

### 增量补丁 SHA-256

| 机器 | forward.patch | rollback.patch |
| --- | --- | --- |
| lihe / NUC | `5131a6e55a828f7fd6735f2d581b3f0c62d1f0ddcad91aab1f57f33d128d0462` | `24a1a0c605c9905ddc67c21f09248769c675e223147631424d75778f1484dd73` |
| sysu | `5c18887b81e370e18eed54188aae72238e72a0059a5188534395763c3744b6c4` | `2d26df14f8256d49bbd69367d13bbd54663f1f25a2f543477765a0cc2852c92e` |

## 上一轮 MCP 范围

2026-12-07，用户指出本轮应优化 MCP，而非反复扩展验证。主控已停止新增 Fusion 专项、全量复测和 v603 切版；不要根据后文历史准备材料自动续跑。

- 正式 MCP 基线为 `fdedfb45dbed06120963f9907a8136be8dca9848`，PWA v602 / MCP Action API v3。
- lihe 正式：`/home/lihe/adxr_ws/src/remote-agent`，remote-agent.service，3939。本次收尾仍 PID3585031、InvocationID `d114a3fd797e4702bf7e6a276d6e2b3e`、NRestarts0。
- NUC 正式：`/home/oem/atest/ra-v590-sync-20261205/candidate`，ra-nuc-relay-v590-fixed.service，3939。仍 PID1489545、InvocationID `91202824c7a049f1b26197be71138ab2`、NRestarts0，四项 config/launcher/netguard 保护摘要保持。
- 用户要求 **不要在 rong 测试**。本次未在 rong 新增测试、部署或中转。
- 候选 `/home/lihe/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`；源码修复与证据保留，未 push。

## MCP 已完成与实际边界

F1手机动作显式启用、F2/R1原生会话地址/设置及原回执恢复、F3传输平台能力、F4完整短终态输出内联、F5/R2多审批身份保留与可答请求选择已交付于上述正式基线。公开任务统一 submit_task，旧create_task/start_task及调试型公开别名已移除；transfer_file/manage_transfer复用原签名Hub/Peer通路。

已有真实证据直接沿用，不重复跑全套：
- 正式API3目录18读/17写；本会话的lihe/NUC工具定义已在用户刷新后同步。实际读取、宿主命令、受保护编辑及原生管理已使用这些入口。
- fded物理跨机传输8/8 PASS、摘要一致、原operation重放无重复发布；这是禁止rong新测试之前的既有证据。
- NUC Haiku正式三轮新建/自动复用/原task续接PASS；实际claude-haiku-5-5，同线程上下文及短输出正确。
- AGY/Grok真实执行和两次正常once审批PASS；自然请求最多同时pending=1，不能声称真实并发审批已覆盖。
- 810/0/2是fded完整性门禁，不等价于MCP效率指标。Agent真实调用对照见专项报告，后续只针对明确MCP变化补必要验证。

**仍未闭合：Work原生事件订阅入口。** 两端服务器已实际广告events:{}，本会话普通v3工具目录已刷新，但lihe/NUC仍无宿主原生subscribe_to_events/update_subscription。2026-12-07本次读取的两端连接授权均含ra:read、ra:control；事件服务与server.mjs从正式fded到当前候选无差异，未找到可确认的v3回归。仍缺宿主授权events/list的实际结果与事件导入结果，不能归因为缺scope、缓存或已证实的宿主故障。现有诊断跳过ChatGPT连接或只记录subscribe，不能以无日志证明无调用。未创建Work automation、wakeup或原生测试，原paused自动化保持，不用轮询或rong中转替代回调。断点仍为HOST_NATIVE_EVENT_ENTRYPOINT_MISSING；仅在原生入口可用或取得明确失败证据后继续该项。

本次交接收尾已完成：lihe正式HANDOFF从旧v2状态校正为fded/v3，正式AGENTS同步现行read_session(view:"settings")及v3指引；NUC删除“宿主仍缓存v2”的过时结论。仅文档补丁，正反向检查与隔离往返通过；两端服务PID/InvocationID/NRestarts及事件源码摘要保持。候选产品代码未改，沿用既有同内容门禁，按已收束范围不重跑全量。[脱敏证据与文档回执](_shots/v602-work-v3-closeout-20261207/handoff-sync-20261207/BOUNDARY-EVIDENCE.json)。

## 额外 Fusion 修复已保留，暂停交付

F6 `cb623d32` 修正High/high原生设置身份；F7 `1fa73974` 及跟进 `a49d1962e7b9b6babf18d5102525fce72f63dc71` 修正关闭后的真实历史加载/释放、空provisional与notResident语义；`3c5ccbbf` 为候选v603资源版本。这些属于本轮扩展工作，不能继续自动扩大为新的验收目标。

- 代码内容门禁823 PASS / 0 FAIL / 2 SKIP，定向63/63、六项静态通过；完整日志 `_shots/v603-fusion-closeout-20261207/codex-f7-followup/`。此前815结果保留历史，不能当另一轮MCP效率验证。
- 最终可选Devin delta任务 `5c6c8a20-6985-456a-82c1-97af35e7c963` 已按范围纠偏正常 **CANCELLED/finished**；取消operation `be7fdf2e-64d2-471e-a15e-bb081e9631df`。原线程idle、无等待、历史可用。已有19/19与4/4局部结果保留，**没有最终delta verdict，不记最终审查PASS**。
- 文档准备提交 `d267e20c95fb33ba54a660721f7bf4218fbfd3ba` 已仅冻结为材料；1138文件、补丁往返核验通过，**没有传输、stage或正式部署**。目录 `_shots/v603-f6f7-release-prep-20261207/frozen-d267e20c95fb33ba54a660721f7bf4218fbfd3ba/`。
- 候选产品 `1bd6a3db5a3b5776cba095150db1d9b1673f8ac032d63b8c3dcae0bd97d518a5`，QA `fe6df7df46806913938a08ba8c657ee049a694c8baa7ad70fda49802b2f91bac`，regression `93c7d15fb12d8d7c42e5a165d82d5f14772991390e3d21afeecc0f33c98926fc`。正式仍为fded内容。
- 新Fusion runner未执行。不要运行旧same-thread resume：原空Grok没有native持久化记录，已正常close，operation `a5a93c0f-2f74-44b9-ae10-b3cd8b698b8f` 返回closed=true,persisted=false。原失败run/证据保留，未补写removedAt或修改ledger；同thread跨restart从未验收。
- 本轮未使用传输key已清理，HTTP/tunnel从未启动；接收脚本、源码、准备与清理回执保留。结果 `_shots/v603-f6f7-release-prep-20261207/delivery/UNUSED-KEY-CLEANUP.json`。
- 临时QA浏览器和device3ae1c992已正常清理；设备21→20，其余20身份逐项摘要不变；owned Chrome scope已退出、CDP38143释放，正式服务代次与旧run摘要保持。回执 `_shots/v602-mcp-closeout-readiness-20261207/lihe-fusion-qa/FINAL-CLEANUP-20261207.json`，operation `79dc1258-5765-4e7b-aa00-d7f6b667145e` SUCCEEDED。新QA从未运行。

## 后续原则

继续围绕Agent的真实MCP意图：发现入口、提交/复用、结果读取、审批、失败恢复与文件传输。优先消除实际遇到的参数摩擦、冗余回包和重复调用。已有同内容证据复用，只有具体改动或故障才补针对性验证。Fusion专项、v603部署和已暂停的Work计划不自动续派。

[现行MCP契约](docs/integrations/ra-mcp.md) · [专项报告](docs/repair/v602-mcp-closeout.md)
