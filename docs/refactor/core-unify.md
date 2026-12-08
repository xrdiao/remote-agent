# Core 统一

Rust `ra-core` 持有任务、回执、请求键、审批、取消、持久队列、事件和工作区授权的 SQLite 写权。Node `server/daemon.mjs` 提供 3939 的 HTTP、WebSocket、OAuth、MCP v3 和同源 PWA。Node Driver Host 调用 `server/drivers/` 中的原生应用，提供原生回执和状态观察。Linux 用私有 Unix socket，Windows 用继承的 stdio 管道，两个传输都校验构建提交。下方的历史验收引用对应阶段的代码。

## 业务入口

| 接口 | 用途 |
| --- | --- |
| `hello` | 协商版本和读取启动代次 |
| `submit_task`、`get_task`、`list_tasks` | 持久受理、原 ID 查询和分页 |
| `cancel_task`、`approve_task`、`retry_task` | 精确任务和原生交互控制 |
| `operation_status`、`reconcile` | 读回原回执、对账 |
| `capacity_snapshot`、`capacity_report`、`dispatch_claim` | 席位快照、来源观察和同会话预留 |
| `driver_execute`、`driver_observe`、`driver_report` | 原生执行、按原证据查询和回报 |
| `event_read` | 按权限读取持久事件、游标失效时重建视图 |

Node 通过 `rust-runtime.mjs` 的 `request(method, params)` 接入 Core。见 [RPC 和投影契约](kernel-contract.md) 与 [模块所有者](kernel-current-owners.md)。

## 五条路径

- MCP 保留协议、授权、事件投递和 v3 投影。任务状态机、执行、回执及请求键均在 core。
- PWA 按原操作编号持久受理，在 Driver 提交前写围栏，同事务记录对应 Task。跨入口查到原生任务使用原 request、message、thread ID。原 PWA 交互和帧字段沿用。
- Fusion 编排走 core 的会话锁、席位和对象存储。现有 `fusion.json` 及分片导入 SQLite，原文件只读保留。
- Peer 的原生作业以原 grant 和 job ID 确定操作身份，导入 `peer-native-requests.json` 后在 core 中写入。
- RA Core 工作区 API 使用同一个数据库。原 `ra-core-v1.sqlite` 以只读方式导入，保留激活和操作回执。

`core.sqlite` 保存 tasks、operations、request_keys、interactions、sessions、outbox、Fusion 运行及工作区操作。对外状态继续由旧投影转换。导入、任务更新与对应会话、待答交互、事件扩展在事务内提交。进入原生执行后出现断开，由已持久化的原身份对账。

## 隔离验收

> 历史验收。以下记录包含迁移期实现和对应版本的结果。

六个驱动均通过 PWA 发送、MCP 任务列表和原 ID 读回；六个驱动均有独立的正式软件 MCP 样本。使用各宿主的临时测试项目。Codex、Cursor、Devin、OpenCode 在 lihe，Claude 与 AGY 在 NUC。OpenCode 补测的验收脚本末尾仍引用完整四场景断言，本次补测只执行新建与 PWA 发消息，已分别检查原生消息 ID 和 MCP 终态。

| 旧备份导入 | lihe | NUC |
| --- | ---: | ---: |
| Task | 529 | 127 |
| Operation | 9,490 | 1,924 |
| 请求键 | 7,366 | 1,789 |
| Session | 227 | 97 |
| Outbox 事件 | 532 | 208 |
| Fusion 运行 | 12 | 9 |
| 持久待答交互 / 工作区 API 操作 / 激活 | 0 / 0 / 0 | 0 / 0 / 0 |
| 导入问题 | 0 | 0 |

两台基线备份中的旧文件均通过导入后 SHA-256 复核。离线回归保持 878 项。可替换传输的契约测试入口为 `npm run test:contract`，以 `RA_CONTRACT_ADAPTER` 指定测试适配器。JS 套件 8 项通过。套件用模拟 Driver 验证分开的交互回报 ID；真实原生审批另在实际驱动验收中执行。

| 指标 | JS 结果 | 门槛 |
| --- | ---: | ---: |
| 提交 P95，30 次 | 242.469 ms | ≤ 320 ms |
| 列表 P95，100 次 | 2.411 ms | ≤ 5 ms |
| 空闲 RSS 峰值，3 轮 | 145,200 KiB | — |
| SIGKILL 到 3939 HTTP 恢复 | 1.275 s | 原操作和任务按原 ID 对账 |

强杀用例的 32 次原生调用全部具有唯一 ID，重复派发为 0，原 Task 达到 COMPLETED。证据位于候选树的 `_shots/core-unify/`，NUC 的记录位于隔离树对应目录。

## 正式验收与回滚

2026-12-08（UTC+8），两台通过正式冒烟，运行 `2b01499dc07fa028fbf64c92c998c123a77b2b3c`，产品 SHA-256 `b46d1ef129d0c69ee1456ff5a28af0114434db8dcaccbb12f60d0a694c5cec96`。

| 证据 | lihe | NUC |
| --- | --- | --- |
| 上线时间 | 12:14:06 | 11:47:47.593 |
| 首次通过冒烟的进程 PID | 416324 | 1833303 |
| 正式 MCP 新任务 | Codex，`c9582853-b034-42d5-8c5e-775ff4a6f77e`，`CORE_JS_LIHE_OK` | Claude Haiku，`e371ecc3-2c7f-4da0-a2dd-f779275257e1`，`CORE_JS_NUC_OK` |
| 正式 PWA | 配对和签名会话列表通过 | 配对和签名会话列表通过 |
| 旧账本快照文件数 | 34,682 | 6,924 |
| 导入 Task / Operation / 请求键 | 534 / 9,774 / 7,650 | 128 / 1,955 / 1,820 |
| 导入 Session / Outbox / Fusion | 230 / 537 / 12 | 98 / 209 / 9 |
| 导入问题 | 0 | 0 |

两台的测试会话均已归档，PWA 烟测设备身份已撤销。备份及原始证据在各自的 `~/atest/ra-agent-workspace/ra-core-unify-prod-20261208/`。该目录内 `sha256sum -c snapshot.sha256` 可验证 `source-before.tgz`、`ledger-before.tgz` 与 `ledger-before.sha256`。旧账本文件的导入后哈希复核通过。

lihe 的第一次切换在 12:10:22 开始，正式用户服务的 drop-in 保留旧 `ExecStart=… server/kernel/index.mjs`，覆盖了新版主 unit，导致启动失败。旧 JSON 和导入的 SQLite 均留在原处。用户修正后，核对生效命令、3939、正式 PWA 和原生任务读回。涉及入口迁移的发布须检查 `FragmentPath`、`DropInPaths` 和生效的 `ExecStart`。在打开数据写入前完成核验，备份与回退包含所有被修改的 unit 或 drop-in。

### 对齐数据后回退到 `aa3c37e7`

1. 确认无在途任务，停止 `ra-kernel.service`。保存当前 SQLite 及其附属文件和最新账本目录快照，校验摘要。
2. 对部署目录执行 `sha256sum -c snapshot.sha256`。逐项对照 SQLite 当前数据与切换快照。若 JS 已接收请求，先把快照之后的 Task、原生发送围栏、回执、请求键及相关对象合并回旧存储，再校验原 ID、数量及回执一致。无法证明合并完整时保持停止，使用当前代码恢复服务并保留两份数据，避免旧调度器补发。
3. 数据核对通过后，用 `source-before.tgz` 或已验证的反向补丁恢复旧源码。恢复 unit 和随入口迁移改动的 drop-in，执行 `systemctl --user daemon-reload`。检查旧版实际 `ExecStart` 指向恢复后的旧源码，再启动服务。
4. 检查 3939、PWA 配对与签名会话列表、MCP 原任务及回执读回。保留回退前 SQLite 和两代快照。

## 第三步 · Rust 隔离候选

Rust stable 使用 Tokio、Serde 和 rusqlite。Unix socket 位于权限为 0700 的目录，socket 为 0600。账本沿用现有 SQLite schema，以排他方式打开。Win32 已有 named pipe 接收代码，Node 宿主及 Windows 权限尚待实测。

已接的接口为 `hello`、`get_task`、`list_tasks`、`operation_status`、`submit_task`、`cancel_task`、`approve_task`、`reconcile`、`event_read`、`capacity_snapshot`、`capacity_report`、`dispatch_claim`、`driver_execute`、`driver_observe`、`driver_report`。目前 `retry_task` 只实现拒绝对不确定结果重试的兼容分支。Rust 与 Driver Host 的内部 `driver_checkpoint` 在原生发送前持久化原 Task、Operation、attempt、线程及请求身份。

隔离实机调用直接走 Rust 接口和 Node Driver Host，在临时目录，用只读任务。以下是成功用例中单次冷启动到原生 ACK 的耗时。

| 驱动 | 主机 | 模型 | 新建耗时 | 同一请求重放 |
| --- | --- | --- | ---: | --- |
| Codex | lihe | gpt-6.2-sol low | 3,889.1 ms | 原操作与原 Task |
| Cursor | lihe | 隔离配置原生默认值 | 7,539.1 ms | 原操作与原 Task |
| Devin | lihe | 隔离配置原生默认值 | 2,514.6 ms | 原操作与原 Task |
| Claude | NUC | Haiku | 5,074.6 ms | 原操作与原 Task |
| AGY | NUC | 原生默认值 | 5,419.7 ms | 原操作与原 Task |

Codex 显式继续原会话、一次原生审批和运行中取消也通过。Cursor 和 Devin 首次测试的显式模型值未被隔离原生端接纳，原请求维持 UNCONFIRMED，后续使用原生默认值发起独立样本。AGY 首次隔离环境缺少二进制安装路径，补齐隔离环境的已有路径引用后用独立样本通过。Codex 第一次取消缺原生提交证据，安全拒绝。补齐内部保存的证据后，独立取消样本通过。测试中源凭据文件校验一致，两台正式守护进程未重启。

启动差分用 `cargo build --release --locked --manifest-path crates/ra-core/Cargo.toml` 编译，设置 `RA_RUST_CORE_BIN` 指向构建产物。JS 用 `npm run test:contract`，Rust 用 `RA_CONTRACT_ADAPTER=test/contract/rust-fixture.mjs npm run test:contract`。两边均 8/8。用 `node test/contract/differential.mjs` 对同一序列选定的 13 个观察比对，差异 0。用 `node --test test/contract/rust-recovery.test.mjs` 验证派发围栏和在途回执。测试在模拟 Driver 接收任务后、内核持久化回执前发送 SIGKILL，手动拉起 Rust 并按原 ID 对账，约 23 ms 可连接，只发送了一次。随后关闭 Rust，用 JS 打开同一 SQLite，并按原请求键核对回执、Task 和原生消息 ID。

在同一契约夹具中，最后一次记录的列表 P95 为 JS 0.170 ms、Rust IPC 0.073 ms。夹具采样 RSS 为 JS 131,996 KiB，Rust 路径为 Node 131,180 KiB 加 Rust 4,928 KiB，共 136,108 KiB。这组数字来自小样本测试驱动。正式等效的任务提交 P95 和守护进程 RSS 仍待测。JS 的生产等效隔离基线见上节。

Rust 待补的上线条件包括 Node 生产 `core_impl` 选择及生命周期、五条真实入口的接入、自动会话匹配和持久队列派发、所有 MCP v3 字段及 PWA 回报的差分、其余真实驱动控制场景、同口径性能及生产级自动恢复。两台正式保持 JS。Rust 支持的隔离回退为关闭 Rust 进程后让 JS 独占打开同一 SQLite。生产配置回退须在实现选择器后按该顺序验证。

原始结果位于 lihe 候选目录的 `_shots/core-unify/`，NUC 的结果位于 `~/atest/ra-agent-workspace/ra-core-unify-preview/src/_shots/core-unify/`。阶段二源码切换脚本的修订版 `_shots/core-unify/deploy-core-js-effective-unit.sh` 加了生效 `ExecStart` 与 drop-in 备份检查，已通过 Bash 语法检查及主 unit 和 drop-in 同时覆盖旧入口的夹具测试。

## 第四步 · 提交与上线范围

| 阶段 | 提交 | 结果 |
| --- | --- | --- |
| 单进程收尾 | `4ba6cbd4` | 双机线上验收和服务描述 |
| JS 核心 | `2b01499d` | lihe 和 NUC 正式运行 |
| JS 正式验收记录 | `2b9447c9` | 双机冒烟、导入统计、快照与启动恢复 |
| Rust 隔离候选 | `b29021a6` | 五个真实驱动的新建样本以及隔离强杀、读回测试 |
| 正式上线范围确认 | 本节所在提交 | 两台保持 JS，Rust 正式上线验收待完成 |

最终核对两台的 3939 返回 `{"self":true}`，systemd 为 active、重启计数为 0、正式源码目录为干净的 `2b01499d`。全量回归 878 项通过，原测试无删减，七项静态检查通过。阶段二上线快照可供恢复。恢复单进程旧版前必须对齐当前 SQLite 与旧数据，否则可能丢失操作幂等键。Rust 隔离测试已验证 JS 可读回原 Operation 和任务，正式的 Rust 切换尚未发生。

## Rust 续做 · 调度、宿主恢复与本地 MCP

候选从 `7fbc294d` 继续。产品 SHA-256 为 `662fad060e4521eccc41d218cd51274fd53c48129f3520c2cc1f0f056f091415`。Rust 同事务受理 Task、Operation、请求键和排队意图；领取席位时把原 Task 切到派发态并保存派发边界。设备及应用独立计数，外部来源报告和 Rust 持久任务按会话去重。后台观察释放席位并补派；重启后恢复待派项。已取消的等待项禁止出队，已确认 FAILED/CANCELLED 可用新请求键重试，UNKNOWN 继续沿原回执核对。原生空闲会话复用调用既有 Driver 选择策略，Rust 在发送前核对会话占用。

Node 的执行核心生命周期入口支持在隔离场景选择 `core_impl=rust`。宿主校验 SQLite 单写，监督 Rust 子进程，子进程死亡后重新拉起，提交结果不确定时返回按原请求键查询。隔离真实 Codex 强杀后约 242 ms 自动启动，原 Task、Operation、原生消息均保持。另一次 Codex 用例按项目及模型自动复用，两个意图的原生消息不同，重复请求读回原操作。正式 daemon 的五路切换尚待接线。

本地 MCP v3 在隔离 HTTP 服务上接入 Rust，继续使用 OAuth、参数校验和 v3 结果投影。提交、读 Task、列表、读输出、查询原回执和任务控制现已具备端口。跨入口执行及回执票据仍待接入。lihe 的 Codex、Cursor、Devin 与 NUC 的 Claude Haiku、AGY 均用真实 Driver 通过提交、列表、内容读回和原回执重放。Cursor、Devin、AGY 使用隔离原生默认模型。NUC 候选最初因隔离包缺少依赖启动失败，补齐后发现无窗口 Driver 的空窗口 ID 表示不一致，导致有效原生 ACK 被拒绝。统一空窗口投影后，两项独立新请求通过，旧不确定请求未重发。原始日志和 JSON 分别在两台各自的 `_shots/core-unify/rust-native-{lihe,nuc}-*`。

新增 HTTP 夹具、排队重启与共享席位验证，并保留回执前强杀用例。启动测试入口为 `RA_RUST_CORE_BIN=/path/to/ra-core node --test test/contract/rust-{queue,recovery,mcp}.test.mjs`。双方共享契约各 8 项，选定 13 个观察差分为 0。夹具指标只覆盖契约小样本。正式等效的五入口端到端、提交与列表 P95、两个进程合计空闲 RSS、Windows named pipe 实机以及 lihe 正式切换和回滚均未签收。

## Rust 续做 · PWA、Fusion、Peer、工作区与跨入口回执

候选以 1d73f534 为基线。业务账本继续使用 core.sqlite。Node 保留协议入口、授权和原生 Driver Host。PWA 在原生写入前把 Operation、Task 和会话身份写入 Rust，原有 WebSocket 帧继续由 Node 投影。Fusion 的运行版本、会话绑定与原生操作回执由 Rust 提交，Peer 的原生会话、请求和消息身份也由 Rust 保存。Fusion 编排与 Peer 原生适配仍运行于 Node。工作区授权、使用次数、操作身份和结算都由 Rust 事务处理。MCP、Hub 票据、普通命令回执与 outbox 投递确认均查询原记录。PWA、MCP、Fusion 和 Peer 的持久占用归并到共享席位。Rust 模式阻止旧账本写入。

| 隔离用例 | 结果 |
| --- | --- |
| lihe 原生 Codex、Cursor、Devin、OpenCode | PWA 实际发送，MCP 读到终态和同一个原生消息 ID |
| NUC 原生 Claude Haiku、AGY | PWA 实际发送，MCP 读到终态和同一个原生消息 ID。正式 JS 服务的 PID 与启动代次保持 |
| Fusion + 真实 Codex | 创建原生主会话，Rust 读到绑定和运行版本。再次准备复用同一个会话 |
| Peer 原生处理入口 + 真实 OpenCode | 原生只读任务完成。相同 job ID 重放返回原消息 ID。此用例直接调用 Peer 入站业务处理器 |
| 工作区 API 与跨入口票据 | 契约测试覆盖一次授权额度、撤销、重读、在另一入口查回原 Operation，以及从 Rust 按原事件标识读回 MCP 投递确认 |
| 同库回滚演练 | 隔离环境以同一 SQLite 完成 Rust → JS → Rust。JS 读回工作区操作、Fusion 版本、Peer 会话和 PWA 原生消息，回到 Rust 后读回原 WebSocket Operation。被导入的 JSON 内容哈希保持 |

OpenCode 1.15.5 连接免费模型时，原生端返回 HTTP 426。隔离测试改用 lihe 已有的 1.18.4 与 opencode/big-pickle，新任务完成。原失败请求保留其终态，正式配置保持原样。

重跑入口为 npm run test:regression、npm run test:contract、RA_CONTRACT_ADAPTER=test/contract/rust-fixture.mjs npm run test:contract。设置 RA_RUST_CORE_BIN 后还可运行 node --test test/contract/rust-{entry-journals,mcp,queue,recovery}.test.mjs 和 node test/contract/differential.mjs。原始数据在 lihe 候选的 _shots/core-unify/ 与 NUC 的 ~/atest/ra-agent-workspace/ra-core-unify-preview/five-entry-rust/_shots/core-unify/。

### 同口径压测

同一隔离协议夹具预置 534 条终态历史，测量 30 个提交、100 次列表、3 次空闲 RSS，以及运行中强杀整个服务后按原 ID 恢复。

| 指标 | JS | Rust | 阈值 |
| --- | ---: | ---: | ---: |
| submit_task 到 ACKNOWLEDGED P95 | 244.596 ms | 157.914 ms | ≤ 320 ms |
| list_tasks P95 | 2.856 ms | 2.640 ms | ≤ 5 ms |
| 空闲 RSS 峰值 | 153,088 KiB | 152,696 KiB | ≤ 276,000 KiB |
| SIGKILL 到 HTTP 恢复 | 1.275 s | 1.305 s | ≤ 2 s |
| 原生发送、唯一消息、重复 | 32、32、0 | 32、32、0 | 重复为 0 |

带历史的 Rust 首次列表 P95 为 8.181 ms。加入由 SQLite 事务更新失效标记的任务索引后为 3.171 ms，再复用同一授权和过滤条件的列表页后为 2.640 ms。正式切换前的历史负载和恢复证据分别在 _shots/core-unify/js-entry-history-performance.json 与 rust-entry-history-performance.json。候选产品内容 SHA-256 为 0a01c6df6bcdb644921358eadcda00cb0952956e0274e1ce0993636e2d27045a。Rust 发布二进制 SHA-256 为 a6403c13c3e493c022cb8de6a5f78e5da34a64777f85d383aef2dd0a52e8c5a0。

### lihe 首次 Rust 正式切换和回滚

首次 Rust 正式提交为 3795c00e88716ef155f17751be89838b12f7a39e。PWA 版本 v603，监听者仍为 ra-kernel.service，HTTP 端口 3939。以下时间均为 2026-12-08（UTC+8）。

| 时间 | 正式结果 |
| --- | --- |
| 14:02:04 | lihe 切换前停机校验通过。活动 Task、Fusion、Peer 均为 0，SQLite quick_check 为 ok。源码、账本归档和哈希校验通过 |
| 14:02:24 | Rust 通过 3939 与进程健康检查。签名 PWA 配对和会话列表通过，临时测试身份已清除。正式 MCP 的 Codex 只读任务完成 |
| 14:03:17 | 停 Rust，使用同一版本的 JS 打开原 SQLite。按原 client_request_id 查询，Operation、Task、原生消息 ID 和 COMPLETED 状态均相同 |
| 14:03:55 | 恢复 Rust。重放原请求获得原 Operation、Task，查询仍为 COMPLETED。再次通过签名 PWA 冒烟，临时测试身份已清除 |

正式只读用例的 Operation ID 为 cee89c22-ec05-4fbb-96d1-8d8ea5e86728，Task ID 为 f347b2a7-7ffc-4530-871d-f3d6a1a54430，输出为 RA_RUST_PRODUCTION_SMOKE_OK。正式 lihe 最终 Node PID 646673、Rust PID 646697，服务重启计数为 0。NUC 正式 JS 提交仍为 2b01499d，PID 1833303，端口 3939 正常。

交付目录为 lihe 的 ~/atest/ra-agent-workspace/ra-core-unify-rust-prod-20261208/。source-before.tgz、ledger-before.tgz、ledger-before.sha256 和 snapshot.sha256 提供快照与校验，包含 34,683 个可恢复的正式文件。恢复 Rust 后复核了 34,660 个旧账本文件，哈希全部一致。首次上线的可执行文件 `ra-core` 保存在该目录，当时 `95-core-implementation.conf` 指向此文件。

### 操作回滚

1. 先核对 lihe 没有活动任务。通过 systemd-run --user 从独立单元执行交付目录中的 deploy-rust.sh rollback。脚本停止服务、校验 SQLite 和活动记录、移除 Rust 环境的 drop-in，再启动 JS。
2. 保留当前 core.sqlite。用 MCP 的 operation_status 按原 client_request_id 核对 Task、Operation 和原生消息 ID，并读取 PWA 签名会话列表。
3. 要恢复 Rust，确认空闲后从独立单元执行 deploy-rust.sh restore-rust。同一数据库继续使用。若需恢复旧源码，先确认 JS 对当前数据库的读回通过，再依交付目录的 backward.patch 或 source-before.tgz 恢复到 2b01499d。源码和账本快照须先用 snapshot.sha256 校验。只有恢复故障数据时才取用账本归档，避免覆盖切换后收到的任务和回执。

### lihe 正式链路复验与 Fusion 修复

2026-12-08（UTC+8），lihe 运行 Rust 3795c00e，NUC 运行 JS 2b01499d。正规签名 Peer 与工作区授权沿用两台已有的互信。测试工作区和授权只覆盖临时目录，结束后撤回两边临时授权并归档测试登记。正式服务和 NUC 部署未重启或切版。

| 链路 | 正式证据 |
| --- | --- |
| Peer | NUC 走签名 Peer HTTP 入口在 lihe 发出只读 OpenCode 请求。原生历史恰好 1 条用户消息，重放返回原 job ID 和消息 ID，原生任务为 completed。首次因测试目录正好是工作树根被拦，原记录确认 submission=none 后，才以新 job ID 复测。两个临时 Peer 会话均已关闭 |
| 工作区 API | lihe 配对 PWA 绑定真实 Codex 会话后，通过正式工作区 API 读 NUC 测试文件。重放、work 和 links 读回同一 Operation ID，授权使用次数为 1，测试授权已撤销 |
| Fusion | 创建重放读回原工作台。真实绑定的 Codex 线程只收到一条 PWA 用户消息，重放时 PWA 返回同一原生消息 ID，Fusion 历史读回模型输出。Rust 工作台账本却在记录该轮次时返回 native_session_claimed，工作台写入受阻 |

Fusion 修复候选 fbc918be 仅允许工作台记录已经被原生 Driver 接受的主会话轮次。Rust 核对工作台主 Binding、应用、原生会话、已接受状态以及 turn 和 message ID。Fusion 自己要派发的新任务仍受现有席位冲突校验约束。新增用例在 PWA Task 仍占席时验证已观察的同一个会话只算 1 个席位，缺少原生消息 ID、绑定不匹配及独立调度仍被拒绝。Rust 定向回归 5/5，项目回归 878/878，静态检查通过。隔离真实 Codex 两次在原生 MCP 工具清单查询时超时，均未进入此次新增用例的真实派发阶段。正式继续运行 3795c00e，修复包和正反向补丁在 _shots/core-unify/prod-e2e-20261208/fusion-hotfix-candidate/，待真实隔离复验后再安排上线。

归档或确认关闭的测试会话为 lihe 9 个、NUC 13 个，lihe 另关闭本轮 2 个临时 Peer 会话。只处理了可核对且空闲的测试对象。两份未移除的 Fusion 测试工作台保留原账本记录，原生测试 Codex 会话已经归档。

首份有效观察没有发现窗口内的 UNKNOWN 或重复原生消息 ID 候选，Rust 子进程自动重启日志为 0。观察停止结果见 [lihe 24 小时观察收尾](#lihe-24-小时观察收尾)。

## Rust 二进制安装、握手和 SQLite 持久性

在目标提交的干净 Git 工作树构建 `cargo build --release --locked --manifest-path crates/ra-core/Cargo.toml`，计算产物的 SHA-256。使用 `scripts/deploy/install-rust-core.sh <正式工作树> <ra-core 产物> <产物 SHA-256>`。脚本核对哈希和二进制的完整 Git 提交，将产物安装到 `~/.local/share/remote-agent/bin/ra-core-<8 位提交号>`，原子更新 `ra-kernel.service.d/95-core-implementation.conf`。正式切换由独立 systemd 用户单元执行，待在途任务清空后停机，备份原 drop-in、源码和账本，再切换提交、安装产物、执行 `systemctl --user daemon-reload` 并启动。使用 IPC `hello`、实际子进程路径、HTTP / MCP / PWA 冒烟完成核验。按部署前记录的提交和 drop-in 一起回退，使用同一 SQLite。备份文件用于账本恢复演练或完整性故障处置，普通回退继续用现场数据库与 WAL。

构建时把 Git 完整提交编入 Rust，`hello.build_commit` 返回同一值。Node 从代码所在 Git 工作树读 HEAD，先核对产物，再验证握手。Rust 在首次打开账本前也校验 Node 传入的预期提交。无匹配提交时 Rust 模式启动失败并打印错误。已经导入的数据由 Node 以只读模式检查，首次导入由既有事务路径初始化。Rust 写连接使用 WAL、`synchronous=FULL`、`busy_timeout=1000 ms`，延续现有单写者边界。线上 PRAGMA 取自 Rust 自己的写连接，由 `hello.sqlite` 报告。备份取停机一致点并包含存在的 SQLite 辅助文件。

`npm run test:contract` 和 Rust adapter 共用测试用例与观察值，`node test/contract/differential.mjs` 按名称逐个比对同一组用例。覆盖 Task 和 Operation 的完整合法、非法迁移矩阵，与请求键、分别审批、取消、跨入口席位、排队顺序、强杀对账及一次性导入。SQLite 写入中途强杀测试另由 `cargo test --locked --manifest-path crates/ra-core/Cargo.toml` 执行，核对数据库完整性、已提交控制记录和未提交对象全量回滚。

### lihe 正式安装验收

`refactor/core-unify` 的实现提交为 `f3e2c9f70acd2b214d7800d523c0e4fddc7fe9a0`。lihe 基于首个 Rust 正式版本冻结本轮安装与契约加固，实装提交 `363a1706beb509a43a964873f43a6d9150f2f292`。Fusion 候选修复 `fbc918be` 仍待原生复验。两份提交分别在干净的隔离工作树验证。

| 验收项 | 实现提交 | lihe 冻结提交 |
| --- | --- | --- |
| `npm run test:regression` | 878/878 | 878/878 |
| JS / Rust 共享契约 | 各 148/148 | 各 148/148 |
| 逐用例差分 | 148 项，差异 0 | 148 项，差异 0 |
| Rust 专项与静态检查 | 6/6，七项检查通过 | 5/5，七项检查通过 |
| SQLite SIGKILL 一致性 | 通过 | 通过 |

2026-12-08 15:23:59（UTC+8）lihe 正式服务从 `/home/lihe/.local/share/remote-agent/bin/ra-core-363a1706` 启动通过，15:25:09 确认。生效的 drop-in 为 `ra-kernel.service.d/95-core-implementation.conf`，`RA_CORE_IMPL=rust`，`RA_RUST_CORE_BIN` 指向上述路径。产品内容 SHA-256 为 `fe4a6dc2be72783338f155d3522beffdf3b9577dd3a7d9fe82f39efbc783adcc`，二进制 SHA-256 为 `7b6b9c9e54d61ab34fcf4b00bb1a497b0bc82f4e4991a16d3571b34f64a2bd0f`。生产 IPC `hello.build_commit` 与源码提交相同。Rust 写连接返回 `journal_mode=wal`、`synchronous=2 (FULL)`、`busy_timeout=1000 ms`。NUC 使用 JS `2b01499dc07fa028fbf64c92c998c123a77b2b3c`。

切换前等待正在运行的原生任务结束。停机后活动 Task、Fusion、Peer 均为 0，`PRAGMA quick_check` 为 `ok`，切换前源码及 34,684 个账本文件的可恢复快照通过校验。正式 3939、PWA 配对及签名会话列表通过，临时配对身份已撤回。切换前的 MCP Task `f347b2a7-7ffc-4530-871d-f3d6a1a54430` 保留原 Operation 和原生消息 ID。切换后新提交的 MCP Task `9f668474-4236-4d16-89a5-8db07beec7e5` 完成，原键重放保留 Task 和 Operation，Codex 原生记录中只有一条对应的用户消息。测试会话已归档。验收后服务自动重启计数为 0。

原始证据在 `_shots/core-unify/installed-rust-20261208/`，包括 `release.txt`、`hello-wal-confirmed.json`、`mcp-smoke.json`、`native-smoke-count.json`、`pwa/pairing-evidence.json` 及两份回归和差分日志。回滚使用同目录的 `backward.patch` 和 `core-implementation-before.conf` 恢复 `3795c00e` 和原二进制路径，保留现场 SQLite 与 WAL。切换和自动回退入口为 `switch-release.sh`，源码和账本备份见 `snapshot.sha256`。

### Fusion 席位修复实机复验

2026-12-08（UTC+8），基于 lihe 正式 `363a1706` 冻结 `e8c98028b7da735844c0543c81947b40b4fca50f`，仅叠加 `fbc918be`。Node/PWA 产品指纹保持 `fe4a6dc2be72783338f155d3522beffdf3b9577dd3a7d9fe82f39efbc783adcc`，现有指纹范围为 Node/PWA 源码。Rust 二进制 SHA-256 为 `5232ea952bea0d4b250e9b3c07416b83fa3bf3350ef3aee59b1b44a9711656ce`。回归 878/878，JS 与 Rust 共享契约各 148/148，148 项差分一致，Rust 专项 6/6 和七项静态检查通过。

隔离 RA 使用独立签名身份、账本与单席 Codex 配置，通过 lihe 的真实 Codex App Server 创建测试会话。全新隔离 Codex profile 的原生工具清单查询仍超时。改用现有 App Server 后，工作台通过完整原生绑定与工具清单确认。

| 检查 | 实机证据 |
| --- | --- |
| 同一活跃轮次 | PWA 为 ACKNOWLEDGED，Fusion 为 running。两条记录的线程、轮次和消息 ID 对齐，Rust 实测 1/1 席。PWA 同键重放保留原消息 ID |
| 同会话独立 Fusion 预留 | 在同一真实 PWA 轮次活跃时调用隔离账本的 Fusion 预留边界，返回 `native_session_claimed` |
| 独立跨会话派发 | 满席返回 `dispatch_capacity_full`。通过签名 MCP 另交真实 Codex Task `40d4bcb4-dbfa-4ad0-8aad-2755f706ebe1`，满席时为 QUEUED，尚无原生轮次。原轮次结算并释放后，同一 Task 完成 |
| 原生历史 | 两个会话各仅一条对应用户消息。排队 Task 的原生消息在原轮次结算后 5.639 秒写入。终了席位为 0，两条测试会话已归档 |

证据在 `_shots/core-unify/fusion-formal-20261208/` 的 `candidate-native-evidence.json`、`candidate-native-order.json` 及发布验证日志。正式切换记录见下节。

### lihe 正式上线 Fusion 席位修复

lihe 于 2026-12-08 16:01:57（UTC+8）正式切换至 `e8c98028b7da735844c0543c81947b40b4fca50f`，16:02:32 确认。产品指纹 `fe4a6dc2be72783338f155d3522beffdf3b9577dd3a7d9fe82f39efbc783adcc`，Rust 二进制 SHA-256 `5232ea952bea0d4b250e9b3c07416b83fa3bf3350ef3aee59b1b44a9711656ce`，生效路径 `/home/lihe/.local/share/remote-agent/bin/ra-core-e8c98028`。

正式 PWA 通过配对与签名会话列表。真实 Codex 在 PWA 为 ACKNOWLEDGED、Fusion 为 running 时读到相同轮次 `01a254ac-8fad-7560-b85e-8ade991f2ef1`。PWA 同键重放保留原消息 ID，Fusion 账本只有一个对应 attempt，原生历史只有一条对应消息。旧 Task `f347b2a7-7ffc-4530-871d-f3d6a1a54430` 仍可读回原生身份。新建测试工作台已停止，测试原生会话已归档，临时配对身份已撤回。正式 IPC 校验 `hello.build_commit`、WAL、FULL 和 1000 ms busy timeout。

切换使用 `_shots/core-unify/fusion-formal-20261208/` 下的冻结包和可回退快照。该目录中的 `formal-proof.json`、`pwa/pairing-evidence.json`、`hello-wal-confirmed.json`、`formal-native-cleanup.jsonl` 和 `snapshot.sha256` 保存验收证据。回退点为 `363a1706` 和上一版 drop-in。NUC 本轮保持 JS。

### lihe 24 小时观察收尾

2026-12-08 14:32:38（UTC+8）启动小时采样。当天 16:04 按指令停止观察服务、定时器和收尾服务，相关单元均为 inactive，独立定时复查已暂停。原始文件保留三条采样，其中两条有效、首条因 journal 查询返回错误。有效样本 HTTP 正常，未检出 UNKNOWN 或原生消息 ID 碰撞候选，完成任务列表均有截断。样本跨度约 59 分钟。原始文件仍在 `_shots/core-unify/prod-e2e-20261208/observe.jsonl`。

## 阶段一架构收尾

开发基线实际为 `5c21c520`，包含指令所列 `da3e98a6` 和后续 Fusion 验收。lihe 正式 `e8c98028` 与 `fbc918be` 的稳定补丁 ID 一致。2026-12-08 16:04、16:12、16:19、16:27、16:34（UTC+8）采样的 Rust 均为 PID 836909、RSS 49,548 KiB、FD 12。数据库 60,882,944 字节，WAL 8,804,472 字节，NRestarts 为 0。Node PID 836884 的 RSS 为 268,800–350,176 KiB，FD 42–46。短时采样未观察到 Rust RSS、FD 或 WAL 持续增长，证据范围限定于该窗口。原始样本在 `_shots/core-unify/evolution-20261208/health.jsonl`。

- Core 以外部发送、Operation CAS、文档修订和授权额度等通用 RPC 处理持久化。Node 解释 PWA 帧、Peer 作业、Fusion 观测和工作区动作。Fusion 文档和 legacy 投影同事务更新，工作区授权使用现有兼容表。旧 JS 路径可以读到已有协议形态和原回执。兼容代码仍知道旧表与席位活动的格式。
- Git 工作树继续校验源码提交。无 Git 发行物由 `scripts/deploy/build-rust-release.sh <产物.tar.gz>` 从干净工作树打包。二进制绑定完整提交和清单 SHA-256，Node 在打开账本前逐个核对随包运行源码文件摘要，并核对握手。Linux 常规短调用复用空闲 IPC 客户端，列表使用独立连接。SQLite WAL 持续启用 FULL，运行时使用单写连接及独立的只读快照连接，阻塞 I/O 在 Tokio 阻塞线程执行。
- SQLite 任务索引保存列表所需字段，按设备、作用域、项目和状态筛选。高频原生线程和消息字段有表达式索引。已有 JSON 继续无损保存，事务内更新索引，列表只解析当页所需的完整对象。
- Windows 选用 Node 与 Rust 子进程继承的双向管道。核心 RPC 和 Driver 回调在同一传输上以独立信封区分，进程间端点随子进程退出回收，保留 Windows 传输守卫。Linux 合同与 Windows 实机覆盖该传输的握手、重启、队列和回调。
- 本轮候选保留 JS 与 Rust 两条写实现，以及同账本回退。必须先关闭阶段一的离线、实机和正式对齐门禁，再做阶段二三机物理快照和 Git 归档，之后才进入写路径退役。

### 阶段一验收记录与门禁

候选 `1156863700becd802574653343ee657e8bda0a74`，产品 SHA-256 `bfd474f4c8c30da02d779bfb4c53d2437d52c32cbdb7fb4879d054d5b45527b6`。Linux socket 与 stdio 均已通过同一组排队、席位补位、重启和原请求重放断言。WAL 写连接被事务占用时，独立只读连接仍可完成列表查询。隔离账本的 SQLite 中途 SIGKILL 测试通过，已提交记录可读，未提交记录回滚。JS 与 Rust 共享契约各 148/148，148 项逐用例差分为 0。冻结提交的 `npm run check` 通过，全量离线回归 878/878、Rust 专项 10/10、`cargo test` 2/2。

无 Git Linux 发行包 `ra-core-linux-11568637.tar.gz` 已实测两种传输启动。源码增改测试在打开数据库前被拒绝。Windows x64 GNU 交叉构建生成 PE32+，SHA-256 `543f6d229141f9919ed86910a7b50a221b766faecfb4cd1f9f24f6328d57c17b`。Windows 连接器的 describe、设备和 Agent 查询均报 MCP `-32603`，未获得实机。Windows 待查常规用户启动和继承句柄边界、真实 Driver 新建发送与审批取消、崩溃后原 ID 恢复，以及 PWA/MCP 与跨机回执冒烟。

lihe 的候选真实 Codex 隔离验收中，PWA 和 Fusion 对齐同一个原生轮次，1/1 席。独立 Fusion 预留返回 `native_session_claimed`，跨会话提交遇到满席后排队，沿原 Task ID 完成。重放不增加原生消息，终了席位为 0，两条会话均已归档。lihe 正式 PID 与运行提交在隔离测试期间保持。

| 534 条历史任务与模拟 Driver 的同口径压测 | 上一 Rust 基线 | 阶段一候选 |
| --- | ---: | ---: |
| 提交 P95 | 157.914 ms | 142.480 ms |
| 列表 P95 | 2.640 ms | 2.623 ms |
| Node + Rust 空闲 RSS 峰值 | 152,696 KiB | 153,820 KiB |
| SIGKILL 到 HTTP 可用 | 1.305 s | 1.311 s |
| 原生发送数 / 重复派发 | 32 / 0 | 32 / 0 |

候选隔离 SQLite 主库 2,809,856 字节，WAL 4,152,992 字节，旧基线未采集可直接对照的 WAL。原始证据、发行包、Windows 编译产物与校验均在 `_shots/core-unify/evolution-20261208/`。

初次三机对齐在 NUC 的跨机原生派发上触发回退。下文保留故障和回退实录，修复后正式状态见 [8477ff1d 正式对齐与退役前归档](#8477ff1d-正式对齐与退役前归档)。

### 三机对齐与 NUC 跨机派发门禁

用户确认全部以 lihe 候选源码为准。发布提交 `58cb4cd097837a63eb67e005c848b8f30637ddf7`，产品指纹 `e338f71c47d9e4db11de174f3c2c17e5584cfe2866aaaa8075a2ee711ae551d6`。三机发布及回退资料分别位于各机 `~/atest/ra-agent-workspace/core-unify-stage-one-58cb4cd0/`，lihe 使用其 `lihe/` 子目录。以下时间为 2026-12-08 UTC+8。

| 主机 | 正式记录 | 原地保护与验收 |
| --- | --- | --- |
| lihe | 19:02:13 启动 Rust，19:05:03 确认，PID 1067612，NRestarts=0 | 安装 `~/.local/share/remote-agent/bin/ra-core-58cb4cd0`。签名 PWA 与 Fusion 同一原生轮次，重放只有一条原生消息。真实 MCP Codex 完成并保留原回执。两条测试会话已归档。与切换前快照逐字节比对，22 条历史 UNKNOWN Task 和 32 条 UNKNOWN Operation 无变化。 |
| sysu | 19:08:38 启动 Rust，确认返回 0，PID 7473，NRestarts=0 | 正式服务指向独立的 lihe 同源工作树。原目录 110 项已跟踪与 15 项未跟踪改动归档到 `rollback-source/`。旧设备、配置、任务和操作记录逐项校验一致。MCP 与 lihe→sysu 签名命令通过，原键重放命中原回执。 |
| NUC | 试切 PID 1907635。随后回退到 JS `2b01499d`，恢复 PID 1908451，NRestarts=0 | Claude Haiku、AGY 直连完成。双向签名命令通过。lihe 转发原生 AGY 派发返回 `kernel_unavailable`。回退脚本的首次健康探针超时，随后经 3939、实际源码提交和服务状态证实恢复。切换前后四项保护摘要均一致。 |

Rust IPC 核验 `journal_mode=wal`、`synchronous=2`、`busy_timeout=1000`。NUC、sysu 各自离线契约差分 148 项、零差异。sysu 的 JS 夹具第一次碰到已运行的本机 OpenCode 服务，复跑时将原生端口限定为空闲回环端口。切换回退用快照已校验，lihe 与 NUC 分别归档 34,686 与 6,926 条可恢复账本文件，sysu 归档 17,471 条。NUC 和 sysu 的切换前 SQLite 通过物理备份与完整性检查。最终退役前备份尚待阶段二。

AGY 跨机失败定位到签名直连 `/api/peer-agent` 缺少 Rust Task Port。修复将已认证的对端、工作区根和原请求身份沿入口传给 Rust，并补用例验证路径越界拒绝与原键重放只派发一次。修复提交 `8477ff1d` 通过回归后完成正式复验。

### 8477ff1d 正式对齐与退役前归档

正式源码为 `8477ff1d4b168e611db40d6878d7986a5c864099`，产品指纹 `c25108397811f06e74635e108ed117432b4ed3000ad1beb5d85026e7e03cdc02`。Linux 二进制 SHA-256 为 `5408a9bfbbdd2204b0b1190def8a070605f3cd4e44dc65455b5d2f482d1b5bed`，Windows PE SHA-256 为 `6312c5cbfcbfabb2e90f9405ccf352c6c2132c190846c75627a279629c3ccae1`。

| 主机 | 正式启动时间（UTC+8） | Node PID | NRestarts | 复验 |
| --- | --- | --- | --- | --- |
| lihe | 2026-12-08 19:25:47 | 1105097 | 0 | PWA 签名配对、Fusion 同轮对照和单条原生消息。NUC→lihe 的签名 Codex 完成，复用原 Operation `89f4f5d3-3e2b-4703-8ba0-5d5309099db4`。 |
| NUC | 2026-12-08 19:23:18 | 1910730 | 0 | lihe→NUC 的签名 AGY 任务完成并重放同一 Operation `6f3aeb74-1df1-40a3-a8d6-9ab84f649fe5`。Haiku 直连通过。四项保护摘要相同，2 条旧 UNKNOWN Task 和 13 条旧 UNKNOWN Operation 无变化。 |
| sysu | 2026-12-08 19:25:47 | 9099 | 0 | lihe→sysu 签名命令完成。旧 JS 源码改动归档在原切换交付目录的 `rollback-source/`。本次比对旧账本中各 1 条 UNKNOWN Task 和 Operation 内容未变。 |

三台 3939 健康，生效二进制均为 `~/.local/share/remote-agent/bin/ra-core-8477ff1d`。IPC 拿到 SQLite WAL、FULL 和 1000 ms busy timeout。切换后抽样 WAL 分别为 lihe 11,317,672、NUC 910,552、sysu 4,120,032 字节。lihe 的 QA 配对已撤销，Codex 测试会话均已归档；NUC 测试 AGY 已关闭，Haiku 会话已归档。

最终候选静态检查通过，Linux 全量回归 880/880，Cargo 2/2，Rust 专项 11/11。初次全量运行触发 Devin 的延迟控制用例失配，之后通过。较深临时路径上的复跑超出 Unix Socket 路径限制，改回指定验收目录后整套通过。Linux 与 Windows 的 JS、Rust 契约各 148 项、零差异。Windows 精确构建 Rust 专项 3/3，签名直连测试与真实 Codex 拒绝审批及崩溃恢复通过，原生审批回执 `7dea8ad7-cfe2-4e95-b6b4-a372655cfc3a` 为 ACCEPTED，任务为 CANCELLED。

同口径 534 条历史任务压测中，从 `58cb4cd0` 到 `8477ff1d`，提交 P95 为 142.785 → 140.925 ms，列表 P95 为 2.549 → 2.590 ms，Node+Rust 空闲 RSS 峰值为 155,292 → 149,876 KiB，WAL 为 4,152,992 → 4,177,712 字节，强杀到 HTTP 恢复为 1.570 → 1.432 秒。32 次模拟派发对应 32 条唯一消息，强杀后仍通过原 ID 对账。复测没有重启正式服务，证据在 `approval/peer-route-fix/frozen/benchmark-linux.json`。

阶段二 Git 本地保留标签 `core-unify-dual-20261208-8477ff1d` 与只用于留存的分支 `archive/core-unify-dual-20261208-8477ff1d`。只读 `dual-core.bundle` 位于 lihe 的 `~/atest/ra-agent-workspace/core-unify-git-archive-8477ff1d/`。已核对 SHA-256，并在临时 Git 库复原分支、标签和双内核源码。

三台分别在本机 `~/atest/ra-agent-workspace/core-unify-archive-8477ff1d/` 保存 `source.tgz`、一致性的 `core.sqlite`、`ra-core`、systemd 单元及全部 drop-in。各机 `SHA256SUMS` 全部通过，备份数据库均通过 `PRAGMA integrity_check`。快照行数为 lihe 575 Task / 10,905 Operation，NUC 133 / 2,127，sysu 2 / 5,926。

回退使用归档中的提交、匹配的 `ra-core` 与对应机器的 systemd 配置。先用 `sha256sum -c SHA256SUMS` 校验，使用现有切版脚本的停机与在途检查，恢复源码和对应 drop-in，再重载并启动同一用户单元，验收 3939 与 IPC。普通回退继续使用该机现场 SQLite 和 WAL。只有现场账本发生完整性故障时才使用这里的 SQLite 快照。阶段一试切的独立回退记录位于各机 `~/atest/ra-agent-workspace/core-unify-peer-route-retry/`，lihe 在 `lihe/` 子目录。

阶段一正式验收和阶段二归档均已闭环，用户已批准直接进入退役。

### Windows 实机复验

2026-12-08，现有 ra-win 中继以 `feature/ra-peer-tasks` 的 `78030bc0` 提供访问。候选在 Windows x64 独立工作树、隔离用户数据及回环 HTTP 下验证。现有 RA 的工作树、正式中继、配对和账本保持原有部署。候选 `c39250e6` 的产品指纹为 `8acf64bfe2b3014fd0ace532421657353124427e1a9ad3457c20c1a60542d237`，Windows PE SHA-256 为 `bce5797b5af612be117cf6cf72f2aad197d81f3d7161ffce74a0088da87db0e6`。

- `5e0e4b8f` 统一 Windows 本地盘项目路径和作用域，复用现有路径解析守卫，保留 UNC 输入防护。原发送崩溃恢复契约在 Windows 使用 stdio。实际 Rust Windows 测试 3 项通过，覆盖本地路径、强杀中途写事务和原提交记录完整性。
- `5a7d91ec` 在夹具退出时关闭诊断数据库。`70985c9b` 由 Windows 测试父进程等子进程退出后删除隔离目录，解决 SQLite 仍持有文件句柄时触发的 EBUSY。Linux 和 Windows 的 JS/Rust 共享契约各 148/148，Windows Rust 专项 5/5，双方差分均为 148 项零差异。Linux 另通过 Rust 专项 10/10、`cargo test` 2/2、静态检查和全量回归 879/879。
- 以 Windows 当前账户实测候选 Node 与 Rust 的继承管道。握手提交与源码一致，拒绝旧 socket 传输，PRAGMA 显示 `journal_mode=wal`、`synchronous=2`、`busy_timeout=1000`。Node 只读连接拒绝写入。强杀子进程后启动代次变化，原数据库正常重新打开。
- 测试进程沿用 Windows 已有的系统代理，未修改系统设置。真实 Codex 的 MCP 派发走到 COMPLETED，原键重放返回同一 Task 和 Operation。签名 PWA 派发重放返回同一条原生消息。原生取消走到 CANCELLED。派发后强杀 Rust，约 225 ms 恢复握手，原 Task、Operation 和原生消息 ID 一致，任务最终完成。
- `c39250e6` 在 Codex 核验项目目录后，保留请求中的路径表示，避免 Windows 会话目录的等价写法导致 `binding_mismatch`。真实 Codex 在同一线程完成第二个任务，第二条消息具有独立的原生消息 ID，重放仍命中同一操作。
- `0d77acd1` 让 Rust 在原生送出延迟确认的审批前记录请求、轮次和命令项。按原 Operation 查询会核验准确的原生命令结果，强杀 Rust 后仍沿原 ID 对账。缺失证据、错误的消息或轮次、以及不同命令项或决定都保留 UNCONFIRMED。历史 UNKNOWN 记录保持原有内容。
- `58cb4cd0` 处理 Windows Codex 只提供 `cancel` 的审批选项。App Server 按原 `requestId` 和会话回送 `serverRequest/resolved` 后确认拒绝回复，任务单独核验到 CANCELLED。Windows 冻结候选实测原审批 Operation `afcd4dfb-dc03-4578-8ed2-e8885c7ce381` 为 ACCEPTED，按原请求键与回执 ID 查询一致，重复回答返回 `native_approval_not_current`。Windows 契约 148 项差分为 0，Rust 恢复专项 2/2。Cursor 和 Devin 的窗口投影仍无可用会话。
- 冻结候选 `58cb4cd097837a63eb67e005c848b8f30637ddf7` 的产品 SHA-256 为 `e338f71c47d9e4db11de174f3c2c17e5584cfe2866aaaa8075a2ee711ae551d6`，Windows PE SHA-256 为 `c8f7523fd7ac85f7e75dfee7e5ee0908a4b152a51a8bcbd4e6acdba09f061e2f`。Linux 静态检查、Cargo 2/2、Rust 专项 11/11、回归 880/880 全通过，双内核共享契约各 148/148，差分为 0。回执摘要与构建材料在 `_shots/core-unify/evolution-20261208/approval/final/`。

冻结候选 `58cb4cd0` 在 lihe 使用同一隔离测试口径复测。提交 P95 由 142.480 ms 到 142.785 ms，列表 P95 由 2.623 ms 到 2.549 ms，Node 与 Rust 合计最高空闲 RSS 由 153,820 KiB 到 155,292 KiB。WAL 为 4,152,992 字节，32 次原生模拟发送对应 32 条唯一消息。强杀至 HTTP 恢复为 1.570 秒，按原 ID 对账成功。正式进程 PID 与重启次数在测试期间保持。性能、候选校验清单及 sysu 路径比对在同一 `approval/final/` 证据目录。

### Android 测试客体

按后续授权，rong 用既有 KVM 运行隔离 AVD `ra-phone-qa`。Android 35 x86_64，ADB `emulator-5568`，启用独立的回环 ADB 服务。已核验系统启动、打开设置和回主页。Android 客户端由候选的 Android 源码子树构建，APK SHA-256 为 `20fec0ad3a539342fde5785cd34fe6911ddecab44eec627e03564f8864e955f2`，ADB 安装成功，主 Activity 已前台启动。签名 HTTPS 远控链路尚未验收。此期间 rong 未部署电脑端 RA 中继。

## JS 写入退役

保留 `import-legacy.mjs` 的一次性导入。历史 JSON、旧 workspace SQLite 和原 UNKNOWN 记录保持可读。Fusion 从旧 `fusion_runs` 导入 `documents` 后由 Rust 只更新 `documents`。退役候选、剩余 JS 状态机迁移与正式部署状态见 [当前交接](../../HANDOFF.md)。

## 回退顺序

1. 在目标机确认用户服务名、实际工作目录和 DropInPaths。进入 `~/atest/ra-agent-workspace/core-unify-archive-8477ff1d/` 运行 `sha256sum -c SHA256SUMS`。准备原主机的源码目录、`ra-core-8477ff1d` 与 `systemd/` 快照。
2. 核查在途任务和原生进程，通过独立的 systemd 用户单元运行切换。记录当前工作树、二进制及 drop-in，并在当前服务停止后保留现场账本一致性备份。
3. 从退役版本回到 `8477ff1d` 前，在服务停止且完成现场备份后执行下方 Fusion 投影重建。再将服务工作目录、可执行入口和 Rust 二进制恢复为 `8477ff1d` 对应配置。普通回退继续使用现场 SQLite 及其 WAL，保留现场数据的配对和密钥。NUC 恢复前后对比四项保护配置摘要。
4. 用 `systemctl --user daemon-reload` 重新载入配置并启动相同用户服务。核对 3939、Node 与 Rust PID、版本握手、WAL/FULL/1000 ms 及历史 Task、Operation 和 UNKNOWN 记录。现场账本出现完整性问题时单独保全现场副本，再从已校验的快照恢复。

回退至 `8477ff1d` 时，旧 Rust 会在启动时从 `fusion_runs` 重建工作台投影。以下语句把现场最新工作台投影拷入其旧入口，只作用于 Fusion 兼容表及对应导入标记。执行前验证文件路径与快照完整性，执行后再次运行 `PRAGMA integrity_check`。清理导入标记允许再次升级时导入回退期间产生的更高修订。

```sql
BEGIN EXCLUSIVE;
INSERT INTO fusion_runs (id, payload)
SELECT key, payload FROM documents WHERE collection = 'workbench-v2'
ON CONFLICT(id) DO UPDATE SET payload = excluded.payload
WHERE fusion_runs.payload <> excluded.payload;
DELETE FROM core_metadata WHERE key = 'workbench_documents_imported_v1';
COMMIT;
```


## ae4ab280 四机灰度

正式灰度回执与保留的门禁见 [当前交接](../../HANDOFF.md)。三台 Linux 分别以新的 `zz-core-retire-ae4ab280.conf` 使用 `ra-core-ae4ab280`，先前生产的单元和 drop-in 保留。lihe 直接切正式 Git 工作树，NUC 与 sysu 使用切版目录的独立 `source/`。如需回退，停止对应服务后用本页 SQL 更新 Fusion 兼容投影。lihe 将原工作树切回 `8477ff1d`，三机移除这次新增的 drop-in，重载并启动原用户服务。继续使用现场账本。

Windows 使用同一 Windows 用户的数据和既有 3939 入口。候选工作树位于 `%LOCALAPPDATA%\RemoteAgent\core-retire-ae4ab280\source`。原 `D:\jupyter\remote-agent` 工作树和未提交改动保留。回退时，先确认候选 Node PID 与监听者身份，再停止该进程，用原 `.runtime` 下的 Node 在原工作树启动 `server/index.mjs`。保留候选期间生成的 SQLite，按既有设备身份核对 3939、MCP 和历史任务。原工作树的 `.runtime\core-retire-ae4ab280-parts` 保留切换、快照检查和 Windows 冒烟证据。
