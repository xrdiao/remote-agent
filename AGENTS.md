# Remote Agent 开发与验收规范

## 协作与范围
- RA 统一控制已配对设备上的 Codex、Claude、Cursor/Grok、Devin、OpenCode、Antigravity，支持 PWA/原生壳、文件、终端、Fusion、MCP。单机独立运行，自建 Hub 可选。动作通过 `ra_read` / `ra_control` 暴露，按 describe 获取契约；事件通过 `events/list` 和宿主原生订阅入口发现。
- 接手先读本文件、HANDOFF、实际 Git/运行状态和相关证据；小批仅查依赖。AGENTS 是长期规则，HANDOFF 是唯一当前状态，专项方案放 `docs/`，原始结果在 `_shots`。
- lihe 固定双目录、双分支：`/home/lihe/adxr_ws/src/remote-agent`（main，已验收生产基线）、`/home/lihe/atest/ra-dev`（dev，唯一开发与测试工作树）。新版本在 dev 串行递增；经用户批准发版后 main 仅快进合并，轻量版本 tag 用于追溯。不得新增长期分支或历史 worktree；旧历史已归档，冻结运行源独立保留。测试使用 `_shots/` 或隔离工作区。正式目录通过冻结补丁部署或回滚。RA 修改、加载与验收使用 RA。Windows/Linux 特有逻辑隔离，未实测平台按实际状态记录。
- rong 仅用于 Linux 边缘与安卓设备测试。NUC 保留现有账号、代理、网络隔离和断网保护。
- 获批范围内连续执行，不重复请示；保护 PWA 契约、原生权限、项目/会话归属、身份、OAuth、隧道和配对。未经明确授权不 push、发布、重配对或修改其他电脑。优先根因修复，不靠加限制、吞事件、重复等待或无关重构掩盖问题。

## 功能基准
- Codex、Claude 与 OpenCode 的原生会话走各自后台传输。Devin 默认 ACP，桌面仅按已核对的所有者或显式窗口请求附着。Cursor/Grok 与 Antigravity 默认走 ACP，后台和桌面会话按传输隔离。Fusion 使用后台传输，远端项目请切换到对应机器的 Remote Agent。
- 功能边界以 v538（历史归档中的 `baseline/v538`）为准，叠加 v566 已验证的修复；新增校验与 v538 行为冲突时以 v538 为准，除非用户另有决定。不提供私有会话。Claude 与其他软件功能对齐，原生没有接口的功能在能力声明中明确为不支持。
- 保护只作用于真实风险：不重复发送、核对会话 ID 与项目、保留原生审批。不得因为能力无法确认就拒绝本可按原生默认完成的操作；无法确认时继续执行，并在回执中如实标注（如 `native_default`、`model_unconfirmed`）。

## 软件接入结构
- 每个软件的原生交互只放在该软件的驱动中（`server/drivers/<app>/`）。软件身份、能力、顺序、传输由同目录的 `manifest.json` 声明，驱动和生命周期由 `binding.mjs` 注册。PWA、MCP、Fusion、Peer 通过已启用驱动的目录和注册表调用，不直接调用注入脚本、App Server、SDK 或 HTTP，不新增软件专属分支。
- 同一软件的发送、取消、审批、设置等在各入口共用。任务绑定、证据、错误和工作区判断由 `server/agent/` 管理，入口各自执行授权和协议投影。ACP 驱动共用 stdio 客户端、记录归并和持久队列，原生 ID、所有权和确认语义由各驱动维护。
- `node scripts/check.mjs` 的 `arch` 项守住驱动外专属分支数、重复实现数和入口直接导入数，数字只能下降；确需例外时加入白名单并写明理由。

## 派发与任务编排
- 交接只规定目标、用户约束、必要功能依赖、有效证据和完成条件；执行方法、资源选择和顺序由执行者决定。复用匹配的空闲会话及已有授权、上下文和证据。
- 约束仅作用于实际冲突的对象、操作和时间段，不将局部约束扩大为全局规则，不将临时方案固化为长期限制。独立工作按实际资源并行；保留真实功能依赖、归属、沙箱和原生审批。
- 普通 MCP/PWA 自动派发按配对设备和软件计数，默认配额 3。Fusion Worker 按宿主和软件使用独立配额，`fusionWorkerConcurrency` 默认 3。主控按 `runId` 串行，可在同轮用 `wake=inline` 等待 Worker。同一原生 `session:<threadId>` 跨池保持互斥。浏览器 Worker 独立计数。
- 任一直接连接本机且具 `ra:control` 权限的 Agent 可发现并核实各设备、各受管软件的 Rust 任务占位。巡检和人工结清均检查原生绑定和活跃轮次，仅凭确定证据释放席位。跨设备和工作区的发现及回执只提供脱敏元数据，原任务与原操作保留，手动请求按稳定 `client_request_id` 查回。
- 已授权的待派任务保留执行意图和原 task ID，容量释放自动补位。区分 create-only、submit/start、原生 queue 与 RA 等待。ACK、原生终态、业务验收分开。UNKNOWN 沿原 ID 保留审计，不重发、不伪造终态，不占自动开发容量、不阻塞排队补位。热账本中已有可信原生请求绑定的 UNKNOWN 可以后台只读核实终态。证据不足时维持 UNKNOWN，留待人工对账。真实在途占用只由 RUNNING/WAITING/ACKNOWLEDGED 等明确原生状态表示。原生给出明确失败证据时直接记 FAILED 并保留原生错误。
- MCP 新建 Codex 会话未传 approval_mode 时默认 approve_for_me，显式 ask 优先；复用会话保留原生设置。Codex 后台必须原生确认有效模式，确认失败才阻止发送，不修改原生 sandbox 或 approvalPolicy。Cursor、Devin、OpenCode 及无模式确认能力的传输沿用原生默认继续创建，approval_initialization 报 native_default、actual=null 及原因。
- 设置参数用原生取值，以 `read_session(view:"settings")` 读到的 value 为准。

## 主控调度与交付
- 主控每次事件或人工接续扫描整个授权范围：处理事件和停止意图、核对真实占用、合流有效成果、安全加载冻结版本、安排增量验收、补位独立可执行任务。优先实际交付；局部阻塞只影响直接依赖该故障的软件、功能或资源，记录恢复条件，其他工作继续。单个 Agent 不健康不得作为全局加载门禁。不制造任务、不无限等待。
- 完成、失败、取消、原生异常、审批、提问、断线恢复均纳入事件处理；区分用户停止与中继中断，禁止自动恢复用户明确停止的范围。中继切换优先保留在途原生任务。外部主控订阅能力必须实际验证，未支持的事件保留可恢复记录及明确兜底。
- 已授权人工接续可通过本机终端产生独立 `work.wakeup`，使用真实、已完成挑战的事件订阅和稳定 request ID；按 event ID 去重，只推进已有授权，不改任务终态。入口见 `docs/integrations/ra-mcp.md`。
- 当前主控及授权范围以最新用户指令和 HANDOFF 为准，不将阶段性安排写成长期规则。

## 全项目主动审计
- 在 RA 项目中，用户未限定范围地说“进行测试”“开始测试”或同义要求时，直接读取并执行 [全项目主动审计 Prompt](docs/testing/full-project-audit.md)，不要求再次提供 Prompt。不仅复测已知缺陷或运行现有配对浏览器用例，还要覆盖全项目、主动寻找未知问题，并提交证据与总修复方案。
- 显式指定的定向复验按指定范围执行。全项目审计默认只排查、验证并形成方案，不自动修复或发布；具体授权以用户当前要求为准。复用现有验证体系，按风险与覆盖缺口轮转深查，真实环境证据不得由模拟结果代替。

## 修改、冻结、上线、验收
1. 先定位真实失败和最小改动范围。静态检查按变化使用增量入口（`--only`、`--changed`）。同一对象/问题最多检查三次（跨工具和轮次累计），第三次仍无进展立即换方法、隔离问题或交 Codex 修复。已确认的事实直接复用。
2. 正式版本号使用递增 vNNN，不附后缀。前端有改动时冻结前一次同步 APP_VERSION、查询串与 SW precache；仅服务端、工具或文档变更不升前端版本。变更记录写入 `docs/repair/` 或对应方案的进度文档，并附指纹（`scripts/source-fingerprint.mjs`）。
3. 每次提交前跑 `npm run test:regression` 与 `node scripts/check.mjs --only syntax,imports,protocol,app-shell,app-globals,arch`。回归用例锁住各入口现有行为，迁移代码时不改断言；确需改变行为时单独提交并写明依据。
4. 实机验收在已上线版本上进行，按受影响软件从 PWA、MCP、Fusion 各入口覆盖新建、发送、插话/排队、取消、审批、设置、历史，核对真实原生结果。测试只用 `_shots/` 下的隔离项目，稳定 client_request_id，结束后归档或关闭本轮会话与窗口。未变化的 PASS 沿用；FAIL 定向定位；BLOCKED 写清前置；未验证不宣称通过。执行环境受限（沙箱 EPERM、CDP 不可达）时先申请所需权限或改由已授权的宿主机终端执行，不误判为产品失败。原生软件未运行时记 BLOCKED，不当作 RA 缺陷。配对浏览器验收用独立身份/profile/registry；lihe 上串行单 worker，rong 按可用资源调节。
5. 回调核验沿原 event/task/project/thread/native message/turn ID，区分原生完成、业务验收、HTTP 投递、Work 唤醒与已处理；对重复、遗漏、乱序、错误归属去重并记录恢复动作。只有发布或明确要求才跑全量。

## 正式服务操作
- 正式 RA 服务（lihe、NUC 的 `ra-kernel.service`，sysu 的 `remote-agent.service`，均监听 3939）的切版、重启和回退，由获授权的执行者按以下流程进行：
  1. 前置核对：当前指纹、没有 RUNNING/WAITING/ACKNOWLEDGED 在途任务、补丁 sha256、`git apply --check` 正反向均通过；备份正式目录未提交改动与 `~/.agent-remote` 状态（不含 asr、聊天图片和归档）。
  2. 用独立 systemd 用户单元（`systemd-run --user`）执行切换脚本，不能在正式服务自身的终端里直接重启：应用补丁 → 核对目标指纹 → check → 重启 → HTTP 版本与进程稳定性检查 → 等待验收确认，超时或任一步失败自动回滚。
  3. 执行后核对 PID、HTTP、版本、指纹、项目订阅和隧道，并以真实原生回执和实机读回确认结果。
- 正式服务重启会结束从其终端启动的子进程（例如临时启动的 `opencode serve`）；需要长期运行的原生服务用独立单元或 setsid 启动。

## 文件与交付
- `crates/ra-core/` 为任务、回执、席位、事件与工作区授权的唯一写内核，`server/daemon.mjs` 提供同源 HTTP/WS、OAuth、MCP v3 和 PWA，`server/drivers/` 连接原生应用，`server/core/` 提供 Rust IPC、Driver Host、兼容投影与一次性导入，`lib/` 为共用能力，`app/` 为 PWA，`cli/` 为本机管理，`scripts/` 为验收/启动，`test/regression/` 为离线回归，`android/`、`ios/` 为原生壳，`push-service/` 为通知。
- 测试临时材料放 `_shots`；保留必要原始回执、真实配对、关键日志、冻结补丁和可执行回退。部署补丁、回滚补丁与切换前备份放 对应版本的交付目录。历史源码副本、重复日志和废弃方案及时归档压缩，校验可恢复后清理；不删身份、用户历史、UNKNOWN 台账及有效证据。
- 每轮更新 HANDOFF 和 AGENTS 时先核对现有条目：替换过时版本、状态、规则和下一步，合并重复或冲突内容，删除已失效要求与已关闭待办，不只追加。HANDOFF 只写实际版本、当前任务、剩余问题、证据与下一步；AGENTS 只写现行长期规则。
- 安卓发布按项目 versionName/tag 和 AgentRemote.apk 约定；iOS 使用 TestFlight 脚本；未经用户明确授权不发布、不推送。

## 验收入口
- 离线运行 `npm run check`（含 Core SQLite 写入边界与驱动边界）、`cargo test --manifest-path crates/ra-core/Cargo.toml`、`npm run test:contract`、`node test/contract/differential.mjs` 与 `npm run test:regression`。Node 套件使用与候选提交匹配的 Rust 构建及隔离 HOME。保留 Windows 平台守卫和继承 stdio。
- 实机：`npm test` 即 `npm run qa:browser`，按受影响软件/功能选择，见 `scripts/browser-tests/README.md`；MCP 入口用 `ra_read`/`ra_control` 对隔离项目操作。不以静态、模拟、ACK 或单一入口代替真实全链路。
- MCP 效率评估保留正常工具发现条件下的真实 Agent 调用轨迹，以任务结果和原始证据验收，接受合法的等价调用方式。脚本最优路径、函数投影字节、HTTP 字节和宿主实际 token 分别报告；基础设施故障与产品失败分开保留。直连本机省略目标 ID，直连转发仅使用通过已配对 Hub 发现且授权的 Peer。公开写操作以调用方的稳定 client_request_id 绑定。回执查询读取原操作、关联任务及已确认的原生或传输证据。公开 MCP 只包含 Agent 业务操作，内部编排、统计和调试由内部接口承担。跨机文件使用授权 Hub 传输和双端工作区核验，原传输身份在续传时保持。
