# RallyDeck 开发与验收规范

RallyDeck 简称 RD，原名 Remote Agent（RA）。历史资料中的 RA 与 RD 指同一项目，公开 MCP 使用 RD 名称。旧 HTTP 调用、持久目录和内部服务标识兼容已有部署。

RD 是面向 Agent 的计算与协作基础设施，提供跨软件、跨设备执行能力。以 Agent 能否可靠完成真实任务为准，在相同结果下减少调用、上下文消耗与试错。其他产品的交互方式只作参考。全局执行原则以 `lib/agent-execution-principles.mjs` 为准；本文件仅记录 RD 特有约束及架构契约。

## 工作区与授权

- lihe 固定双目录、双分支：`/home/lihe/adxr_ws/src/remote-agent`（main，正式基线）、`/home/lihe/atest/ra-dev`（dev，唯一开发工作树）。开发在 dev 串行递增版本，获准发布后 main 仅快进合并；不新增长期分支或历史 worktree。测试使用 `_shots/` 或隔离工作区，正式目录使用冻结补丁。RD 修改、加载与验收使用 RD。
- `HANDOFF.md` 记录当前状态；按任务读取相关交接、Git/运行状态和证据，不做无关预读。保留用户和其他任务的改动。 通过 MCP 编辑共享文档时使用原版本的 `expected_sha256`。发生冲突后重读并合并本次改动。
- rong 仅用于已授权 Linux 边缘与安卓设备测试；NUC 保留账号、代理、网络隔离及断网保护。保留身份、项目/会话归属、原生权限、OAuth、隧道和配对。未经明确授权不提交、推送、发布、重配对或修改其他电脑。
- 仅方案请求不等于实施授权；已授权开发范围内由执行者自主决定文件、实现与顺序，不逐文件确认。真实权限缺失、目标冲突或超出任务范围时说明。

## 功能与架构契约

- 支持 Codex、Claude、Cursor/Grok、Devin、OpenCode、Antigravity、DeepSeek Harness 及 PWA/原生壳、文件、终端、Fusion、MCP；单机可独立运行，Hub 可选。功能基准为 v538 叠加 v566 已验证修复，见 [基准索引](docs/baselines/README.md)。不提供私有会话；原生不支持的功能明确声明。
- 软件原生交互仅放 `server/drivers/<app>/`，身份、能力、顺序及传输由 `manifest.json` 声明，生命周期由 `binding.mjs` 注册。入口通过驱动目录和注册表调用，共用发送、取消、审批、设置；不新增入口内软件专属分支或重复实现。ACP 共用客户端、记录归并和持久队列；原生 ID、所有权与确认语义由驱动维护。架构检查指标不回退，确需例外说明理由。
- `crates/ra-core/` 是任务、回执、席位、事件和工作区授权的唯一写内核。入口执行授权和协议投影，不新增平行状态源。公开 MCP 使用 `rd_read` / `rd_control`，按需 describe；事件经宿主原生订阅入口发现。见 [MCP](docs/integrations/ra-mcp.md) 和 [Core](docs/architecture/ra-core-v1.md)。
- Codex、Claude、OpenCode 走各自后台传输；Devin、Cursor/Grok、Antigravity 默认 ACP，桌面/后台按传输及所有者隔离。Fusion 使用后台传输。设置取值以原生实际支持为准；能力不可确认时不无故拒绝可按原生默认完成的操作，回执标注实际情况。

## 任务与协作

- 交接只规定目标、约束、必要输入/依赖、有效证据及完成条件。是否拆分、派工、等待或直接执行由主 Agent 决定，按收益复用会话、资源和授权。保留真实依赖、资源互斥、原生审批。见 [Fusion](docs/integrations/fusion-agent.md)。
- 普通任务与 Fusion Worker 分池计数，每宿主/软件默认 3，主控按 runId 串行；同一原生 `session:<threadId>` 跨池互斥，浏览器 Worker 独立计数。席位以真实原生占用为准，核实绑定和活跃轮次后释放；局部故障不成为全局门禁。
- 区分创建、提交、原生队列、RD 等待、ACK、原生终态和业务验收。已授权排队任务沿用原 task ID 补位；UNKNOWN 沿原请求键核实，不自动重发、不伪造终态、不占自动开发容量。原生明确失败记 FAILED；观察中断不等于失败。
- 新建 Codex MCP 会话默认 approve_for_me，显式 ask 优先，复用会话保留原生设置。Codex 必须原生确认有效模式；无确认能力的传输沿用原生默认并标注原因，不改变原生 sandbox 或 approvalPolicy。
- 保留真实事件、项目、任务、会话及轮次关联。区分用户停止与中继中断，不自动恢复已明确停止的范围。外部订阅能力以实际结果为准；未支持的事件保留可恢复记录。公开写操作使用稳定 client_request_id；跨机文件传输遵循双端工作区授权。

## 验证、发布与记录

- 按影响范围选择静态检查、针对性回归和真实原生验收，复用有效结果；不以模拟、ACK 或单一入口替代所需真实证据。正式提交前执行既有回归和架构检查；仅发布或明确要求时做全量验收。区分 PASS、FAIL、BLOCKED 与未验证。
- 无范围的“进行测试/开始测试”指 [全项目主动审计](docs/testing/full-project-audit.md)，默认排查并交付修复方案，不自动修改或发布。定向任务按指定范围验证。
- 诊断方法、版本、检查命令、配对浏览器与正式服务切换见 [维护参考](docs/testing/maintenance-reference.md)。保留原有正式发布的授权、在途任务保护、冻结补丁和回滚要求；分别记录开发、加载、验收和发布。
- HANDOFF 只写当前状态：正式运行、dev 候选、阻塞与边界，控制在约 3 KB，每条一两句并链接专项文档。新结论替换旧条目，不按时间追加；已结束的记录移入 `docs/history/`，专项过程和验收细节写入 docs/repair/ 等专项文档，原始证据放 _shots/。节点版本和状态以 Hub `list_nodes` 等实测为准，写入前先核对。清理已废弃材料，保留身份、用户历史、UNKNOWN 账本及有效证据。不将临时安排固化为长期规则。
