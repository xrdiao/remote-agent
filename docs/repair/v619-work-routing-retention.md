# v619 工作项寻址、事件保留与短调用复核

反馈批次 `be0a54bd-c1af-4817-8aa3-62e6c5a3fb0e`。开发基线 `167f6476dc017df7a815f737181b60b425a4b1e3`。补验后候选运行源码指纹 `3ccbab5cd7b7029cc29120f4bcaeabc564803f48b9b5ecaaca00f80925c01069`。当前正式服务仍为 v619。

## Fusion 工作项寻址

v619 实测对 `6d01cd40-cdc2-499a-a809-09c2914c3c83` 无目标查询返回 `target_required`，指定 lihe 得到工作项 `completed/delivered` 和 run `waiting`。候选通过原 Hub 已登记的工作项或 run 路由，Relay 继续校验调用者和工作项。已知 work ID 的恢复可少一次选机，缺路由时响应要求原目标。已有的 `status` 和 `works` 兼容字段保留，精确查询直接返回 `run_status`、`work_status` 和 `work_phase`，附原生 `fusion.main_terminal` 的 target/run/work 订阅参数。

## 快速用法与错误修正

v619 复现 `list_sessions(project_path=...)` 的拒绝和 `read_session(view=settings)` 缺少 kind 时展开原生地址的错误示例。快速签名现在直接提示 `list_tasks.project_path/project_match`、`list_sessions.workspace` 和 `view=settings` 的 `kind` 要求。前者按任务的项目匹配规则，后者按会话的工作区语义筛选。保留各自参数和匹配范围。候选错误示例沿用传入的 `session_id`，以实际可执行的 `kind=model` 示范，隔离 HTTPS Hub 已验证补一个字段即可读到同一会话设置。

这轮复用现有 Hub 路由索引、公开动作定义、持久回执和 webhook。Fusion 继续表达工作项、主控和交付。一次原生轮次的终态独立于业务交付语义，已有事件用于唤醒和启动独立核验。原生执行全量重构缺少当前故障证据，本轮提交的是两条已复现路径的实用改进。

## 事件保留

Webhook 投影按现有 Rust Hub 账本的最早边界清理进程内索引。新建或续订时只回放匹配目标、主体、类型和工作项约束的保留事件。已排队的条目保存来源绑定并继续重试，每次仍校验当时的权限和节点密钥。小保留窗口回归覆盖历史事件裁剪、最新终态交付，以及已入队事件遇到一次 HTTP 503 后跨裁剪重试。没有从生产读取或改写底层账本。

## 线上时延

| 原操作 | Work 调用端 | Relay 原回执时间跨度 | 命令进程 |
|---|---:|---:|---:|
| lihe `345d245c-8cd9-4dc1-8842-84dcfd09b38e` | 2212 ms | 35 ms | 32 ms |
| sysu `f978c326-5fc9-4a34-806c-50a28453882f` | 4752 ms | 48 ms | 23 ms |

另从当前 Work 串行运行每台三次 `true`。lihe 2056–2674 ms，sysu 2204–3186 ms，shell 为 2–4 ms。一次 cached `list_nodes` 为 1681 ms。旧记录无法分离连接器、Hub 入口、网络和排队时间。候选的详细 `run_command` 回执新增 `hub_timing.dispatch_ms` 和 `initial_forwarding_ms`，标记本次请求在 Hub 路由内与首次转发等待的时间。簇内正式分段耗时须待该候选部署采样。

首轮静态与架构检查通过，59 项定向回归通过。实测证据位于 `_shots/feedback-be0a54bd/`。

## 2026-12-12 复核与补修

北京时间 10:00:33 进入批次，Hub 事件序号 1400。宿主记录 10:00:44 触发。10:09:28，1402 至 1406 五条结果依次写回。Fusion、MCP 用法、事件保留和计时为 candidate，架构建议为 explained。交付阶段为 dev 候选，原终态的记录保留。

原版进度会在 Work 读取前后持续显示 `awaiting_work`。候选在原协调文档中追加 `firstReadAt`，按原队列执行首次授权读取和结案。重复读取不改时间，重启沿用，下一批独立计时。原反馈回执按已出批、批次已读取、结果已收到和逐条结案分开呈现。首次读取只能证明 RA 服务端处理过读取请求。在手动检查和专用 Work 使用同一主体时，无法由此识别具体会话。

首轮路由测试预置工作项索引。补验从空索引开始，指定节点列出工作台，直接用返回的 run ID 查询时复现 `target_required`。现在沿同一 Hub 索引记录合法的 `runs[].run_id` 与 `works[].id`。已列出的 run 和两个工作项都能连续读取，未知 ID 仍要求目标。

补验目录为 `_shots/feedback-be0a54bd-progress/`，包含修复前的 `discovery-before.tap`、修复后的定向回归、静态检查与指纹。最新路由 17/17、批次 5/5、MCP 合约 13/13，通过隔离 Rust Core 确认重复读取只产生一次批次事件。沿用未受影响的 Hub 回调 1/1 和签名传输等 29/29，五个套件合计 65 项通过。交付补丁为 `_shots/feedback-be0a54bd/combined-candidate.patch`。
