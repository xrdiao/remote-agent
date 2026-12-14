# Hub v3 控制平面与候选门禁

状态为 dev / 3cd439d1 工作树。Rust Hub 独占 SQLite，运行期由专用线程执行存储事务。Fusion 远端 Worker 通过签名 Hub 调用目标 Core，旧签名 Peer 停止执行。Node 承载 HTTP、WebSocket、MCP、OAuth 及移动网关。本候选未部署。

## 最终架构决策

保留 Node 网络层。Rust Hub 管理 SQLite、授权事务、签名上下文和提交后投影。Node 使用现有 HTTP/WS、MCP SDK 和 OAuth 实现处理会话、连接、序列化与移动代理。目标 Relay 的 Rust Core 管理任务、原生绑定、回执和事务 Outbox，由 Driver Host 操作原生应用。维护一套现有传输与部署入口。只有具备可复现的生产规模瓶颈、能隔离到网络层且可用完整真实路径对照时，再评估该部分迁移。

### 最终调用链审计

| 行为 | 实际路径及权威 | 验收 |
| --- | --- | --- |
| 发现与目标选择 | Hub `list_nodes` → 已提交策略投影与在线快照 → 选中的 Relay 补查应用能力。Standalone 查询本机同一 Core 动作目录。 | HTTPS 发现和只读筛选复验，目录采样没有触发目标 WS 请求。 |
| 派工、续接、审批、取消 | MCP/Command 或 Fusion → Hub router → 签名 Authority Context → 目标 Core → Driver Host。Standalone 命令直接进入同一 Core 动作。续接核对原任务、规范工作区与原生 session。 | 回环 Hub、Relay、Core 和可控原生驱动走提交、同会话续接、显式审批、取消和终态。 |
| 事件与原回执 | 执行结果在目标 Core。Hub 维护持久原请求围栏、任务路由索引与 Outbox 订阅投影。事件和回执查询复核当前源、目标与主体。 | 定向覆盖投影故障、SQLite 锁队列、旧授权撤销、响应丢失读回、离线 ACK 和重启。容量和 615 秒长期观测沿用原证据。 |
| 文件与命令 | Hub 仅路由和授权。目标 Relay 按工作区和稳定写入键办事，跨机文件由授权双方传送文件块，命令由目标机执行并登记原回执。 | 回环跨节点文件哈希、命令回执、重放、断线与撤权。 |
| Fusion Scoped/Core | Runner 编排既有 Core 任务。受限模式只使用已登记原生能力与显式文件审批。普通 Core 模式要求该工作项的明确授予。 | OpenCode fixture、Claude SDK 权限 fixture、Linux 路径拒绝与 Windows 路径契约。 |
| PWA 与 CLI | PWA 签名与 CLI OAuth 各证明原主体。共享命令进入既有 registry。会话内原生输入、附件、媒体和终端流使用各自交互协议。 | 签名 HTTP/WS、OAuth MCP/HTTP/CLI 原键同回执，旧 PIN 拒绝及单次兑换。 |

本轮实测修复两处缺陷。Standalone 已配置 OAuth 时，非 OAuth Host 上的签名命令误入 401，同一签名在正确 OAuth Host 可用。现将 OAuth Host 校验作用于 OAuth 令牌，已配对签名继续按本机现行授权验证。Hub owner 撤销提交后原策略世代维持不变，Relay 上已有控制租约未收到缓存失效信号。owner 公钥和来源现参与策略投影，撤销推进世代，Relay 在下一次原生边界检查时使用更新后的授权。正在排队的管理写入仍在 Rust 事务内复核。保留了现有 30 秒租约与每次实际派发前的在线校验。

删除旧版本布尔 `mobile_proxy` 的控制能力推断。Hub v3 接受显式 `enabled` 或 `disabled`，其他值进入 `unsupported`。定时维护调用从 `pruneReceipts` 更名为 `pruneTaskIndex`，保持持久请求围栏，旧凭据拒绝与历史只读路径继续保留。管理与执行投影的同步可见性、SQLite 单写者、128 项存储队列和既有长轮询边界均经过回归。当前数据不支持合并有独立授权或失败语义的 N-API 调用。历史目录扫描和事件扫描规模仍需在部署负载下核实。

目标任务长轮询每设备 4、每 Relay 24，Hub 每节点待返回调用 16。Hub 持久事件订阅上限为 2,048，业务事件与快照按各自容量保留，单次 `pull_events` 等待最多 30 秒。Hub 事件等待尚无独立的并发配额。本机样本覆盖并发等待，保留窗口由回归验收，部署规模的事件等待资源需另测。

### 实际网络样本

本机 HTTPS keep-alive 使用一个真实 Relay/Core、七个登记目录 fixture 和实际 OAuth/签名 WS。读取保留的 Node → Rust SQLite/策略边界，短命令在隔离工作区运行。每次 350 ms 外部 SQLite 写锁持有期间并发测一次健康、目录和控制请求。总计 156 次，零错误。表格以毫秒记录 p50/p95，字节只计 HTTP 正文，WS 统计双方应用层帧。

| 路径 | 样本/并发 | 基线 p50/p95 | 候选 p50/p95 | 候选 HTTP 请求/响应字节 | WS 帧 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 八节点发现 | 80/8 | 2.23/6.83 | 2.23/6.91 | 4,320/183,360 | 0 |
| 目标短命令 | 32/4 | 39.49/45.12 | 40.47/48.39 | 6,966/13,408 | 128 |
| 原键回执 | 20/4 | 4.38/5.99 | 4.22/5.60 | 2,560/8,380 | 40 |
| 120 ms 事件等待 | 12/4 | 121.21/121.65 | 121.28/121.86 | 1,188/288 | 0 |
| 写锁下健康 | 4/1 | 0.95/1.05 | 1.01/1.14 | 0/128 | 0 |
| 写锁下发现 | 4/1 | 1.01/1.11 | 1.07/1.23 | 216/9,813 | 0 |
| 写锁下控制 | 4/1 | 449.20/450.68 | 449.99/453.10 | 860/1,676 | 17 |

候选 Node Hub 夹具进程 RSS 约 134–138 MiB，真实目标 Relay 约 130 MiB。样本包含夹具的 Node 模块，未计目标的 Rust 子进程、浏览器、模型或物理网络。短命令 WS 正文共 107,980 B，含规范化预检及实际派发的两轮往返。健康与发现延迟和早期写锁曾卡住主循环约 3 秒的记录属于不同节拍，当前结果确认等待留在存储线程。前轮的 615 秒、单 Worker 查询 19→5 和三个并发 Worker 27→8 继续作为历史对照。原始每请求采样及脚本见 `_shots/hub-v3-final-closeout/network-baseline.jsonl`、`network-serial.jsonl` 和 `hub-path-sample.mjs`。

### Linux 候选与迁移演练

常规发布命令继续要求干净的运行源码。开发树用 `scripts/deploy/build-rust-release.sh --candidate <输出路径>`。显式候选模式冻结当前文件，包含受版本控制的改动、删除及允许目录内的未跟踪源码。由同一冻结目录编译 Core 和 Hub addon，写入带候选标记和文件清单的 `ra-release.json`，从解包目录核验清单和二进制。CLI、schemas、启动脚本、Node 依赖锁文件和两个 Rust crate 纳入相应清单与指纹。Linux 解包后用 `npm ci` 装锁定依赖。离线安装在缓存中准备匹配 Node 版本的头文件，用于编译 `node-pty`。

包内验证覆盖 Hub 初始化、HTTPS 启动、管理 socket、真实 OAuth 登记后的 CLI/HTTP、Standalone Core/PWA 启动、旧 PIN 请求 410 和实际 PTY 输出。合成 `nodes` 布局验证旧公钥、OAuth 主体、回执、UNKNOWN 围栏和事件 ACK 游标保留，停止进程后用完整备份恢复并核对 SHA-256。旧 `computers` 布局被明确拒绝，源库摘要一致。Rust Core 兼容导入和事务 SIGKILL 由原契约及单测验证。未读取或运行正式数据。

发布前，核对冻结包、Hub/Relay 同版本及正在运行的真实进程指纹。停止接收新写入，列出每个 RUNNING、WAITING、ACKNOWLEDGED 和 UNKNOWN 的主体、目标、原请求键、原操作、任务及原生会话。活跃任务等待确认结清或按已批准的发布计划隔离，UNKNOWN 只按原键核对。使用 SQLite 一致备份机制，对 Hub、Core、授权数据和对应程序保留同一时点的备份，并先在副本演练。切换后核对目录、授权、事件游标、原回执和节点身份。若候选已接收有外部效果的写入，回滚前另存候选账本与原生证据，先对账这些写入，再决定如何恢复同时间点数据，避免旧备份抹掉防重围栏。

真实环境最小验收包括 Linux 安装的代表性原生应用完成提交、审批、续接和取消，至少两台物理节点验证登记、撤权、跨机文件与回执，实体手机验证 PWA/原生壳登记和断网恢复，Windows/macOS 各验证启动、原生驱动、平台路径、签名连接和撤权。正式数据迁移与撤回使用获批副本核对历史游标和 UNKNOWN。本地候选以隔离 Linux 证据为准。

### 独立验收后的局部修复

独立验收 v617 两次记录 Codex-only Relay 的 `runLaunchers` 读取空适配器并退出。v618 从启用 registry 导出连接目录，探测、启动和窗口发现沿同一名单，空名单正常返回完成。最终解包实测五组驱动配置及两次刷新，驱动保护和原生授权仍由各驱动执行。

直配电脑在 PWA 的「菜单 → Agent 与连接 → 这台电脑的 Hub 接入」使用既有绑定。机主从「自建 Hub」核对节点公钥指纹、批准和撤销。回环浏览器实测节点登记、Hub 停止及恢复后的原身份重连和撤销。旧版在终端冷启动时按 Agent 会话处理入口，前台未恢复导致 Relay 抑制 PTY 快照；v618 按终端入口恢复。关闭隔离 Hub 后从直配页面刷新，以原 PTY ID 和 PID 收到新订阅快照，并核对刷新前后的两份命令文件和 Bash 输出。

下一轮独立范围与外部前置见 [Hub v3 独立复验](../testing/hub-v3-independent-acceptance.md)。本轮没有变更 Hub/Core 领域或网络层。新候选源码和原始测试证据见 `_shots/hub-v3-independent-repair-20261210/`。

## Command API 与 Identity

`POST /api/command` 接收 `{v:1,action,target?,params?}`。签名的 Standalone WebSocket 用 `command` 和 `commandResult` 关联请求，Hub 手机窗口使用签名的 `POST /c/<computer_id>/api/command`。CLI 从 stdin 读取同一 JSON，并携带已有 OAuth access token。Hub 中 target 用别名或 ID。Standalone 本机省略 target。使用原操作或任务 ID 时沿 registry 的路由规则。

- OAuth 的 MCP 与 HTTP 共用 `http-server.mjs` 的动作目录和 `invoke`，包括对应入口的参数校验、授权、结果和恢复。Hub 命令沿 router、签名 Authority Context、目标 Relay 到 Core。Fusion Worker 仍调用同一套 Hub 动作。Standalone PWA 签名 HTTP/WS 使用同一配对设备主体；Hub 手机使用已登记的 owner principal 与公钥，并在实际目标派发时按当前策略核验。
- 同一入口主体的同名动作、稳定请求键和意图绑定原回执。切换 HTTP、WS、MCP 或 CLI 时，只有原主体有权对账。OAuth client 与 PWA 签名设备是独立的授予身份。目标、意图或主体不同不能借用原回执。丢响应后读取原 `operation_status`，UNKNOWN 保留原键。
- PWA 概览的已定位会话重命名、归档、删除和关闭使用 `manage_session`。旧 `overviewManage` 拒绝这些已定位操作。原生编辑器、附件、会话内交互与终端流继续使用各自 transport。PWA 原生发送在 Core 的 `request_keys` 与原操作同事务保留围栏，历史发送按原签名设备和原请求读取，禁止另一条 canonical 写入重放。两种消息意图无法无损等价时返回原操作冲突。旧 `/api/hub/invoke` 的残留 transport 分支已移除。
- Standalone 与 Hub 使用申请、明确批准、绑定兑换的登记流程。Standalone 使用本地受保护的批准 handle，owner 在终端核对或通过仅回环的批准页面操作。PWA 按 Origin、公钥签名和 PKCE S256 兑换，现有 TOTP 在兑换时核验。OAuth 使用已注册 client、redirect、资源和 PKCE，授权码与刷新令牌只能按绑定条件使用。Standalone OAuth 身份在成功兑换时登记，后续仍受当前撤权和二次验证状态约束。
- 独立 Standalone 不依赖 Hub。开窗可使用本机回环、已配置 HTTPS 或隧道地址。二维码和 `#enroll` 只定位入口。在线邀请带一次性申请选择器，仍要原已配对入口批准，并在签发设备记录的写锁中复核原授权。窗口的替换、关闭与批次批准共用状态写锁。已配对公钥、既有有效 OAuth client 和原任务/回执沿原身份保留。旧 PIN、未兑换导入及无公钥 Bearer 记录不获新授权。Standalone 待兑换申请存在 Relay 进程内，重启后需重新申请和批准，已登记密钥继续可用。

### 隔离验收

原始证据、每套 TAP、退出状态、源码指纹和制品 SHA-256 位于 `_shots/command-identity-convergence/`。

| 验收 | 证据 |
| --- | --- |
| 签名 WS 发起任务，HTTP 读回与同键重查，同一原生会话续接，原生重命名只调用一次，旧 UNKNOWN 围栏与撤权 | `command-identity-final.log` |
| 同一个 Hub OAuth 授权经 MCP、HTTP 和 CLI 查回同一操作，目标只执行一次。签名 Hub owner 另按原主体核对，更换目标、改正文或跨主体读回被拒绝 | `command-identity-final.log` |
| 旧配对路由拒绝、当前窗口批准、错来源/公钥/verifier、TOTP、重复兑换，旧签名继续可用、旧 Bearer 留存且无权，在线邀请撤权、待兑换重启失效 | `regression-delivery-suites/headless-pairing.tap` |
| Standalone OAuth 错 client/verifier/resource、并发一次兑换、刷新轮换、只读拒绝、重启后的同键回执和本机撤权 | `standalone-oauth-restart.log` |
| 外部 SQLite 锁先提交撤权，再处理已入队的手机策略/审批操作。目标 Relay 响应丢失后按原 Core 键恢复 | `regression-delivery-suites/hub-mobile.tap`、`command-identity-final.log` |
| Rust Hub/Core 构建、单测，Core 契约，socket/stdio 差分，全量回归及静态检查 | `hub-build.log`、`hub-test.log`、`core-build-final.log`、`core-unit-final.log`、`npm-contract-final.log`、`socket-stdio-differential-final.log`、`regression-delivery.log`、`npm-check-delivery.log` |

已就绪公钥和 OAuth 身份使用合成记录验证。页面脚本使用隔离 fixture，端到端请求使用实际本机 HTTPS Hub、签名 WS、HTTP、Core 和可控 OpenCode。全浏览器、实体手机、原生壳实机、商业应用与真实模型、Windows/macOS、物理跨机、正式迁移和回退尚未实测。沿用上一轮 615 秒的观察基准，本轮覆盖正常观察与断线恢复。

## Agent-Native 运行契约与验收

Hub、Standalone 和 Fusion Worker 使用 `list_nodes` 作为发现入口。Hub 和 Worker 调用在顶层传 `target`，使用节点别名或 ID。Standalone 本机调用省略目标，远端候选标注 `execution_surface:"hub"`。Hub 可用原 task 或 operation ID 查询保存的路由。只知道请求键或缓存路由缺失时，沿原目标查询。默认目录使用带 `observed_at` 的快照。样本超过 120 秒显示为 `unknown`。可按应用、执行能力、在线状态和有效访问过滤，用选中目标的 `list_app_capabilities(app, include_models:true)` 单独查看模型。目录本身无全节点实时探测，Standalone 的 `list_cluster_overview` 保留作显式诊断。

Hub 当前 token、原主体、源节点、目标 inbound 和 Fusion 工作项共同限定有效能力。只读目录、资源视图和 `describe` 去掉控制动作及可派工声明。对仍在运行的任务，每次观察都重新检查当前读取权限，Queue 和原生写分别校验当前控制权限。Hub 和 Standalone 的示例、字段和恢复调用按实际 registry 投影。Standalone 事件订阅仍使用原有验证字段，Hub 订阅沿持久事件游标 ACK。节点快照事件只记录在线、就绪应用和任务／审批计数的变化。硬件指标仍可通过目录详情和即时资源查询获取。Fusion 观察复用 Core outbox 的唤醒和版本条件读取，现有通知丢失时仍可读回原 task。

- 状态与回执门禁。回环 Hub、两个独立 Relay 和两个 Core 复验 `FAILED/invalid_native_task_scope` 带操作 ID、无 task ID，确认 Fusion 直接记录失败。分别丢弃提交、审批、审批回读、取消和任务输出响应。恢复审批时原生审批已经消失，显式对账按原键取回同一回执。继续任务使用同一原生会话，并沿 `approve_task` 的问答契约回复精确原生问题。断线保留 RUNNING，目标 Relay/Core 重启后继续读取同一任务。主控按原权限核对文件 SHA-256 和命令回执后登记交付。
- 发现与授权门禁。真实 HTTPS OAuth 中将只读令牌对应的主体策略设为 control，验证目录、能力和说明仍只读。目标选择按别名或 ID，选中一台后只查其指定软件。其他权限用例覆盖委托、节点本地身份、离线、并发和策略撤权。原生三席位占满后撤销目标控制权，第四个已排队任务走原键结算失败，恢复权后无额外发送。新工作项不会继承上一项对普通 Core 模式的授权。
- 平台与驱动门禁。Linux 目标 Core 拒绝指向其他节点工作区的符号链接。Windows fixture 验证 drive、UNC、分隔符、规范大小写和目标应用不支持 scoped execution 的响应。可控 OpenCode 验证范围外工具、单次审批、撤权、续接和显式普通运行的原生默认规则。Claude SDK 进程验证显式工具列表、禁止 shell、范围外和 symlink 拒绝，以及原生单次编辑审批。真实安装应用、模型、Windows/macOS 和跨物理机尚未验证。
- 移除固定 600 ms `get_task(detail=true)` 与 600 秒 Worker 观察截止时间。合并目标发现、能力约束和公开指引。Fusion `read_workspace` 把普通 Core 模式的 `workerTargets` 放到各工作项。`list_cluster_overview` 保留为 Standalone 显式诊断。任务、会话引用、审批及回执继续由目标 Core 管理，Fusion 记录编排及验收。

以同一回环 fixture 回放旧观察循环和当前候选。单 Worker 运行 12 秒，三 Worker 并发观测窗口 6 秒，审批统计为 7 次从可控原生端发出到 Fusion 可见的墙钟时延。基准仅统计 Hub 到目标 Relay 的 `get_task`，目标内部重新核对及模型吞吐不在统计范围。

| 指标 | 原观察循环 | 条件长轮询 |
| --- | ---: | ---: |
| 单 Worker `get_task` 请求 | 19 | 5 |
| 其中 `detail:true` | 19 | 0 |
| 三 Worker `get_task` 请求 | 27 | 8 |
| 审批通知 p50 | 571 ms | 21 ms |
| 审批通知 p95 | 589 ms | 82 ms |

末次串行对照是 `final-benchmark-before.tap` 与 `final-benchmark-after.tap`。另三次候选的审批 p50 为 20–144 ms，p95 为 82–409 ms，三 Worker 请求为 7–12 次，见 `comparison-*.tap`、`observation-*.tap`。所有采样帧与源码指纹在 `_shots/agent-native-convergence/`。

`long-work.log` 记录可控原生任务保持 `RUNNING` 615 秒。期间共 246 次 Hub `get_task` 读取，均为简版，隔离 Hub 每次长轮询至多 2.5 秒。随后七次原生审批及终态读取沿同一个 task ID，原生发送断言为一次。长时用例的审批通知 p50 为 22 ms、p95 为 143 ms。

离线门禁包括 `final-gate-check.log`、Rust Hub/Core 构建及单测 5/5、2/2、Core 契约 163/0、socket/stdio 148 项零差异、定向 46/0，以及完整回归 694/0。完整回归保留逐套 TAP，`claude-native`、`native-context` 和 `windows-patch-acl` 各有一项原有条件性跳过。Rust Hub 测试覆盖业务事件超容量和 Snapshot 隔离，Hub 回执套件覆盖离线 ACK、历史回放、去重和当前撤权。候选未部署。

## 身份与授权

- Hub 不再接受人工 PIN。CLI owner（本机管理 socket）或获授权的主体先开启指定种类/可选指定对象的 enrollment window；窗口本身不是凭证。申请、确认、兑换均使用独立随机身份，过期与撤销不能串接另一次请求。
- Agent 使用 OAuth Authorization Code + PKCE S256（现有 OAuth 客户端接口）；Hub 的用户同意入口为 /oauth/consent，独立授权请求绑定 client、redirect origin、PKCE challenge 和 OAuth transaction。
- Relay 和手机共用 enrollment 服务，采用签名、公钥绑定和 PKCE 的申请/批准/兑换协议。它不是 RFC 8628 Device Grant 或完整 DPoP 实现。Relay 保存持久公钥身份，临时 verifier 和授权码在登记完成后移除。二维码只携带接入 URL/种类，不携带权限凭证。
- CLI 首次引导仍以本地受保护的管理 socket 为信任根。Rust enrollment 实现申请/审批/PKCE 兑换，原 OAuth HTTP 端点、token store 与实时 token 校验仍由 Node 宿主提供。开启窗口：npm run hub -- allow <node|agent|owner> '<preset JSON>' [subject]；查询：npm run hub -- pending；审批：npm run hub -- approve <request_id>。节点在本机 Hub 设置中填写 URL 发起申请，机主核对对象及公钥指纹后批准。
- 手机管理请求把已校验的 owner ID、公钥、登记 origin 和操作意图交给 `Store::administer`。Rust 在 `BEGIN IMMEDIATE` 后读取当前 owner，并在同一事务执行登记窗口、审批、节点策略、主体策略或撤销。撤权先提交时，后续队列中的旧 owner 请求返回 `authorization_revoked`。本机管理 socket 明确使用 `local-cli`，恢复指令仅允许该身份。
- v3 wire protocol 不兼容 v2。旧 pairing_sessions 删除，未完成 PIN 请求停止使用。已登记的公钥与 principal 身份按原记录保留。正式迁移须备份、冻结版本并验证所有节点。

## 权限与执行

crates/ra-hub/src/authority.rs（由 server/hub/authority.mjs 调用）统一签发和核验 subject、actor、scope、audience、节点公钥指纹及委托关系。有效权限取原主体、发起节点、目标节点与任务范围交集。Rust Core 随任务保存签名授权和事件归属，后台新派发前请求 Hub 实时校验。节点短期同步检查的授权缓存为 30 秒，策略 epoch 更新或断线清除缓存。Rust 在每次权限事务提交后比较原有主体和节点的有效策略。重复管理、待审登记、新身份加入和心跳维持原 epoch。现有策略发生变化时仍按全局 epoch 清除缓存，按授予链精确失效留待传输迁移。已发出的原生操作与未确认回执保留原身份。

Fusion 使用原始签名委托上下文，传输初始化、续传与远端读取核验同一主体和双端权限。本机已认证主体另走本机身份到节点策略的受控映射。Hub task/event 查询隔离不同主体；历史无显式 owner 的任务通过其既有操作归属验证，不猜测授权。

### Fusion 远端 Worker

主控可在派工时用 `{target,workspace,app,model?,effort?}` 放置受限 Worker。源 Relay 先按目标别名或 ID 查询 Hub，核对工作项写授权，仅向选中 Relay 查询该应用和项目。预先授权的 `fusion_submit.worker_targets` 还可以按别名引用。普通原生能力由调用方在本工作项的 `worker_targets` 中明确授予 `mode:"core"`。实际派工经 `FusionRunner` → `FusionAgent` → `hub-worker.mjs` → `peer_invoke` → 目标 Relay → Core `submit_task`。签名委托沿用原 Hub 主体。本地 OAuth 使用由本地设备和 OAuth client 派生的节点主体。

目标 Core 返回规范化工作区路径及平台。`exact_project` 随任务和续接继承。目标 Core 在提交、派发前校验规范化路径和配对根，防止目录或链接变更扩大范围。Linux/macOS 的绝对路径在目标端解析。Windows 接受目标 Core 核准的本地 drive 路径，按目标实际目录大小写建立身份，拒绝 UNC、设备命名空间和 drive-relative。OpenCode 与 Claude scoped execution 在 Windows 暂不声明支持。

Core 持久化受限 Worker 的 `native_scope`、工作区和原生绑定。续接接受原主体拥有的原 Core task，保持应用、工作区与范围。普通 Core 席位和原生 session 互斥负责容量。目标 Core 在实际派发和原生写前校验当前 Hub 权限。OpenCode 默认拒绝范围外操作，范围内读取及显式的单次编辑审批沿原生权限规则；Claude SDK 通过工具列表和 `PreToolUse` 检查路径及操作。两者受限模式均关闭 shell。`mode:"core"` 使用目标应用平时执行任务的权限及原生审批，受限 Worker 无自动升级路径。主控依据工作项授权独立核对文件、传输和命令回执。

`fusion-worker:<attemptID>` 绑定原提交。提交、审批及取消丢响应后用原动作和原 `client_request_id` 查询 `operation_status`。返回已知 `FAILED` 或确定未应用时保留证据，由主控决定是否重新尝试。未知写入维持 `UNKNOWN`，恢复只对账。绑定 task 后按目标 task ID 观察，并核对原生 session、message 和 turn。断线及输出读取失败记录在 `task_observation`，保留已知任务状态。目标已完成但输出暂不可读时沿原 task 读取 `read_task_output`，直到能核对交付。`WAITING` 可以直接处理审批或问题。Fusion 使用带 `if_version` 的 `get_task` 长轮询，目标端用已有的 Core outbox 通知加定时读取唤醒。每设备至多 4 个、每 Relay 至多 24 个长轮询。单次 Hub 等待受请求预算限制，任务本身没有固定的观察截止时间。审批、终态和取消仍以目标 Core 为准。

直接 OAuth 请求和原 OAuth principal 委托给 Fusion Worker 的请求，在 Hub 回执围栏、事件 owner 及目标 Core 中使用同一个 principal 命名空间；节点本地主体仍独立隔离。签名 invoke 增加必须存在的 subject_kind，目标节点核验该字段与 event_owner 的一致性。Worker 模型侧请求 ID 由受信任宿主按 work 命名空间派生，不包含 target，避免更换目标时绕过围栏；按原 work 和原 client_request_id 恢复。实际直接/委托路径共用已生效的规范化键，不意味着不同 work 的任意同名字符串合并为同一操作。

## 执行状态、路由与事件

- Core 是操作结果和执行状态的权威。Hub 围栏持久绑定有效主体、动作、稳定请求、意图、目标及新请求的目标公钥指纹。已确认的原 Core 操作只保存关联 ID。派生任务路由索引在确认回执后异步更新，索引失败时原 Core 成功回执照常返回。目标证明写入前拒绝或 Hub 在发送前确定中止时，原行标为确定未执行。相同主体、目标和意图的显式重试才能推进 generation，晚到的旧 generation 回执无法修改新围栏。无证明的超时、断线或进程中断保留 UNKNOWN，只按原键查回。
- 持票写入先在认证目标 Relay 上验证原票和意图。Hub 使用原签发端和原控制主体的摘要围栏，按当前调用方登记指向同一围栏的路由。去掉票据、换身份或换目标无法形成新的恢复路径。后续只使用原票读回 Core，持票回执不转成其他 Hub 主体的普通回执。旧实现已跳过围栏的历史持票调用仅能在原 Core 中按原票核对。
- Hub 原生管理/订阅操作的幂等结果保存在 hub_control_requests；订阅及 ACK 游标持久化在 hub_subscriptions。
- Core 事务 Outbox 通过签名 event_batch 和 event_ack 对接 Hub 投影。事件、节点接收游标和任务路由索引在同一事务提交。按节点与源事件 ID 去重，目标节点离线期间可拉取及 ACK 已持久化事件。MCP 和移动端历史回放核验当前主体、节点权限及已知的源公钥指纹。撤权期间隐藏的记录在权限恢复后可从未推进的游标读取，已显式推进的游标可以请求保留窗口内的重放。
- 业务事件和节点快照使用独立容量，分别保留最近 50,000 和 1,024 条。业务裁剪记录持久化丢弃水位，游标越过丢失范围会返回 `truncated`。快照裁剪允许游标跳号。节点吊销时保留原事件，且将该节点尚未标记公钥的迁移旧行绑定到吊销前身份。迁移前已经发生的节点换钥无法回溯归属。
- 本机 Fusion workbench-v2 文档提交时，将符合原 native/session 身份条件的审批、提问、阻塞、完成、失败及取消事件同事务写入既有 Core outbox。远端任务事件由目标 Core 投影。稳定 ID 去重，复用 Core rowid 游标及 Hub event_batch/event_ack。Hub adapter 从 Core delivery 的持久化 outbox 读取，现场通知可触发 flush。
- Core 权威任务状态转移覆盖初始排队或提交、确认、运行、等待、终态、UNKNOWN、重新排队及有证据的恢复。审批请求、审批提交、原生确认和不可安全重试的原操作拒绝进入同一 outbox。既有 attention 事件与同一终态合并，新增 Hub-only 行沿现有顺序发送，Standalone 既有事件面保持原口径。Relay 从 Core 消费时按工作区过滤。Fusion 保留 run/attempt 标识，旧 Peer 历史中间状态无法回填。

### 围栏与管理幂等的保留边界

请求围栏和管理幂等当前没有时间与容量淘汰。任务路由索引可回收，围栏中的请求摘要、意图摘要、原主体、目标及关联 ID 随可接受的身份命名空间保留。持票路由仅引用现有围栏。永久撤销且无法复用 ID 的主体可在撤销事务内删除其订阅和管理幂等记录，现有实现已如此处理。旧版本已删除的围栏、旧委托 UNKNOWN 及历史持票请求没有自动映射。

后续容量收敛应在同一 SQLite 内把常驻记录缩减为可验证的身份、意图、目标、generation、原 Core 关联 ID 和最低限度的管理重放结果，用可恢复的备份和增长指标确定迁移批次。清理前必须证明原凭证和请求命名空间永久失效，或仍有可查询的稳定冲突记录。持票原主体仍能在 Standalone 生效时，其 Hub 围栏继续保留。实库压缩、保留边界迁移和容量门禁尚未实施。

## 当前动作与实际模块职责

| 模块 | 当前实际职责 |
| --- | --- |
| server/hub/action-registry.mjs | 五个 Hub 原生动作的参数 Schema、权限/执行位置提示、示例与校验；Worker 的 list_nodes 子集由同一声明导出。transfer_file 直接复用 Core 动作契约。 |
| server/integrations/ra-mcp/{schemas,compact}.mjs | 目标节点 MCP 动作目录、describe、参数校验和恢复契约；Hub 和 Worker 的公开目录按实际表面合并。 |
| crates/ra-hub/src/{store,enrollment,events,receipt,authority,crypto,policy}.rs | 实际 Hub SQLite 唯一写入者，负责节点/主体/授权生命周期、请求围栏、事件事务/游标/订阅/控制请求、签名 Authority Context 和策略。使用 WAL + FULL；无平行执行账本。 |
| server/hub/{native,storage,authority,access,enrollment,hub-server,router,events}.mjs | N-API 宿主及 HTTP/WebSocket、MCP SDK、OAuth token、转发、移动端、事件等待与广播。运行期 SQL 通过 Rust 专用线程和 128 项有界队列，SQLite 锁等待沿原 3 秒设置。同步授权读取使用已提交的 Rust 投影，回执按提交顺序交付。 |
| crates/ra-core/src/{submission,storage,document_store,delivery}.rs | 权威执行状态、回执、Fusion 文档和事务 Outbox；Hub 不承担任务执行。 |
| server/fusion/hub-worker-tools.mjs | 本机 Worker 公开两个入口 rd_read / rd_control，以 target 和 list_nodes 发现目标，运行时绑定 work 范围，保留 UNKNOWN 原键。 |
| server/fusion/hub-worker.mjs | 按目标的 scoped execution 能力与工作区选择 Worker，通过签名 Hub 调目标 Core 普通任务动作，保留原请求键、目标 task ID、原生审批和取消。 |
| server/command.mjs、PWA/mobile gateway、CLI | v1 的命令封装、各 transport 的签名或 OAuth 证明、PWA 概览操作及回执展示。 |

MCP tools/list、Hub/Worker describe 与 registry 参数校验已建立一致性测试。Hub transfer_file 与 Worker/节点共享 source_computer_id/source_path/destination_path、expected_sha256、client_request_id。接收电脑通过顶层 target 指定，Standalone 本机省略。本机 receive-only 由可信 Worker 运行时限定授权目录。

在 dev 可执行 `npm run build:hub -- --offline`，依赖须先缓存。Linux 生成 `bin/ra-hub.node`，宿主按源码 SHA-256 校验制品。Linux 候选包已经解包验收。Windows/macOS 打包与运行待实机验收。

## 数据库与协议迁移

- 不新增任务执行账本。Core outbox 在原初始化事务内重建：保留旧 rowid、id、task_id、payload 和 task 索引，新增 fusion_key；task_id 与 fusion_key 互斥。可回填现存 Fusion 文档最新的合法 outboundEvent，不能重建历史上已被覆盖的中间事件。新事件与文档写入同一事务，重试和重启不重复生成。
- Rust Hub 迁移具备 `nodes` 布局的 SQLite，保留 principal、公钥、围栏、事件和游标。给围栏新增 generation、确定未执行标志和目标指纹，给历史事件新增业务裁剪水位和源指纹，Core 在现有 outbox 增加 Hub-only 投影标志。新字段迁移沿用原行及 rowid。旧 `computers` 布局要求独立数据目录及经批准的重新登记方案。Rust 生成的 PKCS#8 私钥在 Node 签名边界投影为 OpenSSL 可读格式，数据库中的原字节保留给 HMAC。Hub 与 Relay 使用同一候选版本。
- Rust 在打开 SQLite 和初始化授权投影前持有数据目录中的 `hub-instance.lock`。管理 socket 先于 HTTPS／WS 监听就绪。锁文件保留，内核随退出或崩溃释放文件锁。隔离测试用两个独立进程争夺同库，重复启动被拒绝，SIGKILL 后可重启。
- 退役 `server/fusion/remote-peer.mjs`、`server/peer/`、`server/drivers/opencode/peer.mjs`、`server/core/{peer,peer-ledger}.mjs`、`cli/{peer,peer-mcp}.mjs` 和 `app/js/peers.js`，移除其 WS/UI 入口、Peer seat、专属 driver capability、签名工作区及预设配置读取。`/api/peer-task`、`/api/peer-workspace`、`/api/peers` 与 `/api/ra-core/{activate,invoke,revoke}` 退出运行路径。当前配对 Hub 的文件块传输由 `server/http/transfer/peer.mjs` 提供。旧文件与 Core 历史记录保留；按原归属读取时，旧 ACTIVE grant 显示为失效，未结清操作显示 UNKNOWN。旧 `ra-peer:` Fusion Binding 只用于历史溯源，恢复不会重新派发，也不授予 Hub 权限。
- 已有旧委托请求曾使用单独的 peer principal、含目标的 Worker request key。新版本不把旧 UNKNOWN 请求自动映射为新键，也不允许以新身份重发。切版前必须完成或隔离在途及 UNKNOWN 操作，保留原请求、回执和原 owner 供人工核对；尚未实现针对旧开发账本的跨命名空间回执迁移工具。
- 回退需要同一时点的 Hub 数据库、节点 Core 数据库及候选程序备份，不能只切回旧二进制读取新增 Fusion outbox 行；迁移演练只允许隔离副本。

## 性能与验证

目录广播每轮一次读取节点表，在同步快照上计算 policy；每次真实操作仍实时核验权威策略。心跳使用匹配探针身份和单调时钟，落盘 last_seen_at 仍用墙钟；重复任务快照索引按变化/60 秒节流。不改变逐节点分发的权限语义。完整可见矩阵/载荷本身仍可能 O(N²)，已去掉逐 pair 的重复 SQLite 点查询，不声称所有广播复杂度 O(N)。

隔离实测：使用真实 Hub SQLite、enrollment 和 peerScope，7 轮中位数；每轮完整策略矩阵相等。只计目录权限计算子过程，不含 WebSocket、签名、模型时间或整套 Hub RSS。

| 节点 | 原实现中位 ms | 快照中位 ms | 点查次数→表扫描次数 |
| ---: | ---: | ---: | --- |
| 8 | 1.438 | 0.053 | 128→1 |
| 32 | 23.888 | 0.188 | 2048→1 |
| 64 | 93.242 | 0.496 | 8192→1 |
| 128 | 381.816 | 2.718 | 32768→1 |

验证证据：_shots/hub-v3-final/。第一阶段证据另存 _shots/hub-v3/，不将其作为当前新增功能验收。
- cargo-build-final.log / cargo-test-final.log：离线锁定版本重新编译，Rust 单元 2/2。
- contract-final.log / contract-final.exit：Core 契约 163 PASS / 0 FAIL；新增 Fusion 事务 rollback、restart、replay、dedup、旧远端 binding 不重复投影。
- differential-final.json：Rust socket 与 stdio 148 项比较，0 差异（list p95 分别约 0.604、0.571 ms；不作为 Hub 改造前后对比）。
- canonical-receipt.tap：隔离真实 OAuth PKCE HTTPS、两个签名 WebSocket Relay、Core 回执跨直接/委托路径共用以及跨目标冲突，14/14。
- registry-final.tap：动作目录/Schema/校验一致性，9/9；fusion-unified.tap：Worker 公开动作、目标无关的请求键、权限交集及恢复。
- check-final.log：npm run check 通过；directory-bench.mjs / directory-bench.jsonl：上述性能原始证据。
- full-regression-pre-final.log / .exit：690/0，3 项条件性跳过；首次 60 秒工具超时日志 full-regression-timeout.log 不计为通过。
- full-regression.log / .exit、regression-tap/：最终完整离线回归 691 PASS / 0 FAIL，exit=0，3 个既有条件性跳过（claude-native、native-context、windows-patch-acl）。Hub 四套专项 44/44（12+5+13+14），mcp-agent-transfer 17/17，fusion-peer-tools 7/7，mcp-protocol-diagnostics 9/9。

## Rust 领域层实际验证（本轮直接操作）

证据目录：_shots/hub-v3-direct/。原始 692/0 全量记录为 full-regression.log；清理旧通用 Peer 入口、二进制权限矩阵后的最终回归 692 PASS / 0 FAIL、exit=0，见 full-regression-final.log / .exit 和 regression-tap-final/。Core 离线重新构建（core-build-final.log），单元 2/2（core-test-final.log），契约 163/0（contract-final.log / .exit），socket/stdio 差分 148 项、0 差异（differential-final.json）。Rust Hub release 本地模块 3,384,128 bytes（不是独立 Hub 服务体积），rust-test-final.log 3/3，check-final.log 通过。首个 cargo fetch 触及工具超时，后续隔离依赖拉取成功；未把初次失败当通过。Hub 原始、最终构建日志均保留。

目录投影 Rust 批量计算与 JS 参考结果逐轮相同。31 轮中位值（ms），含 N-API 入参 JSON、矩阵回传及 JS 展开，不含数据库/网络/签名：

| 节点 | JS 快照参考 | Rust JSON 原型 | Rust 二进制矩阵 |
| ---: | ---: | ---: | ---: |
| 8 | 0.010 | 0.046 | 0.027 |
| 32 | 0.023 | 0.530 | 0.168 |
| 64 | 0.072 | 1.903 | 0.558 |
| 128 | 0.279 | 7.434 | 2.037 |

两次基准的 JS 参考有微小波动；不是整套 Hub 前后性能。二进制减少 Rust JSON 跨边界开销，但仍比专门优化的 JS 快照参考慢。原 JS SQLite 逐 pair 点查/快照历史实测仍独立有效；不以 Rust 语言迁移宣称整机提速。回执读取不再产生 last_access_at 写入，50,000 条以上及过期记录保留测试通过。

## 末轮审计复验

原始记录见 `_shots/hub-v3-audit-fix/`。基线用独立进程持有 `BEGIN IMMEDIATE`，Rust N-API 同步 reserve 超时耗时 3,003.87 ms，10 ms JS 定时器耗时 3,003.95 ms。候选在同样的超时场景下分别耗时 3,006.79 和 10.20 ms。有界队列接受 128 个后续请求，明确拒绝 32 个超额请求。隔离 HTTPS MCP 写入在外部锁释放后于 1,082.87 ms 成功返回，10 ms 定时器耗时 10.28 ms，HTTPS health、OAuth MCP 目录和 WebSocket ping/pong 同批探测 8.81 ms。阶段测试还复现了 Rust 新建密钥在旧 Node 宿主签名时报 `ERR_OSSL_UNSUPPORTED`，修复后签名 Relay 完成注册。

- `targeted-final/hub-receipt-lifecycle.tap` 记录真实 Core outbox、签名 WebSocket、HTTPS OAuth、离线 pull/ACK、重连去重和撤权恢复。模拟 OpenCode/Fusion 原生观测使用隔离数据。
- `hub-rust-final.log` 记录快照和业务事件超容量、水位重启、围栏 generation、节点换钥及原回执/事件的事务重试。`core-rust.log` 记录 SIGKILL 后任务、操作、请求键和 outbox 的事务回滚。传输测试保留移除票据、换目标、并发原票重放和丢响应时查询原 Core 的证据。
- `regression-verified.log` 与逐套 TAP 为完整回归 694 PASS / 0 FAIL，3 项既有条件性跳过。定向 Hub/Fusion/transfer 60/0，持票专项最终原始结果见 `targeted-final/mcp-agent-transfer-authorized.tap`。中间失败记录保留，新增跨目标断言分别补齐了任务路由预期和目标写权限前置。
- `check-verified.log` 通过，Hub/Core Rust 构建及单测分别为 5/5 和 2/2。Core 契约 163/0，socket/stdio 差分 148 项、0 差异，见 `contract-final.log` 和 `differential-final.json`。
- `source-fingerprint.json` 与 `artifacts.sha256` 保存候选来源和 Linux 本地制品指纹。此处的性能采样覆盖隔离 Hub 的真实网络请求，跨物理节点、生产规模和移动网络性能仍待实测。

## M1–M6 发布门禁

| 阶段 | 已接入实际路径 | 剩余验收 |
| --- | --- | --- |
| M1 统一 Command API | MCP、版本化 HTTP、签名 PWA WS、CLI 使用现有 registry 和 Core 的目标、权限及回执契约 | 发布前验收实体 PWA 和已安装应用的原生交互 |
| M2 Hub 领域与网络边界 | Rust 独占状态和策略。现有 Node 网络层保留为目标架构 | 隔离负载与正式规模监测，依照已定位的瓶颈决定后续优化 |
| M3 Fusion 授权编排 | 本机 Worker 使用 Hub 授权，远端 Worker 使用目标 Core 普通任务；旧签名执行入口已删除 | 已安装应用的原生服务实测、跨物理机及 Windows/macOS 验收 |
| M4 可靠事件 | Core 权威任务状态到 Hub outbox、翻页、独立保留和离线 ACK 已接入 | Fusion 其他尝试阶段与真实原生驱动时序待补 |
| M5 共享 Identity | Hub 与 Standalone 使用批准和绑定兑换，PIN 授权入口已退役 | 正式身份数据迁移、实体手机和原生壳验收 |
| M6 精简及性能 | 已验证本地候选包、轻量网络样本、合成迁移与回备份 | 正式数据库副本、真实 UNKNOWN 对账与生产规模容量 |

当前验证范围为本机隔离 Linux。实体手机、其他物理节点、已安装的商业原生应用、Windows/macOS、正式账本迁移和回退尚未验收。本候选停在开发态。

## 旧 Peer 退役验收

本轮原始证据在 `_shots/peer-retirement/`。`regression-verified.log` 和 `regression-tap-verified/` 记录完整回归 690/0、3 项条件跳过，定向套件合计 63/0。`targeted/` 保留失败排查。通过的定向覆盖包含 Hub 进程竞争与 SIGKILL 恢复、已认证手机 HTTP 排队撤权、索引锁错误、旧签名读写与预设拒绝、原始提交回执重读、真实目标 Core 原生审批和终态。单独直跑 Hub 回执套件曾因缺少夹具变量和临时设备公钥失败，一次直跑在断言结束后仍持有句柄。正式回归与按其干净进程环境复跑均以 16/0 正常退出。

真实回环 Fusion 验收使用两个独立 Relay 与 Rust Core、一个 HTTPS Hub 和可控 OpenCode 原生端点。`mcp-agent-transfer.tap` 记录 Attempt、Core 操作、task、native session、主控命令和交付文件 SHA-256。队列用例占满三个普通原生席位，修改目标 inbound 为只读后释放一个席位，排队任务沿原键结算失败，原先已确认的任务仍可读取终态。恢复控制权限后没有额外的原生发送。最终完整回归中，两场景分别用时 4,601 ms 与 1,513 ms。第一项包含故意丢失响应触发的 3 秒 Hub 请求超时。这里的耗时是隔离场景总时间，未测生产吞吐与模型时延。

Claude 只验证 scoped SDK 入口的工具列表、编辑审批钩子和路径拒绝。全浏览器、实体移动端、实际安装的应用及模型、物理跨机、Windows/macOS、正式账本迁移回退和正式上线均未进行。旧来源文件及同期未提交差异保留在 `retired-source-before.tar.gz` 和 `retired-incoming.diff`，用途是追溯。
