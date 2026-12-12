# Remote Agent 当前交接

## 2026-12-12 · 通用 Channel 与微信统一通知（dev 候选）

- lihe dev 基线 `9e624dd4`，源码指纹 `afd9480c7c8c`。单一 Channel 运行器接收普通文字及自然切换，先保存微信入站，再按原请求键和节点核对任务。截断、重启或订阅失效从原任务账本恢复。任务终态投递后清理渠道关联。
- Hub 在现有机主管理入口配置来源主体、电脑、任务范围及收件 Mailbox。原生任务、Fusion 和外部程序共享通知流，通知正文与结构化产物按专用授权投递。文件沿现有 Hub 传输并核对 SHA-256。Fusion 自动选主控跳过离线软件，显式工作项续接沿用原绑定。
- 本轮 135 项相关回归、166 项 Core 契约、7 项 Rust 单测和静态检查通过。隔离真实 HTTPS Hub 验证三类通知，原生和 Fusion 采用签名 Relay 事件夹具。候选制品快照离线安装微信依赖并验证状态入口。现行微信 POC 和正式 RA 继续运行原配置，本轮无真实微信收发或媒体上传验收。运行、升级及剩余前置见 [通用 Channel](docs/repair/channel-gateway.md)，证据在 `_shots/channel-convergence/`。同期改动保留。

## 2026-12-12 · Hub 通用 Agent 通信审查收口（dev 候选）

- lihe dev 基线 `9e624dd4`，候选源码指纹 `fd9019519495`。会话可离线、退役及恢复，退役停止新投递，原消息和回执保留。发现走索引及游标，现有图形页按方向聚合近期关系并支持按需查历史。已有签名 WebSocket 推送状态，正文仍仅消息参与会话可读。
- Hub 和 Fusion 共用存储、投递与已读回执语义。Fusion 省略 `app` 时按原绑定、软偏好和可用设置选择。真实隔离双 Relay 的 Codex 用例 `03fe82e9-07ec-4115-9a84-506a0337eba6` 复验了主控选择、原线程续接及投递回执，测试会话已归档。
- 本轮 147 项定向回归、5 项 Rust Hub 单测和静态检查通过。6,000 会话与 25,137 消息的规模验收找回 97 个近期方向。原 744 项全量结果对应上一轮 `3c5e33e8d6a5`。使用契约、归档方式、接入依赖与未验收平台见 [通用 Agent 通信](docs/repair/agent-mailbox.md)，证据位于 `_shots/agent-mailbox-audit/`。候选留在 dev。

## 2026-12-12 · Fusion 通用异构协作（dev 候选）

- lihe dev 以能力及用户显式选择确定主控，保留匹配的会话复用。外部批次可逐项选择本机 Worker。原生工具回执统一读取，MCP 与 PWA 共用 Worker 能力投影并展示按原生轮次关联的子 Agent。
- 本机协作统一为队友发现、进展／求助／建议、收件箱及确认。AGY 接入会话级 MCP，Claude 增加 SDK 子 Agent 观察。普通 Hub Worker 通过后续原生轮次接收 inbox。lihe 同机隔离双 Relay 实测两个工作项均交付 46，第二个工作项 `60021621-bee1-4634-9370-2c6c298c1352` 验证了同一原生会话的 inbox 续接。
- 本轮定向回归 55/0，静态检查通过。源码指纹 `a49aa262a9e4`，候选未发布。Grok、Devin 的隔离原生认证仍阻塞完整异构验收，双物理机与浏览器实机待验。见[执行器矩阵与证据](docs/repair/fusion-heterogeneous-collaboration.md)。
- 第一阶段已验证的 Codex V2 双原生子 Agent 与独立 Worker 交付 59 保留。阶段证据和回归 79/0 见 [Native-First 第一阶段](docs/repair/fusion-native-first-phase-1.md)。

## 2026-12-12 · v623 首页、额度与会话界面已发布至 Pages

- main 与 v623 为 cfc11c4d，仅 15 个 app 文件。dev 单独更新布局回归 9e624dd4。Pages 5c7c293b，保留 url.json，公网 117 项及三个 SW 入口逐字节匹配。隔离回归 731 通过、0 失败、3 跳过。见 [记录](docs/repair/ui-615-review.md)。
- lihe 运行 v622，有一条 RUNNING；sysu 上轮因终端占用未从 v621 切换，仍有 OCE 进程。两机均已启用 ra-cut-v623-on-idle.service；sysu 等 lihe 公网 v623 及终端和实验退出后直接切换。勿重复启动。核对 lihe _shots/rel623 和 sysu /home/sysu/atest/ra-v623 下 ship.log、ship.exit、relay.log、pwa.log 及运行目录。固定 Hub 无改动。

## 2026-12-12 · Feedback fe5e7301 诊断与恢复（dev 候选）

- 核实 lihe 到 rong 的节点委派缺口、原跨机传输取消和 Codex 精确路径隔离不支持。候选细化 peer 拒绝、协作消息、glob 超时和传输阶段，沿用现有权限。
- 源码指纹 `bede2d600ab6`，76 项定向回归和静态检查通过。候选待发布，B3/CWM 原生 Work 回调仍未确认恢复。见 [批次记录](docs/repair/feedback-fe5e7301.md)。

## 2026-12-12 · Feedback c09e20e2 Fusion 调用契约与恢复指引（dev 候选）

- 核对 B1、B2、B3 的初始回执。Fusion 原生 peer 声明和错误回执明确 `action/target/params`，路径限定只用于读。批任务授权在创建前校验，后续失败按原回执查回已建工作台及只读核对调用。
- 绑定模型明确不可用时在排队前返回原生候选，冲突可查当前原生设置。停止参数和事件校验阶段可诊断，B3 原回调尚未确认。简版命令描述显示 8192 字符上限。
- 当前源码指纹 `4851cc714107`，58 项定向回归和静态检查通过。候选待发布。见 [批次记录](docs/repair/feedback-c09e20e2.md)。

## 2026-12-12 · Feedback 86a063e0 重启状态、Codex 首轮与跨机派工

- dev 保留明确未派发的 Fusion 主控失败，并在指定工作项报告恢复原因。全新 Codex 会话的 `when=now` 按原生空闲校验启动首轮，已证实的提交前拒绝有精确 FAILED 回执。Worker 的既有授权与被拒原因分别可查。
- rong 运行 v623 压缩包修正版。Fusion stdio 入口打包修复已在原安装形态验收，主 Agent 和 Worker 的 sysu 原回执均成功。lihe Relay 复核为 v623。
- 本批开发指纹 `425c2a3f6625`，定向回归 64/0、静态检查通过，新增候选待发布。证据与历史回执见 [批次记录](docs/repair/feedback-86a063e0.md)。

## 2026-12-12 · Feedback 332823e6 观测与授权恢复（dev 候选）

- 已上线的 v621 批次接手、回调指引与 Cursor 历史占位按原记录复核。dev 给 `get_host_resources` 增加普通、Fusion 主控、Worker、历史占位与完整性视图。
- R04 原尝试在 v619 的授权复核中失败，原生未提交。v621 查回同一工作项已有后续原生接收。dev 补充安全授权诊断及精确工作项恢复说明。候选指纹 `6ffbb579dd03`，匹配内核定向回归 51/0。见 [证据与发布状态](docs/repair/feedback-332823e6.md)。

## 2026-12-12 · v621 固定 Work 正式上线

- 经用户授权补发手机固定入口 https://xrdiao.github.io/remote-agent/ ，gh-pages 提交 `d67cbdc4`。保留远端 url.json，仅同步 v621:app。Pages 构建成功，117 项网页资源及 3 个 sw.js 请求均与正式版逐字节一致，旧 v617 更新请求已返回 v621。证据 `_shots/cut-v621/pages/results.json`。后续前端发布需区分 Relay 网页和独立 Pages 入口。

- lihe main 已快进到 `85abdafb8df9d19c86e9d7abf3f5b0b132b9ba81`，轻量标签 `v621`，正式包 SHA-256 `7cfb0042b4d8315c9ff7b5d7c6604e88de50fa2e61b4c390840abb909013cdc7`。正式包清单与 Git 一致。固定 Hub 的公开 MCP 版本 `1.0.0+sha256.588df32d12f5`，原 OAuth 主体授权前后一致。原 Work 授权已读回两节点、既有反馈回执和 3 条订阅。
- lihe Relay PID 2118900、sysu Relay PID 372185、sysu Hub PID 372288，均运行 `v621-85abdafb`，NRestarts=0。两台 Relay 各 117 项网页资源全部实读通过。本轮没有部署其余节点。
- Cursor 历史任务 `53396379-05ea-4151-b5b3-7ae8346098cb` 已按队列原始取消证据由 Rust 内核结清。最终任务 CANCELLED、native_queued=false、native_queue_cancelled，原发送操作 ACKNOWLEDGED，两机占位为空。反馈 `d4e80256-1e44-40c0-94c8-f4dfb1a88212` 对应修复已上线，不用重复清理。
- 含工作空间和会话 UI、Fusion 工作项状态与回执、反馈维护改进。全量 731 通过、0 失败、3 跳过。首包因页面样式 404 已自动回退；正式包补齐工作台和 Fusion 样式路由，补测入口及制品各 5/0。见 [版本记录](docs/repair/v621-state-feedback.md)。证据位于 lihe `_shots/cut-v621/retry/`、sysu `/home/sysu/atest/ra-v621/retry/`，前一层保留首轮回退与备份。
- OCE R04 首次主控尝试在 v619 未派发，错误 durable_dispatch_not_authorized。恢复后工作项状态与尝试回执不一致，已反馈 `86a063e0-2ffc-4595-9b61-07349a99072c`，切版未重发。手机实机外观及真实 Work 事件唤醒未在本轮验证。

## 2026-12-11 · v619 固定 Work 正式切换

- main 快进并打 v619，提交 167f6476dc017df7a815f737181b60b425a4b1e3。制品 SHA-256 0a7e13011a02bb6b9ad1a9cd25e2417ab9c7d828fe2fd3d34770e10c2279cb15，MCP 版本 1.0.0+sha256.26f37e1c26f6。固定 Hub 和 lihe Relay 使用正式制品，保留 OAuth 主体、授权及 Relay 配置。lihe 在 PartyMimic Codex 完成后切换，两个服务 NRestarts=0。
- 冻结源码回归 719/0。正式制品与已验收候选的 932 个清单源码文件及跟踪文档、测试逐字节一致，正式制品 MCP 合约 13/0，反馈与事件定向 5/0。原生接口可发现 feedback_batch 的 flush，默认 5 条或最早一条满 24 小时。
- 原批次 13f4a366-a4cd-4e7e-9f42-d7afff8162e5 用原结果补交，回执 b70838a3-cd93-43c3-86ea-b70a622a3363。两条结果均有原 ID 的 feedback.resolved。OCE 原订阅接受结果并记录触发。G1 原会话尚无原生订阅，结果事件保留供回放。两个受影响的 webhook 签名密钥均已换新，旧密钥已移除。
- 固定节点切换证据见 _shots/feedback-combined-release/formal/ 和 sysu 的 /home/sysu/atest/ra-feedback-v619/。Fusion 新终态事件的真实 Work 回放仍待 OCE 会话订阅验收。

## 2026-12-11 · Fusion 主 Agent 终态回调与恢复（dev 候选）

- 首个真实反馈批次唤醒当前 Work。批次 `13f4a366-a4cd-4e7e-9f42-d7afff8162e5` 的两条反馈分别涉及 Hub 终态推送和 Fusion 重启恢复。
- dev 增加 `fusion.main_terminal`、重启回收工作项的一次定向恢复，以及活跃和排队主控轮次和 `next_call`。候选静态、Rust Core 2/0、定向回归 66/0。正式 Hub 的事件目录和真实 Work 唤醒待发布验收。见 [Fusion 终态回调与恢复候选](docs/repair/fusion-work-terminal-recovery.md)。
- 首批结案请求 `3d5a4d86-c14d-4aed-acc9-45c462568263` 被线上旧输入校验拒绝，返回 `invalid_results`。上线后已沿原批次补交，见上方 v619 记录。

## 2026-12-11 · 在线提前处理反馈（dev）

- 维护主体可用 `feedback_batch(op="flush")` 立即创建一批并发出 `feedback.batch_ready`。沿用现有批次、授权和回执。重复请求读回原回执，已有批次时返回原批次，常规阈值保持 5 条或 24 小时。修复同一动作的结案结果数组校验。
- 定向批次回归 4/0，公开 MCP 合约 13/0。隔离 Rust Core 验证提前出批生成 1 个就绪事件、结案生成 1 个原反馈结果事件，后续报告仍等待常规阈值。证据见 `_shots/feedback-online-flush/`。线上 Relay 保持运行，开发改动尚未发布。

## 2026-12-11 · 反馈批次唤醒 Work

- 固定 Hub 已上线事件候选 `1.0.0+sha256.0e8a72048f07`，OAuth 主体沿用。MCP initialize 公开原生事件能力，支持反馈批次就绪和按原反馈 ID 投递结果。现有 Hub 拉取订阅沿用已有路径。
- 单独从原正式候选叠加本轮事件与 Work 派发改动，归档 SHA-256 为 `c80f42066ff83b9d4f0d617ef135054b28ad436331991f573193486af33fbed3`。冻结包回归 715/0，实际隔离 Core 验证第 5 条产生 1 个批次事件，Work 交付后按原身份写入 5 个结果事件。证据在 `_shots/feedback-work-native/`。
- G1 实验任务已停，lihe Relay 随后切到同一候选并激活 Work 维护。服务稳定，沿用原 OAuth。运行配置为 5 条或最早一条等待 24 小时，目标模型 6.2 Sol、High、Standard。固定 Work 已刷新工具并登记专属会话。两条真实反馈提前出批，宿主记录了该次唤醒，维护结果已沿原批次补交。设置与结果回传见 [RA 自我调整](docs/integrations/ra-self-adaptation.md)。

## 2026-12-11 · Hub 会话寻址与反馈处理进度（dev 候选）

- 基于线上 `b53daa9e8528` 的两条反馈，`list_sessions` 返回稳定 `session_id`，可直接读取会话、发送和提交受跟踪轮次，Hub 按现有节点与原生地址路由。隔离 HTTPS Hub 验证同一原生线程与原键回执。
- 反馈提交和原回执查询显示现有批次状态、触发条数及等待截止时间。默认 5 条或 24 小时，沿用原结果事件。候选未正式发布，证据见 [Hub 会话与反馈进度](docs/repair/hub-session-feedback.md)。

## 2026-12-11 · 固定 Work 已切换反馈批处理与传输授权续期

- 固定 Hub、lihe Relay、sysu Relay 已上线同一冻结候选 `1.0.0+sha256.b53daa9e8528`，归档 SHA-256 `d20a795b24e81082e992022e8c7c5a719547b7c934df1a20cb180f89f583c5bb`。切换前相关节点无运行任务或待审批，lihe 历史 Cursor ACK 按原账保留。Hub、lihe、sysu 三服务 `NRestarts=0`，四机已重新在线。
- OAuth 主体与授权切换前后比对一致。固定 Work 用原授权查回上一轮反馈回执。lihe 运行目录读到 `batchSize=5`、`batchMaxWaitMs=86400000`，在已部署代码上验证达到第 5 条触发，以及低于 5 条在原提交时间满 24 小时触发（时钟推进，覆盖重启续算）。
- 固定 Work 跨机传输 lihe → sysu 完整制品 12,299,044 字节，越过此前失败的 8 MiB，原操作 `31a0bbcc-5142-42d4-97f2-232225933b2c` 到达 COMPLETED。目标实际 SHA-256 与源制品一致。原始回执和批处理结果在 `_shots/feedback-batch-transfer-work/`，sysu 切换日志在 `~/atest/ra-feedback-batch-transfer-work/`。
- 冻结候选静态、传输回归 26/0、批处理 2/0。首次全量回归的 Hub 回执套件因隔离解包缺少测试目录失败，创建目录后该套件 19/0。其余套件沿用首次通过结果。

## 2026-12-11 · Hub 长传输授权续期（dev 候选）

- 固定 Work Hub 原传输在正式 v618（`63235edebc89`）停在 8 MiB，两条反馈指向同一操作。`17f10c1e353e` 是反馈提交版本，也是此前隔离复现所用归档，两版共享该传输授权逻辑。隔离 HTTPS 双 Relay 复现了权限保持有效、策略版本更新后误报撤权。候选沿原授权重新校验失效租期，同一操作完成且目标 SHA-256 匹配，真实撤权仍失败。
- 候选已冻结并包含当前 dev 的自适应改动。这份独立归档作为历史候选保留，最终合并上线见最上方记录。版本、原回执和验证见 [Hub 长传输授权续期](docs/repair/hub-transfer-authorization.md)。

## 2026-12-11 · RA 自我调整（dev 候选）

- lihe 已将反馈维护配置设为 `gpt-6.2-sol / high / default`，现有维护会话读回 GPT-6.2-Sol、High、Standard。dev 已补齐每个批次在新建或续接时显式传递三项设置，并按批次持久化用于原键重试；定向回归 2/0。固定 Work 仍以现有原生维护会话执行，显式派发逻辑待切版。
- dev 已加入批量维护策略。待处理反馈默认满 5 条或最早一条等待 24 小时后启动一批，开发期间收到的反馈重新按下一批计算。重启沿已保存的时间恢复。阈值见配置说明，固定 Work 生效状态见最上方记录。
- 从 v618（`7a200a73`）实现 `ra_control feedback`。Core 持久化同主体近期操作引用、运行指纹和结果事件。Hub 可将省略目标的反馈送往唯一已授权维护节点，保留跨节点的操作证据和原请求键。
- 现有事件回调触发普通 RA 原生任务。后续反馈续接维护会话，由维护 Agent 对运行版本和实际证据做归并，交付结果以 `feedback.resolved` 回到反馈者。按原生任务和发布授权处理候选。
- lihe 的 Codex、Claude Code、Grok Build、Devin 与 OpenCode 已更新同一版全局执行原则，替换此前完全一致的旧版全局文本。保留项目规则，Fusion 通过现有会话初始化和派工上下文传递原则。
- 隔离原生 Codex 会话 `01a26394-a09b-7dd3-91f5-d383d66fbdfb` 自动交付改善命令超长提示的候选，并在同一会话归并第二条反馈。两条结果都已回传。该轮发现前置拒绝操作 ID 未被自动关联，已修正并用独立 Core 回执复验。原生记录见 `_shots/self-adaptation/native-3.log`，修正后的原操作关联见 `_shots/self-adaptation/receipt.log`。
- 经用户授权，固定 Work MCP 与 lihe Relay 已接入冻结候选 `1.0.0+sha256.17f10c1e353e`（归档 SHA-256 `63bb263621203eb169922eba80289a99ca34c7517fb30e60c425b763bce3484c`）。保留 Hub 数据、现有 OAuth 与节点配对。候选全量回归 710/0，静态、Rust Core 单元与契约通过。固定 Work 已通过原授权从目录发现 `feedback`，并自动寻址 lihe 维护节点。
- 固定 Work 端到端复验中，真实 12,291,647 字节文件传输在 v618 的 8 MiB 处报 `transfer_authorization_lost`。反馈 `c3d43810-eb0f-4f98-afa4-3bc90f83612a` 自动触发原生开发任务，交付经验证的传输授权续期候选，并由固定 Work 拉取到候选结果事件。第二条 `6697e282-a96d-44f1-846a-37699523589c` 补充了旧版运行证据，复用原生维护会话并归并到首报，结果同样回传。真实事件见 `_shots/self-adaptation/work-results.jsonl`。
- 传输修复归档 SHA-256 `b75de872f41ec7fc3d009488b2a95aba410af772158caa7e69258354627f7d88`，开发树 711/0，冻结包传输回归 26/0。修复制品和记录见 `_shots/feedback-transfer-authorization/` 与 [传输授权续期候选](docs/repair/hub-transfer-authorization.md)。
- 本轮使用已知真实摩擦验证固定 Work 的提交、回调、归并及结果回传。浏览器阻止从当前任务创建独立的 Work 会话。普通任务中 Agent 自主发现反馈入口的验收，待用户新开 Work 会话后收集证据。配置和验收方式见 [RA 自我调整](docs/integrations/ra-self-adaptation.md)。


## 2026-12-11 · v618 正式源码发布

- 以已上线验收的冻结包 `4db34b4d3e04982abe3604fd91b852dfeccd27302bfb6026681a316b4a6ac4bd` 为发布基准，926 项运行文件摘要与 dev、lihe 实际运行目录一致；全部开发变更与冻结归档一致（仅 HANDOFF 为上线后记录）。
- 冻结包回归 709/0，静态、Core 契约与差分均通过；真实 ChatGPT Hub 复验完成会话续接、跨机命令、双端传输摘要、原键恢复、只读拒绝。
- Hub、lihe、sysu 已运行 `1.0.0+sha256.63235edebc89`，无需再次重启。NUC 增量重建后 926 项运行文件一致，切换独立单元报告 RELAY_CUTOVER_OK，PID 2196899、NRestarts=0，Hub 在线、只读，保留绑定及原网络配置。
- Windows 新 Core SHA-256 `4b493eaa9a2fdb5fd4732f85dd25fc0bf2fdf76a22defde79cba97679281d4de`，暂存目录 `D:\\jupyter\\remote-agent\\release-v618-20261211` 的 926 项文件、Core build commit 与 manifest SHA-256 均已实机验证。独立计划任务 `RemoteAgent v618 rollout` 已启动；随后 Windows Hub 离线且公开 MCP 返回 502，最终切换/回退结果无法从远端确认。待节点恢复后检查 `.runtime/v618-release-20261211/cut-status.jsonl`、`cut.status` 与计划任务，不宣称 Windows 已上线。原安装保留，未修改 Hub 权限或配对。
- 本地正式 main 快进及 v618 tag，不向远端推送。冻结归档和证据见 `_shots/mcp-final-close/final/`。

## 2026-12-11 · MCP 最终交互候选正式上线

- 固定 `https://ra-hub.xrdiao.stream/mcp` 与 lihe、sysu Relay 已运行 `1.0.0+sha256.63235edebc89`。PID 分别为 261641、1516567、262118，NRestarts 均为 0。Work OAuth 主体与授权校验一致，四节点在线，NUC 和 Windows 维持只读。
- 真实 Work 新建 Codex 任务。原样执行回执中的 25 秒条件等待，运行中返回 `timed_out:true`，再按原任务 ID 读到 COMPLETED 和预期输出。省略目标用原提交键找回同一操作和完成任务。
- 真实 Work 从 sysu 向 lihe 传输 3 MiB，逐次执行回执中的带版本条件等待，看到进度和完成。按原键取回同一操作，实际目的文件的 SHA-256 匹配。NUC 的控制调用及目标契约查询都返回 `node_inbound_read_only`，没有重试指令。
- 切换前检查任务与终端。首轮 Relay 的本机探针选错入口并自动回退，修正后用已验证的本地健康页和公开 MCP 验证通过。历史 Cursor ACK 占位保留，原生会话空闲。正式身份、任务和历史沿原路径保留。
- [真实 Work 回执及切换证据](_shots/mcp-final-close/official-live-cutover.jsonl)，[候选校验](_shots/mcp-final-close/final/SHA256SUMS)。

## 2026-12-11 · MCP 最终交互收口（dev 候选，未上线）

- 长任务、传输及关联的原操作继续沿原 ID 观察。进行中回执提供可执行的 `next_call`。条件等待最长 25 秒，窗口内无变化返回 `unchanged:true`，等待超时不改变任务。权威失败、撤权、终态和 UNKNOWN 保持原语义。
- 工具清单直接提供常用读写参数。目标只读、功能不支持、节点离线各有独立错误。默认回执省去配对 ID、时间戳、重复传输 ID、路径和等值工作区范围。详细证据用 `detail:true`。
- 已在当前正式 Work MCP 实际观察 Codex 与双机文件回执。同版隔离 HTTPS 对照使用签名 Hub、两个独立 Relay 和相同 9 MiB 文件。正常调用 8→3，响应 5854→1475 字节，文件摘要一致。固定暂停样本端到端 1.53→1.86 秒。候选未接外部 Work OAuth。
- 冻结候选、SHA-256、真实 Work 记录、隔离对照与回归结果见 [_shots/mcp-final-close](_shots/mcp-final-close/)。沿现有授权访问，正式 Hub 与 Relay 无切换。

## 2026-12-11 · Fusion Hub 正式切换与 Work 复验

- 固定 Hub MCP 已切到 `1.0.0+sha256.adfb809831f4`。原 Work OAuth 主体与 lihe、sysu 的控制授权继续生效，两台 Relay 均未重启。
- 旧 Fusion 回执现在补齐 `next_call.target`。真实 Work 新建隔离 Fusion 任务后，原样执行回执的 `next_call` 即可观察状态。Hub 将条件等待限制为 25 秒，实测一次工具往返 34.4 秒后返回运行中，未误报撤权。验收任务已停止并清理。
- NUC 与 Windows DXR 已上线同一版本并以只读权限接回 Hub。真实 Work 已确认两台可读，Windows 仅开放 `D:\jupyter\remote-agent`。NUC 网络保护、账号、原直连配置保持原样。
- Linux 冻结包 SHA-256 为 `7fb82aa6ba497497ca9a184ede80386dbdcfd2d013a84ba96776990f54bff00a`。Windows Core SHA-256 为 `0936cbb09339bdcc665a771c582ecba7ee6e6738b14e18f65c07bfca4c73b448`。静态检查通过。发布回归 706 通过、0 失败、3 条条件跳过，Rust Core 164 通过，差分回归 148 通过。
- 已撤销临时验收节点并停掉临时进程。废弃 v2 Hub 存储退出运行路径，归档保留 184 条历史回执。旧 Cursor 占位已在 v621 结清。
- 冻结包、校验值及 [Work 和部署回执](_shots/fusion-release-20261211/validated/live-rollout.jsonl) 位于 `_shots/fusion-release-20261211/validated/`。

## 正式 sysu 与 lihe Relay 接回 Hub v3（2026-12-11）

sysu 和 lihe 正式 Relay 使用固定 Hub 当前制品 `71e4ef1171f7f6a0bf943231d767b601ccd89815c735a9aba4d994ce29d3c646`。sysu PID 257995，lihe PID 1424345，Hub PID 256928，NRestarts 均为 0。两台直连 MCP 沿用原 OAuth 设备 ID。Work 继续使用原 principal，目标为 sysu、lihe 和原 sysu-validation。节点互控方向仅启用 lihe → sysu。sysu 空闲终端经确认关闭。lihe 按用户指示切换，原 Cursor ACKNOWLEDGED 台账记录仍在。

真实 Work 通过在线、可控和 Codex 能力筛选选中 lihe。Codex 主 Agent 首轮自行完成两个 JSON，无 Worker 派发。独立核对本机汇总为 3 条、合计 36、最大项 jade 19；sysu 的 34 字节输入和 SHA-256 一致。首轮原生执行约 27.2 秒，Fusion 未登记交付。续接同一工作项一次后，`deliver` 已登记，两份产物保持原样，Work 状态为 completed / delivered。

本轮发现 Hub 的 Fusion 回执 follow-up 缺少目标，35 秒观察超过 30 秒授权租期并会返回 device_pairing_revoked。dev 已补齐嵌套回执目标，单次观察上限改为 25 秒，并提醒主 Agent 在核对完成时登记交付。源码完整静态检查与 24 项定向测试通过，线上仍使用本轮已验收的冻结包。

现场证据 `_shots/production-nodes-20261211/ACCEPTANCE.md`。NUC 和 Windows 尚未切换。

## Work MCP 真实复验与错误恢复修复（dev / 3cd439d1，2026-12-11）

现网 Work 已实测目标别名、原键只执行一次、条件能力查询、命令退出码、离线和重连事件 ACK。共用 MCP 出口现保留结构化动作拒绝和恢复信息，OAuth 质询保持独立。默认 Hub describe 正文 5,137 B → 2,719 B，Standalone 3,840 B → 2,047 B。事件订阅使用顶层 target，ACK 沿原订阅 ID。完整静态检查通过，冻结包全量 705/0（3 项条件跳过），Core 164/0，差分 148 项零差异。

冻结包、SHA-256、真实 Work 轨迹、前后 HTTP 对照和发布门禁见 `_shots/work-hub-followup-20261211/ACCEPTANCE.md`。固定 Work 入口已切换到 SHA-256 `71e4ef1171f7f6a0bf943231d767b601ccd89815c735a9aba4d994ce29d3c646` 的制品。sysu Hub PID 256928，NRestarts=0，保留原 v3 数据及 Work 授权。真实 Work 已顺利执行错误恢复的 next_call，lihe ↔ sysu 临时隔离节点实际双向传输、SHA-256 和权限拒绝均验证。测试完成后撤销临时 lihe 节点和授权，保留原 sysu 验证节点。正式 lihe/sysu Relay 未重启，该轮正式节点的状态见顶部的新一轮登记。切换与双机原始证据见 `_shots/work-hub-followup-20261211/fixed-rollout/FIXED-ROLLOUT.md`。

## Fusion 自主派工与跨机资源（dev / 3cd439d1，2026-12-11）

Worker scope 使用执行目录下的实际路径。跨机文件引用与权限用 task peerGrants 表达，工作项授权和目标当前权限仍为上限。原生 Codex 主 Agent 已用真实 Fusion 并行派工并交付，原始证据见 `_shots/fusion-agent-native-20261211/`。双物理候选 MCP 业务、原生交付和 705 项全量回归通过。

本次发布使用全新的 v3 Hub 数据目录。节点重新配对，需要访问的客户端重新登记和授权。旧 Hub 账本、历史回执、授权记录和事件游标不导入新库。

经用户授权，sysu 正式 Hub 已由 v2 切到冻结候选 v3，固定 MCP 地址为 `https://ra-hub.xrdiao.stream/mcp`。公网健康检查报告协议 3。正式 Hub PID 255555，NRestarts=0。新库独立初始化，原 v2 数据目录保留用于回退。正式 lihe 与 sysu Relay 未重启。新 Hub 当前仅重新登记隔离验证节点 `sysu-validation`，旧正式节点的 Hub 路由尚未恢复。

ChatGPT Work OAuth control 已用实际 `ra-hub` 连接通过验收。发现 `sysu-validation` 已在线且权限为 control，按名称创建临时文件，按原操作 ID 无目标查回 SUCCEEDED，读取文件所得 SHA-256 与回执一致，临时文件已清理。原始轨迹见 `_shots/fusion-agent-native-20261211/work-fixed-hub-oauth.jsonl`。切换证据和回退配置见 sysu 的 `~/atest/ra-hub-v3-cut-20261211/`。首次因 systemd drop-in 排序自动恢复 v2。再次切换先核对生效的运行目录，随后验证公网协议版本和节点上线。

## Agent-Native MCP 交互审计候选（dev / 3cd439d1，2026-12-11）

Hub 同一个写入围栏支持并发等待和独立 detail 投影。直连 Hub 的普通写入失去回复时，在现有连接按原键做一次有界回执读取；配对 Fusion 沿原发起端对账。授权失败直接给出授权缺口，撤权后不投影原回执。目标已知且离线时，状态检查指向该节点。节点快照按可观察的业务字段变动发布。共用 MCP 简化原回执查询说明并纠正只读 OAuth 提示。

正式 lihe → sysu 已现网实测文件传输、原回执和目标 SHA-256；独立候选在 lihe 的两套隔离 Relay 和 Core 上验收。最新候选、发布门禁、原始轨迹、摘要与 SHA-256 位于 `_shots/hub-v3-mcp-audit-20261211/`（见 `AUDIT.md` 与 `SHA256SUMS`）。固定 Work OAuth 控制授权及复验状态见顶部。正式节点按全新 v3 数据目录方案重新配对。正式 lihe 服务 PID 430611，NRestarts=0。

## Hub v3 独立验收修复候选 v618（dev / 3cd439d1，2026-12-10）

已修复独立验收的子集驱动崩溃、节点登记菜单缺失和无 Agent 终端冷启动恢复。候选停在 dev，等待下一轮独立实机验收。

- P0。Launcher、探测与窗口发现共用实际启用的 registry。空驱动也发完目录，显式传入未启用的驱动不会启动。最终解包后，用已批准的 Chrome 身份对空驱动、Codex、Claude、OpenCode＋Devin 和默认全驱动各刷新两次。Relay 保持存活，目录仅含已启用应用。驱动运行时处于隔离未就绪状态。
- P1。「菜单 → Agent 与连接 → 这台电脑的 Hub 接入」打开已有节点登记页。「自建 Hub」继续用于机主管理，节点卡接入已有撤销动作。真实 HTTPS Hub、WebSocket、两个浏览器标签完成申请、匹配公钥指纹、批准、上线、重连和撤销。
- PTY。通过获准的 RA 只读取得 sysu 日志。旧候选在 lihe 的实际 Bash PTY 上写文件成功，刷新发出了原 PTY 的新订阅，但页面误等 Agent 就绪，Relay 未发快照。修复后保持“默认进入概览”设定，恢复终端视图时无需先有 Agent 会话。新候选在真实节点上线后停止隔离 Hub，刷新回到同一个 PTY ID 和 PID，两个输入均有文件和回显证据，随后删除测试终端。
- Linux 制品 `_shots/hub-v3-independent-repair-20261210/ra-hub-v3-linux-v618-repaired.tgz`，SHA-256 `f00a650859d8ecc5d5c98a35caf7509da1ab04d9156e218860cec126b540646a`。926 项运行源码逐项匹配。Git-free 解包完成离线安装、真实 PTY、公开 MCP 工具发现和本机隔离只读 OAuth/CLI 冒烟。原始独立验收及旧包证据保存在 `_shots/hub-v3-independent-20261210/`。
- 静态检查通过。Rust 构建和单测通过，Hub 5/5、Core 2/2。Core 契约 164/0，socket/stdio 差分 148 项零差异。完整回归 700/0，3 项既有条件跳过。定向驱动、Hub 界面和恢复回归 39/0。原始日志、源码指纹和制品校验见 `_shots/hub-v3-independent-repair-20261210/`。
- 下一轮 A–F 见 [Hub v3 独立复验](docs/testing/hub-v3-independent-acceptance.md)。工具平台的候选 control consent 和 Codex 隔离 `app-netguard/role` 仍为外部阻塞。真实原生模型、Fusion、物理多机重验、Windows/macOS、实体手机及真实账本迁移仍待对应授权或环境。

## 历史验证记录

### Hub v3 前一 Linux 候选（dev / 3cd439d1，2026-12-10）

目标架构保留 Node HTTP/WS/MCP/OAuth 与移动网关。Rust Hub 独占 SQLite、权限事务和授权投影，目标 Core 负责原生派发、审批、取消、原回执和 Outbox。回环测量未发现需要重写网络层的证据。本轮只在 lihe 开发树与本机隔离环境操作，候选未发布。

- 修复 Standalone 配置 OAuth 后签名 HTTP 在本机 Host 被拒绝。修复 Hub owner 撤销不推进策略世代的问题，目标 Relay 的短期授权缓存随撤权失效。去除 Hub v3 对旧布尔移动能力的推断。定时维护只清理任务路由索引，原操作围栏保留。
- 标准指纹纳入 CLI、Schema 和平台启动入口。显式候选打包冻结未提交工作树，使用同一快照构建 Core 和 Hub addon。Git-free 解包通过 HTTPS Hub、管理 socket、OAuth CLI、Standalone Core/PWA 与 PTY 冒烟。离线安装使用缓存依赖和匹配 Node 头文件。
- 合成旧布局迁移引用原公钥、OAuth 主体、原绑定操作与事件 ACK 游标，旧 UNKNOWN 围栏未重新派发。恢复备份 SHA-256 与原字节一致。旧 `computers` 布局被拒绝，源库内容保持。
- `npm run check` 通过。Rust Hub/Core build 与单测 5/5、2/2。Core 契约 164/0，socket/stdio 差分 148 项零差异。完整回归 699/0，3 项既有条件跳过。候选回环采样 156 次零错误，八节点发现 p95 6.91 ms，短命令 p95 48.39 ms，350 ms 写锁期间健康和发现 p95 分别为 1.14、1.23 ms。
- 原始回归、样本、迁移和制品指纹见 `_shots/hub-v3-final-closeout/`。正式迁移前的最小核对和各实机边界见 [Hub v3 架构](docs/architecture/hub-v3.md)。实体手机、商业原生应用、Windows/macOS、物理多机和正式数据迁移还需各自验收。

### Command API 与 Identity（dev / 3cd439d1，2026-12-10）

本机隔离候选接入版本化 `/api/command` 与签名 WS 命令。Standalone 旧 PIN、旧未兑换密钥导入和旧配对客户端路由退出授权路径。登记沿申请、批准与绑定兑换完成，原公钥、已生效 OAuth 和 Core 历史沿原身份查询。基线 HEAD 为 `3cd439d15f63ce9572447bce5c6284209e8759b9`，候选未上线。

- MCP 和 OAuth HTTP 共用 registry 与 dispatch。CLI 从 stdin 传同一 JSON。Standalone PWA HTTP 和 WS 使用原配对设备，Hub 手机窗口使用原 owner，经 Hub 当前策略和签名上下文到目标 Core。PWA 概览的已定位会话写入改走 `manage_session`。旧概览 WS 分支拒绝这些动作，原生输入、附件、UI 特有会话交互和终端流沿各自 transport。旧 Hub 调用 HTTP 残留分支已移除。
- Core 将 PWA 原生发送的请求键与已有操作在同一事务绑定。对账查原键和原操作，原始 UNKNOWN 不重投。历史发送只允许原签名主体读回，权限和身份之间没有隐式转换。版本化接口复用原有目标、工作区和错误恢复。
- Standalone `npm run pair` 开启本机批准窗口，终端和回环批准页使用独立凭据。二维码只含登记定位信息。PWA 兑换验证公钥签名、PKCE、Origin 和配置的 TOTP。OAuth 在成功完成 PKCE 兑换时登记对应 client，支持原 token refresh。在线邀请只能由原入口批准，并在登记写锁中复核撤权。重启后已登记密钥继续可用，未兑换申请须重新批准。
- 完整离线回归 699/0，3 项既有条件跳过。定向 42/0，独立 Standalone OAuth 重启及撤权复跑 1/0。静态检查通过，Rust Hub/Core 构建及单测 5/5、2/2，Core 契约 163/0，socket/stdio 差分 148 项零差异。真实签名回环 WS/HTTP 测得同一任务和同一原生会话续接。Hub OAuth 的 MCP/HTTP/CLI 查回同一回执，目标执行一次。
- 隔离证据、安装和迁移边界见 [Hub v3 架构](docs/architecture/hub-v3.md) 与 `_shots/command-identity-convergence/`。实体手机、完整浏览器、商业原生应用、Windows/macOS、物理跨机及正式身份或账本迁移回退尚未验收。该轮沿用 615 秒观察证据。

### Agent-Native 运行闭环（dev / 3cd439d1，2026-12-10）

Fusion 远端 Worker 已使用目标 Core 回执、任务状态及原生归属区分失败、待用户输入、UNKNOWN 和暂时无法观察。只在 lihe 开发树及本机隔离环境验收。基线 HEAD `3cd439d15f63ce9572447bce5c6284209e8759b9`，保留同期源码改动，候选未上线。

- 已确认的提交失败即结算，保留原 `operation_id`。未知提交、审批和取消只按原请求键查账。已有 task ID 时只观察原目标。断线及暂时读不到终态输出保留权威状态。条件长轮询复用现有 Core outbox 唤醒，并定时核对。去掉 600 ms 全详情查询和 600 秒截止时间。
- `list_nodes` 统一作为发现入口，按节点别名或 ID 定位 Hub 目标，Standalone 本机省略目标。轻量缓存可筛选应用、能力、在线和有效访问，模型按所选应用读取。只读范围不显示控制能力或写操作示例。Hub 与 Standalone 按实际 registry 生成入口、参数和恢复指引。`list_cluster_overview` 留作显式诊断。
- 主控可按工作项现有写授权选择受限 Worker 的目标、项目、软件和可选模型。普通 Core 模式由调用方针对本工作项明确授予，使用原生权限和审批。目标 Core 解析规范工作区并检查原绑定，续接、读回和派工复核原身份。未授权新工作不继承旧项的普通 Core 权限。
- 真实回环 HTTPS Hub、两个独立 Relay 和两个 Core 覆盖了发现与样例执行、双丢失审批响应、原会话续接、原生问答、文件与命令核对、取消、断线重启、三席位、排队撤权。可控 OpenCode 与 Claude SDK fixture 分别验证受限能力和权限处理，Windows 仅验证路径契约与目标端 fixture。
- `npm run check`、Rust Hub/Core 构建及单测通过（5/5、2/2）。Core 契约 163/0，socket/stdio 差分 148 项零差异。定向 46/0，全量 694/0，3 项既有条件跳过。末次串行对照中，12 秒单 Worker 查询 19→5，详情查询 19→0。三 Worker 在 6 秒内 27→8。7 次审批通知 p50 571→21 ms、p95 589→82 ms。其他样本、原始帧和源码指纹见 `_shots/agent-native-convergence/` 与 [Hub v3 架构](docs/architecture/hub-v3.md)。
- 615 秒长任务实测通过。持续运行时读到同一 task 的 `RUNNING`，观察可用，246 次 Hub 状态读取均为简版。随后完成七次审批及原任务交付读取，原生发送只有一次。证据见 `_shots/agent-native-convergence/long-work.log`。
- 当轮未做已安装原生应用和真实模型、Windows/macOS 实机、跨物理机、实体手机、全浏览器、生产规模性能或正式账本迁移回退。

### Hub v3 旧 Peer 退役专项（dev / 3cd439d1，2026-12-10）

旧签名 Peer 的预设、绑定工作区、远端原生执行、CLI 和 PWA 权限入口已退役。Fusion 远端 Worker 通过签名 Hub 调用目标 Core 的普通任务动作。本专项仅在 lihe 的隔离开发环境验收，保留同期未提交工作。当前候选未上线。

- Hub 前置门禁通过。手机版 owner 身份与管理意图在 Rust 写事务内复核，外部 SQLite 锁释放后先提交撤权，随后排队的节点策略、主体策略、审批和撤销请求返回 403。CLI 使用独立 `local-cli`。同库竞争在打开 SQLite 和初始化投影前由文件锁裁决，第二进程拒绝启动，SIGKILL 后新进程正常取得所有权。注入 `indexSnapshotTasks` 的 `hub_storage_busy` 后，外部仍拿到已绑定的原 Core 成功回执。
- 新调用链为 Fusion `dispatch` → `FusionAgent` → `hub-worker.mjs` → 签名 Hub → 目标 Relay → Core `submit_task`。目标 Core 保留范围、队列、原生轮次、审批、取消和回执。丢响应按原 Attempt 请求键恢复。原生会话续接引用原 Core task，权限范围保持一致。OpenCode 使用原生默认拒绝规则并要求编辑单次审批。Claude SDK 注册显式工具和路径钩子。没有自动重投 UNKNOWN。
- 删除 `server/fusion/remote-peer.mjs`、`server/peer/`、`server/drivers/opencode/peer.mjs`、`server/core/{peer,peer-ledger}.mjs`、`cli/{peer,peer-mcp}.mjs`、`app/js/peers.js` 和对应旧路由、席位、运行配置及注册项。已有操作和工作区历史可按原归属读取。旧 ACTIVE grant 只作历史，未确定执行显示 UNKNOWN。用旧格式、合法签名及历史 grant 打到真实 loopback Relay，读取、写入和预设启动均被拒绝。退役文件删除前的同期内容与 diff 归档在 `_shots/peer-retirement/`。
- 隔离 Linux 上使用真实 HTTPS Hub、两个独立 Relay、两个 Rust Core 和可控 OpenCode 原生端点。覆盖丢弃提交响应、原键查回、显式批准后写入文件、同一原生 session 续接、主控按原主体读取回执和文件 SHA-256、签名命令、Core 文档交付及原生取消。三个活动任务占满目标普通席位，第四个排队任务在目标权限降为只读后失败，恢复授权后原回执和任务 ID 保持且未重复执行。
- `npm run check` 通过。Rust Hub/Core 构建及单测分别为 5/5、2/2。Core 契约 163/0，socket/stdio 差分 148 项零差异。Hub/Fusion/transfer 定向 63/0，完整回归 690/0，3 项既有条件性跳过。原始证据、指纹及本机耗时见 `_shots/peer-retirement/` 和 [Hub v3 架构](docs/architecture/hub-v3.md)。
- Claude 当轮覆盖 SDK 权限钩子。未跑 Claude 的双 Relay 原生全链路、已安装 OpenCode/商业模型、实体手机、全浏览器、跨物理节点、Windows/macOS、正式账本迁移回退和生产规模性能。

### 上一轮 Hub v3 审计修复

- Hub/MCP 与移动端历史回放按当前主体、节点权限和公钥核验。真实隔离 HTTPS/签名 Relay 覆盖 Core 完成落盘后断线、离线拉取与 ACK、重连去重、撤权与恢复。节点快照与业务事件分别保留 1,024/50,000 条，业务超容量以持久水位通知客户端。
- Hub 运行期 SQLite 使用 Rust 专用线程及 128 项有界队列，授权读取走已提交投影。原 3 秒 busy timeout 保留。锁竞争下真实写入完成约 1,083 ms，10 ms 定时器实测 10.28 ms，HTTPS/OAuth 目录与 WebSocket 探测约 8.81 ms。Rust 生成的 Hub 私钥已补 Node/OpenSSL 签名格式投影，实机隔离握手恢复。
- 持票请求按原主体和稳定键围栏，普通调用方沿同一围栏找回原票路径。确定未执行保留原键、节点、意图和 generation，UNKNOWN 沿原键只读对账。Rust 按已提交的有效权限变化更新 epoch，重复管理和登记不再清空运行租约。Core 权威任务状态、审批、恢复和重试拒绝进入原 outbox，正式账本与历史 UNKNOWN 保留。
- `npm run check` 通过，Rust Hub/Core 构建与单测 5/5、2/2，Core 契约 163/0、socket/stdio 差分 148 项零差异。Hub/Fusion/transfer 定向 60/0，完整回归 694/0，3 项既有条件性跳过。原始记录和候选指纹在 `_shots/hub-v3-audit-fix/`，完整回归见 `regression-verified.log`。容量边界、发布门禁和未进行的测试见 [Hub v3 架构](docs/architecture/hub-v3.md)。

### Hub v2 专项修复与补测（dev / 3cd439d1，2026-12-10）

**P0/P1/P2 九项专项修复已完成；静态检查通过，完整离线隔离回归 683 PASS / 0 FAIL，3 项既有条件性跳过。未上线；真实跨物理节点和实体手机待验收。** 本轮操作范围仅为 ra-dev；未触碰生产目录、未 commit/push、未重启 ra-kernel.service，未修改 scripts/page-exports.json。保留工作区同期 Liquid Glass 改动；本轮完整回归基于合并后的工作区，并按其已有设计文档同步一处态势页主机选择器文案断言。

- P0：hub-admin.sock 启动探测 ECONNREFUSED/ENOENT 才清理残留 socket；活 socket 返回 hub_admin_already_running，非 socket 文件保留；真实子进程 SIGKILL 残留场景通过。Hub 管理表单取消 focusout 重绘，输入/修改置 dirty，快照不覆盖未保存值；保存完成或主动刷新可重绘。QR 配对链接使用已验证 PWA origin 和同源页面路径，fragment 携带 Hub URL、PIN、kind；前端预填并清除 fragment 中的配对字段，用户确认后才提交；node/agent PIN 提示其对应接入入口。Hub transfer_file 去掉不支持的 create_parents，拒绝该字段，明确目标父目录需存在；保留 expected_sha256 覆盖前提并实际跨隔离 Relay 补测。
- P1：inbound=read 的机主手机代理保持在线、展示只读标签、概览和会话摘要可读；HTTP POST 及非展示白名单 WS 控制帧在 Hub 端拒绝，off 完全拒绝，前端隐藏相关控制入口。只读模式不 attach 原生交互会话，实体手机验收待补。peer_invoke 缺失 task_scope 时仅 ra:read，控制必须显式声明 scope，并继续核验节点政策、目标 inbound 及携带的原主体政策。新 principal 使用独立随机 192-bit ID（hubSecret），pairing_sessions.principal_id 记录关联；既有 principal/OAuth ID 保留。新增独立 task_index（50,000 条、7 天），将旧 __task_snapshot__ 记录迁入并从 receipts 删除，真实写操作回执独立保留 50,000 条 LRU 容量。已有库迁移和 PIN 重用补测通过。
- P2：Hub 原生 describe 返回 required/optional/examples，detail=true 返回完整参数 schema；保留 Hub-wide 与目标 Relay 目录的边界。事件订阅 client_request_id 按主体和规范化意图去重，冲突 ID 拒绝；replay 默认 from_now，可选 retained；ACK 接受 event_id 或 cursor，游标只前进。订阅及去重记录属于当前 Hub 进程、受容量限制，尚不跨 Hub 重启持久化。节点 last_seen_at、RTT 在内存更新，注册时落盘，后续每节点至少间隔 60 秒更新 SQLite；保留真实 RTT 展示。
- 验收：npm run check rc=0；Hub 专项 40/40（hub-agent-routing 11、hub-mobile 4、hub-mobile-ui 13、hub-receipt-lifecycle 12）。首次完整回归 680 PASS / 2 FAIL，修复 describe 目录边界、同步同期 Liquid Glass 的“全部电脑 (N)”面包屑断言后定向复测 8/8、20/20，第二次完整回归 683 PASS / 0 FAIL（rc=0）；mcp-agent-transfer 17/17、mcp-closeout-fixes 13/13、fusion-peer-tools 6/6。3 项既有条件性跳过见 audit。沿用隔离测试 Rust core 3cd439d1，未重编译。验证进程自然退出、隔离 HOME 进程扫描无残留；git diff --check 通过。
- 本轮证据：_shots/hub-v2/special-check.log、special-third-regression.log、special-full-regression.log（首轮）、special-final-regression.log、special-final-status.txt、special-final-tap/、special-final-audit.txt。架构文档 docs/architecture/hub-v2.md 同步为六表、传输参数与只读展示契约。此前保留的 server/fusion/remote-peer.mjs 与 server/peer/ 迁移边界不变，不以离线测试替代真实多节点/Fusion Worker/手机验收。

### Hub v2 回归收尾（dev / 3cd439d15f63ce9572447bce5c6284209e8759b9）

**2026-12-10：本地隔离回归门禁通过，674 PASS / 0 FAIL；真实多节点及实机联调仍待验收，未上线。** 本轮仅在 lihe `/home/lihe/atest/ra-dev` 及其隔离测试目录操作，保留原未提交修改；未提交、push、重启生产服务或修改 `scripts/page-exports.json`。

- M1：保留五表 SQLite、统一权限及配对实现；回执按真实最近访问时间 LRU 淘汰，7 天 TTL、50,000 条上限和稳定请求身份不变。CLI 初始化/状态/节点/主体、0600 管理 socket、空库重启有前轮隔离实测证据。节点注册后立即 ping，pong 更新 `latency_ms`；转发错误补齐 hint 和适用的 next_call，保留原回执恢复语义。
- M2：独立 Hub 的 target 寻址、list_nodes、传输与回执契约已对齐；Standalone Relay 拒绝旧跨机参数。peer_invoke 增加原主体及任务范围信息，Hub 核验相应主体、发起节点和目标节点权限。Fusion 本地 Worker 工具回归 6/6；真实多 Worker 并发、主 Agent 核对交付及跨节点权限撤销待实机验收。**暂留 `server/fusion/remote-peer.mjs` 和 `server/peer/`**：远端原生 OpenCode Worker 仍依赖旧工作区、会话和审批机制及 peer-ledger；本轮未发现该依赖阻塞已验证的 Hub 原生传输，未扩大改动面。后续若阻塞新路径，应迁移并删除冲突旧实现，不恢复兼容转发或平行权限账本。
- M3：签名 WebSocket 的 epoch/cursor 回放、快照恢复、权限过滤与撤销连接通过隔离测试；配对入口名称可编辑，临时网络异常保留代理连接，鉴权失效清理在线状态。实体手机及跨物理节点联调待验证。
- 本轮修复：`test/regression/mcp-agent-transfer.test.mjs` 跟踪全部 Relay 实例（含重启前实例），正常断开后等待子进程退出，再关闭 Hub/存储并删除临时目录；删除使用 `maxRetries: 6, retryDelay: 50`。另修正 `fusion-peer-tools.test.mjs` 上轮两处断言读取字段的层级；不削弱断言、不修改生产实现。
- 最新验收（隔离 HOME/TMPDIR，沿用冻结 Rust core 3cd439d1，未重编译）：`npm run check` rc=0；`node --test test/regression/mcp-agent-transfer.test.mjs` 16 PASS / 0 FAIL，rc=0；完整 `bash test/regression/run.sh` 674 PASS / 0 FAIL，rc=0，另有 3 项既有条件性跳过（claude-native、native-context、windows-patch-acl）。重点套件：hub-agent-routing 7/7、hub-receipt-lifecycle 12/12、fusion-peer-tools 6/6、hub-mobile 4/4、hub-mobile-ui 10/10、mcp-agent-transfer 16/16。最终测试自然退出，进程组及隔离 HOME 扫描无残留进程；git diff --check 通过。
- 最新证据均在 `_shots/hub-v2/`：`cleanup-final-check.log`、`cleanup-final-transfer.tap`、`cleanup-final-regression.log`、`cleanup-final-status.txt`、`cleanup-final-mcp-agent-transfer.tap`、`cleanup-final-fusion-peer-tools.tap`、`cleanup-final-hub-agent-routing.tap`、`cleanup-final-hub-receipt-lifecycle.tap`、`cleanup-final-hub-mobile.tap`、`cleanup-final-hub-mobile-ui.tap`、`cleanup-final-audit.txt`。此前中断或失败日志仅作诊断，不作为当前 PASS 依据。

### v617 本地开发候选

lihe 当前正式 v616 / 5f49c8d1e45beaf9bb32ac226684cfa6fa4d2263，PID 309727，冻结运行目录 /home/lihe/atest/ra-agent-workspace/v616-peer/cut-fusion-peer-5f49c8d1/source 保持不变。主仓库 main 为 v616，轻量 tag v616；唯一长期开发 worktree /home/lihe/atest/ra-dev（dev）。本轮清理旧本地分支 37 个及旧 worktree 登记 160 条（152 个实际目录、8 条失效登记），归档 /home/lihe/atest/ra-repository-archive-20261210。旧 v615 路径只保留线上现有 node_modules 依赖软链接入口，不再是 Git worktree。dev 融合 Markdown/单文件 HTML 预览与 v617 资源版本；保留动态 agent-catalog、Fusion、Hub/Peer 和 Rust Core。npm run check 全过，指定隔离 node --test 两份套件共 5/5 通过；旧浏览器夹具适配 v616 BrowserDevTools；首次独立 Chromium 在长 TMPDIR 路径下启动超时，取消该测试 TMPDIR 覆盖后重测 23/23 通过（含 Markdown、HTML 沙箱、Blob 回收及普通媒体）。证据 _shots/v617-integration/。未切板、未发布、未重启、未 push。下文为历史记录，不代表当前正式状态。

### Fusion Peer v616 候选

正式 lihe v616 / e26f96ee，PID 223445，NRestarts=0；未切板、重启或 push。独立候选 /home/lihe/atest/ra-fusion-peer-v616，分支 fix/fusion-peer-v616，验收代码 2cff7ba76f4915dbecf6975f723607561369bdc5。修复真实控制面只读审批初始化阻断与直连网络中断分类；静态检查、663/663 回归通过。真实完整 Fusion 控制面 + 双签名隔离 Peer + 原生 Codex Worker 通过 dispatch → continue_task(write) → continue_task(read) → deliver；同一 thread 三轮、17 次 Peer 调用；NPZ 拉取、幂等/覆盖冲突、8 MiB 断点恢复、推送执行、降权拒写/拒推全部独立核验。物理 lihe→sysu 推送及回执、哈希、执行通过，物理候选隔离配对受限采用用户授权回环替代。ask 原生 prompt 待确认且工具执行 0 次，非 Codex 变权明确拒绝。测试会话已归档，隔离进程退出，临时 staging 清理。证据 _shots/fusion-peer-v616/release-gate/summary.json。**功能门禁通过；正式 devices.json、ra-mcp-oauth.json 运行中哈希变化，未直接改写但无法确认具体差异仅为常规维护，严格凭证完整性门禁待核对，不宣告无条件可切板。** 全局 Codex 配置哈希未变。见 [最终验收记录](docs/repair/fusion-peer-v616.md)。下方为历史记录。

### Fusion PWA v615 候选

lihe 正式服务为 v614，Git `b62e9095`。v615 候选位于 `/home/lihe/atest/ra-fusion-pwa-v615`，分支 `fusion/pwa-v615`。见 [v615 改动及验收](docs/repair/fusion-pwa-v615.md)。候选等待人工审核。

### 正式运行历史快照

| 设备 | 版本 | Node / Rust PID | 2026-12-09（UTC+8） | 核对 |
| --- | --- | --- | --- | --- |
| lihe | v614 / `b62e9095` | 47534 / 见正式服务 | 本轮复核 | `NRestarts=0`，`ra-kernel.service` 使用 v614 冻结路径 |
| NUC | v611 / `ae24bde0` | 2113955 / 2113978 | 14:15:44 | `NRestarts=0`，MCP 写入、读回和回执通过，保护摘要 4/4 |
| sysu | v611 / `ae24bde0` | 93765 / 93788 | 14:16:56 | `NRestarts=0`，MCP 写入、读回和回执通过，OpenCode 独立用户单元 |
| Windows DXR | v611 / `ae24bde0` | 25540 / 53596 | 14:18:48 就绪，14:19:44 确认 | Rust stdio，MCP 创建、哈希补丁、读回、回执通过 |
| rong Linux Lite | v611 / `ae24bde0` | 隔离容器 | 本轮 | x86-64、1 核、512 MiB，OAuth 实际配对、文件、命令和回执测试通过 |
| rong Android | 原生调试包 1.4.1 / v611 PWA | API 30 x86-64 模拟器 | 本轮 | APK 构建、安装和冷启动通过，Android 客体通过正式 HTTPS 读到 v611 应用壳 |

rong 的发布范围是边缘和安卓测试环境。Android 验收覆盖模拟器，实体手机与手机原生控制权限待实机验证。上一版 lihe 正式同题的端到端耗时为 143.77 s。两项原生执行受两个历史 MCP 席位占用影响先后完成。隔离同题耗时 28.35 s，执行区间重叠 5.10 s。

### 本地 Fusion Worker 的 Peer MCP

同一 `v611` 工作树新增工作项授权 `peer_computers`，主控用任务的 `peerComputers` 选目标。lihe 本地 Codex Worker 的原生轮次挂载 `ra-peer`，与普通 RA MCP 共用参数核验、调用方请求键和签名直连／Hub 路由。有效写权限取任务、工作项和当前 Peer 授权的交集。此版本已在 lihe 正式启用。

- lihe 隔离 Relay 中两个真实本地 Codex Worker 完成发现、目录与文件读取、创建、哈希补丁、远端命令及主控核对交付。最终文件用例 101.52 s，两个 Worker 共 13 次 Peer 工具调用。创建回执丢失后出现 `UNKNOWN`，按原键查回成功，目标只收到一次创建。只读写入、未授权目标及越界路径均被拒绝。显式 `ask` 实测先进入 Codex 原生审批，目标未收到写请求。
- 补测覆盖真实终端、三个隔离 Relay 的签名直连传输、及由 Worker 提交并读回的普通远端原生任务。签名直连的隔离证据沿用。后续用 lihe 和 sysu 实机上的隔离 Relay 及独立 Hub 完成 `paired_hub` 验收。
- 证据在 `_shots/v611-fusion-peer-mcp/`，包含 `final-live/`、`extended/`、`ask/` 下的 Fusion 状态和签名 Peer 轨迹，以及普通 MCP、签名 PWA、原生会话和本机 Fusion 的复验输出。
- Hub 实测 77.99 s，单个 lihe 本地 Codex Worker 调用 Peer 工具 8 次，完成 sysu 读、建、补丁和命令。故障注入丢弃已成功的创建回执，重连后用原请求键查回同一操作，sysu 只执行一次创建。主控独立核对目标 SHA-256 后交付。隔离 Hub 与 Relay 已停止。正式 lihe 与 sysu 仍通过原有签名直连互认。证据见 `_shots/v611-fusion-hub-sysu/verification.json`。
- `worker_targets` 的目标机 OpenCode 派工仍可独立使用。上一轮的隔离证据在 `_shots/v611-fusion-peer/`。

### 证据与维护

lihe 当前发布制品的静态门禁、Node 回归 652 项及契约 162 项通过。融合、普通 MCP、签名 PWA、原生会话读回、审批、失败提问与原 Attempt 对账均有隔离证据。

lihe 本次正式切版、账本备份及回滚证据在 `~/atest/ra-agent-workspace/v611/cut-fusion-peer-7d988e74/`，前版记录在同级 `cut-r2/`。NUC、sysu 的本机证据在各自 `~/atest/ra-agent-workspace/v611/`，Windows 在 `%LOCALAPPDATA%\RemoteAgent\ra-v611\`，rong 在 `~/atest/ra-agent-workspace/_shots/v611/`。详细修复、切版过程和回退入口见 [v611 发布记录](docs/repair/v611-unified-release.md)。

外部接口沿 [RA MCP](docs/integrations/ra-mcp.md) 和 [Fusion Agent](docs/integrations/fusion-agent.md) 使用。实机和生产证据不互相替代，后续先检查目标机联机状态和实际在途任务。
