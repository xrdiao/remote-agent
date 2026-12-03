# v566 不合理项清单（2026-12-03）

原则：保留当前统一架构（Registry / Task Adapter / 原生后端）和现有功能（含 Claude）。网页/桌面使用路径以 v538 行为为准（`baseline/v538`，工作树 `~/atest/ra-v538`），新校验与 v538 冲突时以 v538 为准。MCP 以最新功能集为准，但去掉过度保守的拦截。不要私有会话。保留：会话 ID/项目核对、不重复发送。

## 已在 repair/v566 修复（保留，勿回退）
5bf52f8 Codex 续写/所有者/概览；71bd734 Devin 停止排队回退、PWA 重启恢复；b2c3756 Fusion 模型族；75b5bbe Claude @文件；6b12162 OpenCode 打开、Devin 队列回执。

## A 网页使用：保护过多 / 与 v538 不符（待修）
A1 概览状态：`app/js/overview.js` ovRecsOf 把无缓存状态的会话标为“状态待确认”，Codex notLoaded 单独归“运行状态未加载”组。v538：dormant 且无缓存 → 空闲。改回 v538；notLoaded 归空闲（可加小字提示），去掉独立分组。

A2 Codex `server/codex/state.mjs` remember()：`if (!this.canWrite(thread.id)) return;` 导致没有 RA writer 的会话不记标题和最近消息。核对 v538，恢复对可读会话的元数据记录。

A3 Devin @文件（`server/apps/devin.mjs`）：候选不唯一即报“候选已变化”；v538 按标签回退匹配。恢复回退。IDE 搜索范围不一致时全量拒绝（checkDevinFileReferenceScope），改为只拒绝确认不在会话项目内的文件。

A4 任务占用：`server/session/task-ownership.mjs` assertNativeSessionUnclaimedByTask 由 v538 的 `{ exact: true }` 变成任意关联，导致 Fusion/Claude 队列被已结束或 UNKNOWN 任务占住。恢复 exact，UNKNOWN 不占用。

A5 Codex 立即追加：没有 RA writer 时直接拒绝（state.send `when==='now'`）。先按 v538 尝试续写取得 writer，由原生决定。

## B MCP：过度保守（待修）
B1 `server/agent/dispatch-capacity.mjs`：任一占用来源读取失败 → available=0，该软件所有自动派发停止。改为失败来源最多占 1 个席位并记录，不清零。

B2 新任务审批初始化（`initializeNewTaskApproval` 及 cursor/devin/opencode 适配器）：本机原生默认是 full access、approvals never 或基线读不到时直接 blocked，MCP 无法创建任务。未显式要求模式时沿用原生默认并报告 actual；只有显式请求的模式无法满足时才拒绝。

B3 UNKNOWN 只能人工对账：回执慢的路径（Cursor steer、native_submission_receipt_unverifiable、Devin 队列）大量落 UNKNOWN。增加有限时长的后台对账：按原 task/thread/message ID 读原生历史，取得证据即结算；仍禁止重发。

B4 Cursor/Devin 忙时不能 submit_task（task_busy_submission_receipt_unavailable_use_send_message，tracked 且 when≠idle 直接 unsupported）。提供 RA 等待空闲后提交（同 Claude raQueue）或用原生队列回执。

B5 native_window_context_changed（28 处）：只读操作遇到窗口切换直接失败。只读路径重新定位同一会话并重试一次；写入路径保持不变。

B6 Claude（`server/claude/state.mjs`）：设置了 CLAUDE_CODE_RESUME_INTERRUPTED_TURN 就拒绝所有已有会话续发；`agents --json` 失败/超时（owner unknown）当作忙。只在确认有其他 writer 时拒绝，unknown 回退到 legacy PID 检查。

B7 OpenCode 任务跟踪下拒绝上下文压缩命令；Codex MCP 冷恢复要求会话已 loaded 且 active。评估并放宽到按原 ID 可证即可。

## C 功能未对齐 / 未验证
C1 Codex VS Code 窗口：CDP 找不到 Codex 侧栏 WebView（`server/windows.mjs` 与 v563 一致），按当前扩展版本实机诊断。
C2 Codex 断线后在途回合重新附着：v563 有、v565 删除，按 v563 恢复。
C3 Cursor steer（入队再提升）无夹具无实机；`test/regression/cursor-compact.test.mjs` 3 项 TODO 改写为提升协议。
C4 Claude 与 Codex 对齐：Goal 暂停/恢复、Fast 开启的原生回执。
C5 私有会话：清除剩余按设备过滤的代码（MCP 概览、会话库、Claude），只保留手机控制工具的权限限制。

## 完成条件
每项一个提交（引用条目号）；`npm run test:regression` 与 `node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell` 通过；因行为有意改变而更新的断言必须在断言旁注释；为 A/B 每项至少新增一个回归用例；不碰正式 3939，不 push。最后在本文件末尾记录每项的提交、改动文件、测试和仍未解决的问题。


## 本轮逐项离线修复记录（repair/v566）

正式 3939 和正式源码工作树未操作；未 push。实机均未验证。独立临时副本生成补丁，主工作树串行全量验证、逐项提交。

### A1 — beed083

改动文件：app/js/overview.js, test/regression/overview-status.test.mjs。

回归：152 通过、0 失败、3 TODO；五项静态检查通过。

新增 overview-status.test.mjs 两个用例：dormant/notLoaded 归 idle，真实读取失败保留 unknown。初次夹具 DOM stub 缺失，修复后全量通过。实际网页未验证。

### A2 — 4593e60

改动文件：server/codex/state.mjs, test/regression/codex-directory.test.mjs。

回归：153 通过、0 失败、3 TODO；五项静态检查通过。

A2 已修复。RA 读取 Codex 原生会话历史时，即使没有 writer，也会保存会话标题和最近一条用户消息的时间。

- **源码改动** [server/codex/state.mjs](/home/lihe/atest/ra-repair/server/codex/state.mjs:487) 允许 `remember()` 为已确认在原生会话目录中的会话保存元数据。写入权限、会话 ID 和项目核对沿用原逻辑。
- **新增回归** `reading a desktop Codex session without a writer persists its title and latest user message time`。用例确认读取只发出原生读请求，标题能从磁盘恢复，时间取自最近一条用户消息。修复前失败，修复后通过。[codex-directory.test.mjs](/home/lihe/atest/ra-repair/test/regression/codex-directory.test.mjs:59)
- **旧断言** 无修改，因此没有需要说明的断言变更。
- **验证与剩余事项** 隔离 HOME 定向回归 19 通过、0 失败、2 个既有跳过。语法检查和 `git diff --check` 通过。实机未验证。两条规定命令的全量验证、改动核验和提交留给宿主。本轮未暂存或提交。

### A3 — 6cb1eb7

改动文件：server/apps/devin.mjs, server/page/devin.js, server/page/session-actions.js, test/regression/devin-file-mentions.test.mjs。

回归：158 通过、0 失败、3 TODO；五项静态检查通过。

A3 已修复。Devin `@文件` 恢复 v538 的匹配顺序，优先匹配标签和目录，找不到时按标签回退。同名候选只点击一次，候选消失时保留原文本。插入前会重新核对原生会话。 [devin.mjs](/home/lihe/atest/ra-repair/server/apps/devin.mjs:1125)

文件查询改为逐个检查候选。能确认在会话项目外的文件会被排除，路径信息不足的候选仍可选择。插入时再次检查项目归属。 [候选过滤](/home/lihe/atest/ra-repair/server/apps/devin.mjs:33) · [候选路径](/home/lihe/atest/ra-repair/server/page/devin.js:918) · [原生搜索范围](/home/lihe/atest/ra-repair/server/page/session-actions.js:618)

隔离 HOME 下的 Devin 定向回归 **14 通过、0 失败**。新增 5 项用例，覆盖项目外过滤和未知路径保留、同名回退和重复候选只点击一次、插入时拦截项目外文件并撤销临时输入、候选消失时保留文本，以及切换会话后阻止点击。既有断言未修改，无需补充修改理由。增量静态检查和 `git diff --check` 通过。 [回归用例](/home/lihe/atest/ra-repair/test/regression/devin-file-mentions.test.mjs:82)

实机 Devin 菜单和路径格式仍未验证，本轮只运行了离线夹具。两条全量命令由宿主独立执行，改动未暂存、未提交。

### A4 — 5d3167c

改动文件：server/integrations/ra-mcp/tasks.mjs, server/session/task-ownership.mjs, test/regression/fusion-provider.test.mjs。

回归：159 通过、0 失败、3 TODO；五项静态检查通过。

A4 已完成。Fusion 和 Claude 队列按原生会话键检查任务占用。`UNKNOWN` 记录仍可按原任务 ID 查询，即使带有旧的 `dispatch_isolation: occupied` 标记，也会放行。同一会话有运行中的任务时，仍会拒绝绑定。

- 本地占用检查和对账入口恢复显式 `{ exact: true }`。[task-ownership.mjs](/home/lihe/atest/ra-repair/server/session/task-ownership.mjs:18)
- MCP 共用占用查询跳过 `UNKNOWN`，沿用现有会话键匹配。[tasks.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/tasks.mjs:407)
- 新增 `Fusion can bind sessions from historical MCP tasks but rejects an exactly claimed session`。修复前复现 `native_session_claimed`，修复后通过。既有断言保留，新增断言覆盖两类 `UNKNOWN`、已完成任务和运行中任务。[fusion-provider.test.mjs](/home/lihe/atest/ra-repair/test/regression/fusion-provider.test.mjs:325)

隔离 HOME 下，`fusion-provider`、`claude-parity`、`codex-contract` 共通过 25 项，改动文件的语法检查和 `git diff --check` 也通过。

实机仍未验证，本轮范围仅限离线。三处改动留在 `repair/v566` 工作树，待宿主独立运行两条全量命令并提交。

### A5 — 6933178

改动文件：server/codex/state.mjs, test/regression/native-context.test.mjs。

回归：164 通过、0 失败、3 TODO；五项静态检查通过。

A5 已修复，定向离线回归通过。Codex 立即追加在没有 RA writer 时，会先走现有的 `thread/resume`，由 App Server 决定是否授予写入权。续写仍核对会话 ID 和项目。已有预期轮次时继续核对该 ID，否则使用续写返回的活动轮次。轮次变化或已结束时停止发送。 [state.mjs](/home/lihe/atest/ra-repair/server/codex/state.mjs:1143)

新增三项回归，均通过。既有断言未修改。 [native-context.test.mjs](/home/lihe/atest/ra-repair/test/regression/native-context.test.mjs:158)

- `Codex immediate follow-up resumes without a local writer and steers once`
- `Codex immediate follow-up leaves writer refusal to the App Server`
- `Codex immediate follow-up does not send after resuming a changed or ended turn`

隔离 HOME 下，`native-context` 通过 8 项、沿用 2 项既有跳过，`codex-contract` 通过 12 项。修改文件的语法检查及 `git diff --check` 均通过。

实机行为仍未验证，本轮按约定仅跑离线回归。两条全量命令留给宿主独立执行。审查文档未改，工作树改动未暂存、未提交。

### B1 — 597e10e

改动文件：server/agent/dispatch-capacity.mjs, test/regression/sixth-replay.test.mjs。

回归：165 通过、0 失败、3 TODO；五项静态检查通过。

B1 已修复。MCP 容量统计中，每个读取失败的来源只预留 1 个席位，并保留错误和数据不完整标记。其余席位仍可派发，满额时继续排队。 [dispatch-capacity.mjs](/home/lihe/atest/ra-repair/server/agent/dispatch-capacity.mjs:38)

新增回归 `MCP dispatch uses remaining seats when an activity source fails`。修复前，有空位的任务错误地进入 `QUEUED`。修复后，任务获得 `ACKNOWLEDGED`，重复请求只发送一次，满额时排队，来源恢复后可沿原任务 ID 启动。旧断言没有改动。 [sixth-replay.test.mjs](/home/lihe/atest/ra-repair/test/regression/sixth-replay.test.mjs:265)

隔离 HOME 定向回归 4 项通过，两份改动文件的语法检查及 `git diff --check` 通过。实机行为未验证。两条全量命令、独立核验和提交由宿主后续执行。

### B2 — 4f5e406

改动文件：server/agent/new-task-approval.mjs, server/codex/state.mjs, server/codex/task-transport.mjs, server/integrations/ra-mcp/legacy-native-apps.mjs, server/integrations/ra-mcp/schemas.mjs, server/integrations/ra-mcp/task-adapters/cursor.mjs, server/integrations/ra-mcp/task-adapters/devin.mjs, server/integrations/ra-mcp/task-adapters/opencode.mjs, server/integrations/ra-mcp/task-state.mjs, server/integrations/ra-mcp/tasks.mjs, test/regression/codex-contract.test.mjs, test/regression/cursor-compact.test.mjs, test/regression/devin-compact.test.mjs, test/regression/opencode-compat.test.mjs。

回归：171 通过、0 失败、3 TODO；五项静态检查通过。

B2 已完成。MCP 新建 Codex、Cursor、Devin、OpenCode 任务时，省略 `approval_mode` 会沿用原生审批设置，并在 `approval_initialization.actual` 回报可确认的模式。无法读回时返回 `null` 和原因。显式请求的模式无法确认时，任务在发送前以 `FAILED` 结束。会话 ID、项目校验和操作去重沿用原有路径。

**改动文件**

- 审批逻辑与 Codex 提交流程：[new-task-approval.mjs](/home/lihe/atest/ra-repair/server/agent/new-task-approval.mjs)、[state.mjs](/home/lihe/atest/ra-repair/server/codex/state.mjs)、[task-transport.mjs](/home/lihe/atest/ra-repair/server/codex/task-transport.mjs)、[legacy-native-apps.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/legacy-native-apps.mjs)
- MCP 适配器、任务状态与参数说明：[cursor.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/task-adapters/cursor.mjs)、[devin.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/task-adapters/devin.mjs)、[opencode.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/task-adapters/opencode.mjs)、[tasks.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/tasks.mjs)、[task-state.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/task-state.mjs)、[schemas.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/schemas.mjs)
- 回归夹具：[codex-contract.test.mjs](/home/lihe/atest/ra-repair/test/regression/codex-contract.test.mjs)、[cursor-compact.test.mjs](/home/lihe/atest/ra-repair/test/regression/cursor-compact.test.mjs)、[devin-compact.test.mjs](/home/lihe/atest/ra-repair/test/regression/devin-compact.test.mjs)、[opencode-compat.test.mjs](/home/lihe/atest/ra-repair/test/regression/opencode-compat.test.mjs)

**验证与剩余项**

- 定向离线测试共 58 项通过，0 项失败，保留 Cursor 原有 3 个 Steer TODO。新增 6 个行为回归，覆盖原生默认、显式请求拒绝、Codex 原生确认、沙箱策略保持和重复请求只发送一次。旧断言未修改。
- 本地依赖链接指向正式工作树，因此使用隔离 HOME 和离线依赖替身。补充运行的 Fusion 夹具 5 项通过，Claude 运行时可用性断言因隔离环境未加载真实 SDK 而失败。
- `git diff --check` 通过。补丁留在工作树，未暂存或提交，审查文档未改。实机未验证，全量回归、静态检查和独立提交由主控负责。

### B3 — 30728fd

改动文件：server/devin/task-native.mjs, server/integrations/ra-mcp/late-receipts.mjs, server/integrations/ra-mcp/native-apps.mjs, server/integrations/ra-mcp/task-adapters/cursor.mjs, server/integrations/ra-mcp/task-adapters/devin.mjs, server/integrations/ra-mcp/tasks.mjs, server/integrations/ra-mcp/tools.mjs, server/page/devin.js, server/page/session-actions.js, test/regression/cursor-compact.test.mjs, test/regression/cursor-page.test.mjs, test/regression/devin-compact.test.mjs。

回归：175 通过、0 失败、3 TODO；五项静态检查通过。

B3 已实现。新提交进入 `UNKNOWN` 后，后台最多用 30 秒按原任务或操作 ID、项目、会话和已知原生回执读回。证据匹配后更新原台账。超时或证据不足时保留 `UNKNOWN`，后台对账只读，重复调用同一操作也不会重发。

**改动文件**

- 对账窗口与台账更新：[late-receipts.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/late-receipts.mjs)、[tasks.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/tasks.mjs)、[tools.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/tools.mjs)、[native-apps.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/native-apps.mjs)
- Cursor Steer 和 Devin 队列证据：[Cursor Task Adapter](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/task-adapters/cursor.mjs)、[Devin Task Adapter](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/task-adapters/devin.mjs)、[Devin 原生任务](/home/lihe/atest/ra-repair/server/devin/task-native.mjs)、[session-actions.js](/home/lihe/atest/ra-repair/server/page/session-actions.js)、[devin.js](/home/lihe/atest/ra-repair/server/page/devin.js)

**验证**  
隔离 HOME 下运行 `cursor-compact`、`devin-compact`、`codex-contract` 和 `opencode-compat`，共 **48 通过、0 失败、3 个既有 TODO**。新增用例验证了错误的 generation 或 queue ID 会保留 `UNKNOWN`，正确证据到达后会结算原操作，原生写入仍只有一次。两处旧断言旁已注明原因：B3 允许任务在没有 `get_task` 或窗口事件的情况下完成对账。 [Cursor 夹具](/home/lihe/atest/ra-repair/test/regression/cursor-compact.test.mjs)、[Devin 夹具](/home/lihe/atest/ra-repair/test/regression/devin-compact.test.mjs)

实机未验。三个既有 TODO 仍模拟旧版 Cursor 直接 Steer 协议。改动均留在指定工作树，未暂存或提交。
B3 已修复。MCP 对本次发送产生的未确认回执最多后台核对 5 次，窗口上限 30 秒。核对沿用原操作、会话、项目和原生回执 ID，只读原生状态。证据不足时保留 `UNKNOWN`，同一操作只发送一次。

Cursor 提升被原生撤销后，旧关联不会进入后台对账。Devin 的离线夹具复现了一个误判：乐观消息缺少标记时会被当成已送达。现在同时检查消息所在的原生集合，只有已确认的队列消息才能结算。

**文件**

- 对账调度与入口：[late-receipts.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/late-receipts.mjs)、[tasks.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/tasks.mjs)、[tools.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/tools.mjs)、[native-apps.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/native-apps.mjs)
- 原生证据读取：[Cursor adapter](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/task-adapters/cursor.mjs)、[Devin adapter](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/task-adapters/devin.mjs)、[task-native.mjs](/home/lihe/atest/ra-repair/server/devin/task-native.mjs)、[session-actions.js](/home/lihe/atest/ra-repair/server/page/session-actions.js)、[devin.js](/home/lihe/atest/ra-repair/server/page/devin.js)
- 回归夹具：[cursor-compact](/home/lihe/atest/ra-repair/test/regression/cursor-compact.test.mjs)、[cursor-page](/home/lihe/atest/ra-repair/test/regression/cursor-page.test.mjs)、[devin-compact](/home/lihe/atest/ra-repair/test/regression/devin-compact.test.mjs)

**验证**

- `npm run test:regression -- cursor`：25 通过，0 失败，3 项既有 TODO。
- `npm run test:regression -- devin`：16 通过，0 失败。`git diff --check` 通过。
- 旧断言旁已注明行为变化：Cursor 页面仍须返回未确认，并精确断言新增的原生关联字段。Cursor 和 Devin 的任务夹具由手动读回改为观察后台结算，保留原消息 ID 和不重发的校验。

实机未执行，B3 与 C1/C2/C3 均未实机验证。全量回归、静态检查和独立提交由主控负责。本轮未暂存或提交，新增的 `late-receipts.mjs` 仍未跟踪。

### B4 — 4c4c1af

改动文件：server/agents/definitions.mjs, server/integrations/ra-mcp/legacy-native-apps.mjs, server/integrations/ra-mcp/schemas.mjs, server/integrations/ra-mcp/task-adapters/devin.mjs, server/integrations/ra-mcp/task-dispatch.mjs, server/integrations/ra-mcp/task-state.mjs, server/integrations/ra-mcp/tasks.mjs, server/integrations/ra-mcp/tools.mjs, test/regression/cursor-compact.test.mjs, test/regression/devin-compact.test.mjs。

回归：177 通过、0 失败、3 TODO；五项静态检查通过。

B4 已完成。Cursor 和 Devin 的 MCP 跟踪任务可用 `when=queue` 等待目标会话空闲。RA 保留原 task ID、operation ID 和会话绑定，空闲后通过现有 Task Adapter 提交。等待期间不占开发席位，重复请求沿原 ID 返回，原生提交结果不明时保留 `UNKNOWN`。`when=now` 维持原语义。

- 调度和任务状态：[task-dispatch.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/task-dispatch.mjs)、[task-state.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/task-state.mjs)、[tasks.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/tasks.mjs)、[tools.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/tools.mjs)
- 能力声明和 MCP 契约：[definitions.mjs](/home/lihe/atest/ra-repair/server/agents/definitions.mjs)、[schemas.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/schemas.mjs)、[legacy-native-apps.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/legacy-native-apps.mjs)、[devin.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/task-adapters/devin.mjs)

隔离 HOME 下的定向离线验证通过。[Cursor 夹具](/home/lihe/atest/ra-repair/test/regression/cursor-compact.test.mjs) 14 通过，保留 3 个既有 Steer TODO，新增用例验证忙时等待、原会话回执和一次发送。[Devin 夹具](/home/lihe/atest/ra-repair/test/regression/devin-compact.test.mjs) 12 通过，新增用例验证 `create_task` 后经 `start_task` 排队、取消待发任务及原会话回执。旧断言均未修改。测试使用已有离线加载器隔离外部依赖。

`git diff --check` 通过。补丁留在指定工作树，未暂存或提交。全量回归和静态检查由主控执行。本轮按范围仅做离线验证，B4 与 C1–C5 均无实机结论。

### B5 — a8b8489

改动文件：server/codex/task-transport.mjs, server/integrations/ra-mcp/desktop-task-context.mjs, server/integrations/ra-mcp/legacy-native-apps.mjs, server/integrations/ra-mcp/task-adapters/cursor.mjs, server/integrations/ra-mcp/task-adapters/devin.mjs, test/regression/cursor-compact.test.mjs, test/regression/devin-compact.test.mjs, test/regression/read-and-errors.test.mjs。

回归：180 通过、0 失败、3 TODO；五项静态检查通过。

B5 已完成。MCP 的设置、队列、进度和回执读取遇到原生窗口连接切换时，会重新定位原窗口、会话和项目，丢弃旧连接的结果，最多重试一次。写入仍走原流程。

- **实现文件**：[desktop-task-context.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/desktop-task-context.mjs:15)、[legacy-native-apps.mjs](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/legacy-native-apps.mjs:772)、[Cursor 适配器](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/task-adapters/cursor.mjs:235)、[Devin 适配器](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/task-adapters/devin.mjs:236)、[Codex 传输](/home/lihe/atest/ra-repair/server/codex/task-transport.mjs:247)。
- **离线验证**：隔离 HOME 跑了 `cursor-compact`、`devin-compact`、`codex-contract` 和 `read-and-errors`，共 47 通过、0 失败、3 个原有 Cursor Steer TODO。新增用例覆盖旧读数丢弃、项目变化时拒绝、连续切换时只重试一次，以及写入不重试。`git diff --check` 通过。
- **断言调整**：Cursor 和 Devin 的旧用例要求下一次查询才能确认原生结果。B5 允许本次查询用新连接确认同一回合，因此更新了断言并在旁边注明原因。Codex 新用例验证返回的是新连接读到的回复。[Cursor 夹具](/home/lihe/atest/ra-repair/test/regression/cursor-compact.test.mjs:797)、[Devin 夹具](/home/lihe/atest/ra-repair/test/regression/devin-compact.test.mjs:541)、[Codex 夹具](/home/lihe/atest/ra-repair/test/regression/read-and-errors.test.mjs:111)。

按本轮范围，实机未验证。全量回归、静态检查和独立提交留给主控。审查文档和 Git 暂存区没有改动，HEAD 仍为 `4c4c1af`。

### B6 — dc6177a

改动文件：server/claude/state.mjs, test/regression/claude-native.test.mjs。

回归：191 通过、0 失败、0 TODO；五项静态检查通过。

B6 已在指定副本修复，补丁待主控提交。

- [server/claude/state.mjs](/tmp/ra-v566-parallel.7Ng9830R/claude-lane/server/claude/state.mjs:513) 移除了 `CLAUDE_CODE_RESUME_INTERRUPTED_TURN` 对续发的直接拦截。`agents --json` 归属不明时回查旧版 PID 登记。确认同一会话有其他活跃 writer 时仍拒绝，并保留会话与项目校验、并发修订检查和原操作 ID 去重。
- [test/regression/claude-native.test.mjs](/tmp/ra-v566-parallel.7Ng9830R/claude-lane/test/regression/claude-native.test.mjs:141) 新增 CLI 失败后回查 PID、解除占用后只提交一次的行为回归。旧断言旁已注明调整原因。仅匹配项目、PID 记录损坏或登记目录缺失，都不足以证明目标会话正在被写入。

隔离 HOME 下，`claude-native`、`claude-facade`、`claude-concurrency` 共 **32 过、0 失败、1 项原有跳过**，`git diff --check` 通过。实机未验证，本轮限离线。全量回归、静态检查和提交由主控负责。

### B7 — 5e16422

改动文件：server/apps/opencode.mjs, server/codex/state.mjs, server/codex/task-native.mjs, server/integrations/ra-mcp/errors.mjs, server/integrations/ra-mcp/task-adapters/opencode.mjs, test/regression/codex-contract.test.mjs, test/regression/opencode-compat.test.mjs。

回归：188 通过、0 失败、0 TODO；五项静态检查通过。

B7 已在临时副本修复，补丁留在工作区，HEAD 仍为 `7ee9d72`。

- **OpenCode** 跟踪任务可以向原会话提交一次 `/compact`。原生接口返回接受回执后，由于缺少可关联的消息 ID，任务保留 `UNKNOWN`，并报告 `native_compaction_completion_unconfirmed`。同一操作重放不会再次发送。[网页入口](/tmp/ra-v566-parallel.7Ng9830R/codex-lane/server/apps/opencode.mjs:231)、[任务适配器](/tmp/ra-v566-parallel.7Ng9830R/codex-lane/server/integrations/ra-mcp/task-adapters/opencode.mjs:141)、[MCP 错误码](/tmp/ra-v566-parallel.7Ng9830R/codex-lane/server/integrations/ra-mcp/errors.mjs:47)
- **Codex MCP** 冷恢复可以在会话尚未加载时尝试 `thread/resume`。恢复前后都核对原会话、项目及回合或队列记录。原生回执返回替换回合时，RA 释放写入权。[Codex 状态](/tmp/ra-v566-parallel.7Ng9830R/codex-lane/server/codex/state.mjs:590)、[任务恢复](/tmp/ra-v566-parallel.7Ng9830R/codex-lane/server/codex/task-native.mjs:429)

隔离 HOME 离线验证 **23 项通过**。两条新增回归均先复现失败，修复后通过，覆盖压缩重复提交、无关压缩记录、未加载会话恢复及替换回合拒绝。旧断言无需调整，`git diff --check` 通过。[OpenCode 夹具](/tmp/ra-v566-parallel.7Ng9830R/codex-lane/test/regression/opencode-compat.test.mjs:279)、[Codex 夹具](/tmp/ra-v566-parallel.7Ng9830R/codex-lane/test/regression/codex-contract.test.mjs:543)

本轮仅执行 B7 定向离线验证。B7 与 C1–C5 实机均未验证，全量回归和静态检查留给主控。
B7 已合流到指定工作树。HEAD 仍为 `c2616fc`，Git index 无暂存变更。

- OpenCode 跟踪任务现在可向原会话提交一次 `/compact`。原生接口只返回布尔值，缺少可关联的结果 ID，任务因此保留 `UNKNOWN` 并报告 `native_compaction_completion_unconfirmed`。涉及 [网页发送入口](/home/lihe/atest/ra-repair/server/apps/opencode.mjs:231)、[OpenCode Task Adapter](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/task-adapters/opencode.mjs:143) 和 [MCP 错误码](/home/lihe/atest/ra-repair/server/integrations/ra-mcp/errors.mjs:47)。
- Codex MCP 可尝试恢复未加载的会话。恢复前后均须核验原轮次或队列项，保留会话 ID 和项目校验，恢复过程不会重发提示词。涉及 [Codex 状态管理](/home/lihe/atest/ra-repair/server/codex/state.mjs:590) 和 [原生任务读回](/home/lihe/atest/ra-repair/server/codex/task-native.mjs:428)。

隔离 HOME 下，[Codex 回归](/home/lihe/atest/ra-repair/test/regression/codex-contract.test.mjs:630) 16 项通过，[OpenCode 回归](/home/lihe/atest/ra-repair/test/regression/opencode-compat.test.mjs:292) 11 项通过。两条新增用例均在修复前复现失败，修复后分别验证了原轮次恢复与错轮次拒绝、压缩去重与无关结果隔离。旧断言无修改，`git diff --check` 通过。

本轮仅执行 B7 离线验证。B7 和 C1–C5 的实机验收均未执行，全量回归、静态检查及独立提交留给主控。

### C1 — c2616fc

改动文件：server/windows.mjs, test/regression/codex-webview.test.mjs。

回归：186 通过、0 失败、0 TODO；五项静态检查通过。

实机：未验证。

C1 的离线补丁已完成，仅修改指定临时副本。**当前版 VS Code Codex 扩展的实机问题仍未验证。**

- [server/windows.mjs](/tmp/ra-v566-parallel.7Ng9830R/codex-lane/server/windows.mjs:236) 保留 `/json/list` 发现路径。若列表缺少侧栏目标，通过 `Target.getTargets` 按所选工作台的 iframe ID 查找，并在绑定前读回目标 URL 确认身份。
- [codex-webview.test.mjs](/tmp/ra-v566-parallel.7Ng9830R/codex-lane/test/regression/codex-webview.test.mjs:65) 新增 3 个离线用例，覆盖列表漏报、多窗口匹配、绑定前目标变化，以及原有发现路径。隔离 HOME 中，原 HEAD 为 1 通过、2 失败，补丁后 3 个全部通过。未修改旧断言。

`node --check` 和 `git diff --check` 通过。当前扩展是否暴露可连接的侧栏目标，以及窗口内发送、追加和控制，均需实机确认。全量回归、正式静态检查和提交由主控执行。

### C2 — e5ddb37

改动文件：server/codex/task-transport.mjs, test/regression/codex-contract.test.mjs。

回归：189 通过、0 失败、0 TODO；五项静态检查通过。

实机：未验证。

C2 已修复。Codex App Server 断线后，自动对账可按原项目、会话和轮次重新订阅在途任务。恢复时延后 Goal 续跑，原消息只提交一次，`UNKNOWN` 仍沿原 ID 人工对账。

- [server/codex/task-transport.mjs](/tmp/ra-v566-parallel.7Ng9830R/codex-lane/server/codex/task-transport.mjs:224) 启用自动对账中的在途订阅恢复，复用已有的原生身份校验。
- [test/regression/codex-contract.test.mjs](/tmp/ra-v566-parallel.7Ng9830R/codex-lane/test/regression/codex-contract.test.mjs:582) 新增离线回归，模拟断线后自动订阅原轮次，并通过完成事件结算原任务。旧断言未改。

隔离 HOME 下运行 `bash test/regression/run.sh codex-contract`。新增用例修复前失败，修复后 14 项全部通过。`git diff --check` 通过。

C2 **实机未验证**，真实 App Server 断线重连仍待验收。补丁留在指定副本，供主控执行全量回归、静态检查和独立提交。
C2 已合入工作树。Codex App Server 断线后，自动对账会重新订阅原在途回合，并沿用会话、项目和原生回合校验。

- [server/codex/task-transport.mjs](/home/lihe/atest/ra-repair/server/codex/task-transport.mjs:226) 恢复断线对账时的原生订阅。
- [test/regression/codex-contract.test.mjs](/home/lihe/atest/ra-repair/test/regression/codex-contract.test.mjs:682) 新增离线回归，验证自动重连只恢复一次、保留原会话及消息和回合 ID、收到完成事件后结算，且不重发。未修改既有断言。

新增用例在修复前复现了断线后未发出 `thread/resume` 的问题。修复后，隔离 HOME 下的 Codex 契约测试 **17 项通过**，`git diff --check` 通过。C2 **实机未验证**，本轮按要求仅运行离线夹具。Git index 未改动，全量回归、静态检查和独立提交由主控执行。

### C3 — 1780168

改动文件：test/regression/cursor-compact.test.mjs。

回归：183 通过、0 失败、0 TODO；五项静态检查通过。

实机：未验证。

C3 离线回归已完成。唯一修改是 [cursor-compact.test.mjs](/home/lihe/atest/ra-repair/test/regression/cursor-compact.test.mjs:431)，原有 3 个 TODO 已改为可执行测试。

断言已按 Cursor 的提升协议更新。公开 `when: 'now'` 会先入队，再提升本次请求对应的队列项。测试核对原生队列、消息和原回合 ID，确认同文本的旧队列项保留。后继 generation 或缺少 Steer 标记时仍返回 `UNKNOWN`，重复请求与迟到回执对账均不会重复发送或提升。改动原因已注在对应断言旁。

隔离 HOME 下运行 `npm run test:regression -- cursor`，31 项通过，0 失败，0 TODO。`git diff --check` 通过。

C3 **实机未验证**，按本轮范围仅运行离线夹具。补丁留在工作树，待主控执行全量回归、静态检查和独立提交。

### C4 — 3f2e382

改动文件：server/apps/claude.mjs, server/claude/chat.mjs, server/claude/state.mjs, test/regression/claude-fast-receipt.test.mjs。

回归：195 通过、0 失败、0 TODO；五项静态检查通过。

实机：未验证。

C4 的 **Fast 原生回执已接入，Goal 暂停／恢复仍受原生接口限制**。

- Fast 菜单现在会刷新下一轮偏好。聊天只根据匹配原会话和消息 ID 的 Claude 原生结果，显示已开启、未开启、冷却中或待确认。改动见 [Claude 菜单](/tmp/ra-v566-parallel.7Ng9830R/claude-lane/server/apps/claude.mjs)、[轮次状态](/tmp/ra-v566-parallel.7Ng9830R/claude-lane/server/claude/state.mjs) 和 [聊天投影](/tmp/ra-v566-parallel.7Ng9830R/claude-lane/server/claude/chat.mjs)。
- 隔离 HOME 下，[新增夹具](/tmp/ra-v566-parallel.7Ng9830R/claude-lane/test/regression/claude-fast-receipt.test.mjs) 4 项通过，覆盖上述四种状态、错绑回执和重复提交。`git diff --check` 与变更文件语法检查通过。没有修改旧断言。实机未执行，全量回归由主控负责。
- Claude Code 2.1.334 的无交互 `/goal` 入口只提供读取、设置和清除，当前 SDK 没有可核对回执的暂停／恢复接口，这两项仍未实现。

首次查看 SDK 时，副本的 `node_modules` 软链接指向了原工作树中的依赖。后续验证绕开了该链接，所有修改均留在临时副本，未暂存或提交。

### C5 — 441f60a

改动文件：server/apps/claude.mjs, server/apps/codex.mjs, server/claude/chat.mjs, server/claude/overview.mjs, server/claude/queue.mjs, server/claude/session-settings.mjs, server/claude/state.mjs, server/codex/state.mjs, server/integrations/ra-mcp/legacy-native-apps.mjs, server/overview-actions.mjs, server/overview.mjs, server/ra-core/origin.mjs, server/session/navigation.mjs, test/regression/claude-facade.test.mjs, test/regression/claude-nuc-offline.test.mjs, test/regression/claude-parity.test.mjs, test/regression/native-context.test.mjs。

回归：196 通过、0 失败、0 TODO；五项静态检查通过。

实机：未验证。

C5 补丁已完成。Codex 概览、会话列表和 MCP 精确读取共用配对设备可见的会话。Claude 普通会话的审批、队列与原生追加按会话 ID 和项目共享。手机控制工具继续要求参与设备授权，MCP 任务归属和操作去重仍按原绑定校验。

**实际改动**

- Codex 与入口：`server/apps/codex.mjs`、`server/codex/state.mjs`、`server/overview.mjs`、`server/overview-actions.mjs`、`server/integrations/ra-mcp/legacy-native-apps.mjs`、`server/ra-core/origin.mjs`、`server/session/navigation.mjs`
- Claude：`server/apps/claude.mjs`、`server/claude/{state,chat,overview,queue,session-settings}.mjs`
- 夹具：`test/regression/{native-context,claude-nuc-offline,claude-parity}.test.mjs`。旧断言从按设备拒绝改为同会话跨设备可用，旁注了原因，并核对跨项目、重复审批和重复提交仍被拒绝。

**验证**

隔离 HOME 下定向运行 7 个离线夹具，61 项通过，2 项原有跳过。`git diff --check` 通过。另有 1 项 Claude fork 夹具因补丁副本缺少独立安装的 SDK，报 `claude_sdk_load_failed`。该断言保留。

实机未验证。审查文档未修改，暂存区为空，HEAD 仍为 `bb651bdc`。全量回归、静态验收和提交由主控负责。
C5 合流修正完成。原先失败的 3 个 Claude MCP 用例现已通过。隔离 HOME 下定向验证共 **45 通过、0 失败、1 项既有跳过**，`git diff --check` 通过。

本轮修改了 3 个文件：

- [claude-facade.test.mjs](/home/lihe/atest/ra-repair/test/regression/claude-facade.test.mjs:531) 将旧的跨设备拒绝断言改为验证第二台配对设备可以向同一 Claude 会话追加消息，覆盖同轮、下一轮和取消。继续验证错项目拒绝、按原操作 ID 去重，以及回执仅归提交设备。
- [codex.mjs](/home/lihe/atest/ra-repair/server/apps/codex.mjs:449) 在回复活动手机控制会话的原生提问前检查设备权限，因为该回复可以继续当前轮次。
- [native-context.test.mjs](/home/lihe/atest/ra-repair/test/regression/native-context.test.mjs:63) 验证配对设备共享收藏和精确历史读取，以及只有手机控制参与设备能回复原生提问，重复回复只产生一次原生回执。

定向运行了 `claude-facade`、`claude-nuc-offline`、`claude-parity`、`native-context` 和 `codex-directory`。改动留在指定工作树，完整回归、项目静态检查和独立提交由主控执行。本轮 C1–C5 均未做实机验收。

最终回归：196 通过、0 失败、0 TODO；静态检查退出码 0。

## B2 修正（2026-12-03）

- 本提交补正 B2（原提交 `4f5e406`），基于 `32bb393`；不回退此前 A/B/C 提交。
- Cursor、Devin、OpenCode 新建任务在显式请求的审批模式无法确认时，保持原生默认并继续原生提交，不改权限；`approval_initialization` 保留 `requested`、`thread_id`，返回 `state: native_default`、`actual: null`、`reason: native_approval_mode_unsupported`。Codex 无模式确认能力的桌面传输也保持此回退。
- 根据用户最新选择，MCP 新建 Codex 会话未传 `approval_mode` 时恢复默认 `approve_for_me`，显式 `ask` 优先。默认只在实际创建新会话时补齐，复用会话不改变审批设置。Codex backend 使用原生确认，不能确认有效模式时拒绝发送；不修改原生 sandbox、approvalPolicy，不绕过审批。会话、项目与原操作去重校验保留。
- 修改文件：`server/integrations/ra-mcp/tasks.mjs`、`schemas.mjs`（同目录）、`task-adapters/{cursor,devin,opencode}.mjs`（同目录）、`server/codex/task-transport.mjs`、`AGENTS.md`。
- 回归夹具：`test/regression/{cursor-compact,devin-compact,opencode-compat,codex-contract}.test.mjs`。更新三个软件显式模式回退用例，分别覆盖 ask/approve_for_me、原生回执及同一操作仅发送一次；新增 OpenCode 显式模式 create/start 和 Codex 默认模式 create/start 两个用例；更新 Codex 默认模式测试，覆盖确认成功、拒绝不兼容原生基线和保持 sandbox/approvalPolicy，保留显式 ask 与失败拒绝的原有用例。旧断言的行为变化在断言旁注释。
- 前序验证发现 OpenCode 新夹具用子串统计 POST /session，误计入 prompt_async；改成精确路由计数后通过，不改变产品逻辑。
- 最终隔离 HOME 全量验证：`npm run test:regression` 198 pass、0 fail、0 TODO（exit 0）；`node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell` 五项全部通过（exit 0）；`git diff --check` 通过。
- 实机：未验证。本次仅限离线修复；不操作正式 3939、不修改正式源码工作树、不 push。此前 C4 Goal 暂停/恢复及 B7 OpenCode 无可关联压缩完成回执的限制不在本修正范围。

## 阶段一 lihe 隔离实机验收（2026-12-02 PST）

**BLOCKED。** 正式源码声明 v565，产品指纹前缀为 `8d0e9203`。验收前置要求正式 3939 的 PID 为 `1386`，宿主机实际监听 PID 为 `202119`。只读收尾复查仍为 `202119`，工作目录为 `/home/lihe/adxr_ws/src/remote-agent`，且 `/proc/1386` 不存在。按要求在前置检查处停止。

| 工作树 | Git HEAD | diffSha256 | qaSha256 |
| --- | --- | --- | --- |
| 正式 v565 | `8a6cd8fa7345e04e19392523065cbb5174f1b0ef`（指纹含正式工作树未提交的源码） | `8d0e92031f78eb7ec1e40565f3ccfeb74d850cd3aad1d7ff17d935385694ddc6` | `04e74f7ae6c4c3abac57882389303dbad6abab7afa8b60803b32e69685b1ab35` |
| repair/v566 候选 | `2380215ec18f6856e9832e8a0cccc4affe0c0058` | `4b40e34fb8cd6d781ae7d04f312d9008e4319c163e73ea56c6bc7bd7b1513ed1` | `cc497284f01a4095ae9536026802260d35b18f2ab3a01ae0ed9f339c791b7631` |

候选源码 HEAD 同时也是结束时的 Git HEAD。本条记录保留在工作树，尚无独立文档提交。收尾使用 `scripts/source-fingerprint.mjs` 复核两棵工作树的产品和 QA 指纹。正式 3939 全程只读核对，正式目录及共享 Git 元数据没有写入，未 push。

已有交付补丁的只读 SHA-256 如下。两份都是此前的文件，本轮没有重建、试贴或验证回滚。交付目录中的 `README.md` 在检查时不存在。

| 旧补丁 | SHA-256 |
| --- | --- |
| `v565-to-v566.patch` | `ad9f7124c4b51e717dae6af7618be7edadee261c39286d70032df164dc90dc82` |
| `v566-to-v565-rollback.patch` | `95c4841e5337fa7147096a8144659985023fa0f02580b124bf4d620d36835b9e` |

| 实机项 | 结果 |
| --- | --- |
| C1 VS Code Codex 侧栏发现、读取、发送 | 未验证 |
| C2 原会话和回合断线恢复及对账 | 未验证 |
| C3 Cursor 忙时 Steer、queue 及空闲补发 | 未验证 |
| Codex 新任务默认审批模式 | 未验证 |
| Cursor 新任务显式审批模式回退 | 未验证 |
| Devin 新任务显式审批模式回退 | 未验证 |
| OpenCode 新任务显式审批模式回退 | 未验证 |

3949 未启动，两次监听核对均无 3949。本次没有产生 QA 配对、客户端连接、会话、任务或发送记录。阶段二和阶段三未执行。

只读命令、输出和收尾复核保存在 [baseline-readback.txt](/home/lihe/atest/ra-repair/_shots/v566-stage1/baseline-readback.txt)。

## 阶段一 lihe 实机验收接续（2026-12-02 PST）

**BLOCKED。** 原任务 `4d162f80-3fc5-4127-b10c-8cbc093b4ddd` 的 PID 前置阻塞已解除。用户授权的 v565 重启解释了旧 PID `1386` 退出。本轮前后只读核对均为 `127.0.0.1:3939`、PID `202119`、`remote-agent.service`，工作目录 `/home/lihe/adxr_ws/src/remote-agent`。HTTP 返回的 `/js/core.js` 声明 v565。该文件与 `/sw.js` 的 HTTP 响应哈希均与正式源码及收尾读回一致。正式服务、工作树、共享 Git 元数据、认证、配对、writer 和原有连接全程未操作。

Worker 1（`275899ec-1e35-44d9-96df-9c78da238885`）独立副本正向应用与回滚均 PASS。主控复算交付 README 和两份补丁的 SHA-256，与 Worker 1 回执一致。README 内的补丁哈希、冻结 HEAD 和完整指纹也一致。Worker 3（`7adadf72-6c58-4ce5-8d5d-f5d4f2dc3771`）只读准备完成，实机前置 BLOCKED。当前未取得可核验的独立 Cursor、Devin、OpenCode 原生实例、专用认证及候选配对。Devin 还缺少登录回跳可定向隔离窗口的证据。两路原任务台账均为 `COMPLETED`，实机业务结果按各自回执。

| 工作树 | Git HEAD | diffSha256 | qaSha256 |
| --- | --- | --- | --- |
| 正式 v565 | `8a6cd8fa7345e04e19392523065cbb5174f1b0ef`（正式工作树源码含未提交改动） | `8d0e92031f78eb7ec1e40565f3ccfeb74d850cd3aad1d7ff17d935385694ddc6` | `04e74f7ae6c4c3abac57882389303dbad6abab7afa8b60803b32e69685b1ab35` |
| 冻结候选 v566 | `2380215ec18f6856e9832e8a0cccc4affe0c0058` | `4b40e34fb8cd6d781ae7d04f312d9008e4319c163e73ea56c6bc7bd7b1513ed1` | `cc497284f01a4095ae9536026802260d35b18f2ab3a01ae0ed9f339c791b7631` |

| 交付文件 | SHA-256 |
| --- | --- |
| `v565-to-v566.patch` | `d607c84ed4d8ba6f663a23f78f483943bd58fe7ccf12051d3f0cd57ff67ddcb6` |
| `v566-to-v565-rollback.patch` | `e134eb81827f42ef16ce09e97699283a4a4b0587c7b4641647c58dc81f765ab9` |
| `README.md` | `9c41f04d07e721add4c321a2abd2d7dae5d84046f4e182c5e29ba205d6b85af7` |

补丁基于冻结提交的 Git 树。冻结源码 HEAD 与结束时 Git HEAD 相同。本条和上次审查记录均保留为未提交文档，写入后重新核对完整产品和 QA 指纹。无产品源码修复或新提交，未 push。

| 实机项 | 结果 | 原因 |
| --- | --- | --- |
| C1 VS Code Codex 侧栏发现、读取、发送 | 未验证 | 实机前置阻塞后停止，未连接 |
| C2 断线恢复原会话和回合、按原 ID 对账 | 未验证 | 实机前置阻塞后停止，未产生隔离连接或原生回合 |
| C3 Cursor 忙时 Steer、queue 和空闲补发 | BLOCKED | 未取得可核验的独立 Cursor 和候选配对 |
| Codex 新会话默认审批模式 | 未验证 | 实机前置阻塞后停止，未创建新会话 |
| Cursor 显式审批模式回退 | BLOCKED | 未取得可核验的独立 Cursor 和专用认证 |
| Devin 显式审批模式回退 | BLOCKED | 未取得可核验的独立 Devin、专用认证及独立登录回跳 |
| OpenCode 显式审批模式回退 | BLOCKED | 未取得可核验的独立 OpenCode 服务或专用 provider 认证 |

主控未启动 3949，前后均无监听。没有本轮 QA 会话、操作 ID、发送、原生回执、配对或连接需清理或对账。阶段二和三未执行。

- [主控证据及结果](/home/lihe/atest/ra-repair/_shots/v566-stage1/parallel-20261203/qa-main/RESULT.md)
- [Worker 1 补丁回执](/home/lihe/atest/ra-repair/_shots/v566-stage1/parallel-20261203/patch-lane/RESULT.md)
- [Worker 3 原生客户端安全预检](/home/lihe/atest/ra-repair/_shots/v566-stage1/parallel-20261203/other-clients/RESULT.md)

## 正式切换与实机验收（2026-12-02 22:39 PST）

- 切换：用户授权后，由 `~/tmp/cl/switch-v566.sh`（systemd-run 独立单元，带自动回滚和 15 分钟确认期限）执行。v565 `8d0e9203…` PID 202119 → v566 `4b40e34f…` PID 213644，22:41:14 确认保留。备份在 `~/atest/ra-v566-delivery/backup-20261202-223324/`。
- PASS：HTTP 版本 v566；MCP describe/list_agents/list_dispatch_capacity 正常；Codex 新建后台会话任务 604e8e0d 完整闭环，approval_initialization requested=actual=approve_for_me、state=confirmed；VS Code 侧栏会话可发现；9 条 UNKNOWN 台账字节不变；Claude 就绪。
- 未验证：Cursor、Devin、OpenCode 当时未运行（native_catalog_not_ready），C3 及三者显式 approval_mode 回退未测；C2 断线对账仅观察到重启后台账不变。
- AGENTS：删除“正式中继操作一律由 rong 本机 Codex 执行”的规定，保留操作前后核对要求。

## 正式环境审批回退与 Cursor 追加实机验收

2026-12-02 PST，lihe 正式 RA `127.0.0.1:3939`。验收前后 `remote-agent.service` 均为 active、PID `213644`，HTTP 读回 `v566`。验收前复算产品指纹 `4b40e34fb8cd6d781ae7d04f312d9008e4319c163e73ea56c6bc7bd7b1513ed1`。新任务使用 `_shots/v566-accept-20261202/<app>`，每次提交绑定稳定的 `client_request_id`。原始 RA 回执、诊断和会话历史见 [lihe 实机验收证据](/home/lihe/adxr_ws/src/remote-agent/_shots/v566-accept-20261202/receipts.json)。

| 步骤 | task_id | `approval_initialization` 原文 | 实际结果 | 结论 |
| --- | --- | --- | --- | --- |
| 1. Cursor 新会话显式 `ask` | `00c87fd8-0e87-4016-afec-0b05926556d3` | `{"thread_id":"cbeb51a8-b722-448f-8d16-3e6e983bd624","requested":"ask","actual":null,"state":"native_default","reason":"native_approval_mode_unsupported"}` | 新建并完成，原生回复 `RA566_CURSOR_ASK_OK`。首次无匹配项目窗口，任务 `d5c5a792-4a77-4754-9b37-9eec505eaa89` 在预检失败，未创建会话，字段未返回。打开隔离目录的新窗口后提交成功。 | PASS |
| 1. Devin 新会话显式 `ask` | `71ece9fc-5ec0-4f3f-877c-817364512bfb`、`df51e370-0a29-4010-8f15-17d692c8e8bd` | 字段未返回 | 首次及打开隔离项目窗口后均在 `preflight` 以 `native_task_model_unavailable` 结束，未创建会话。隔离窗口受信任，原生读取显示 `hasThread:false`、`picker:false`、`target:null`。 | FAIL |
| 1. OpenCode 新会话显式 `ask` | `9f589f7a-7996-4bbd-87c9-12f9c75fec5e` | `{"thread_id":"ses_dc554a8ccffetHGAnllUThtSge","requested":"ask","actual":null,"state":"native_default","reason":"native_approval_mode_unsupported"}` | 文档脚本启动成功，MCP 发现就绪。会话创建且审批回退符合预期。`prompt_async` 提交后为 `UNKNOWN`，`error=operation_failed`、`note=native_submit_unconfirmed`。按原任务和操作 ID 读回均为 `UNKNOWN`，原生消息列表返回 HTTP 200、`[]`，没有最终标记。 | FAIL |
| 2. Codex backend 新会话显式 `ask` | `14f05a93-c2ed-42fe-9a8d-ee646fed2715` | `{"thread_id":"01a23aab-3c53-7933-9976-46dfbb928050","requested":"ask","actual":"ask","state":"confirmed"}` | 原生确认 `ask`，任务完成并返回 `RA566_CODEX_ASK_OK`。 | PASS |
| 3a. Cursor 原会话长任务，`sleep 30` 后输出 | `a2bcd51c-359f-434f-870a-0e81cf91c755` | 字段未返回 | 取得精确的原生 `RUNNING` 观察，提交至完成约 37 秒，最终回复 `RA566_CURSOR_LONG_OK`。 | PASS |
| 3b. Cursor 运行中追加，`when=queue` | `f1b0b918-9dc8-4b12-b356-28af4278f045` | 字段未返回 | 初次 `QUEUED/session_busy_or_waiting`。长任务结束后约 1.4 秒在原会话发送，沿原任务和操作 ID 取得 `COMPLETED` 与 `RA566_CURSOR_APPEND_OK`。原生历史只有一条对应用户消息，消息 ID `fa7ad065-87c6-4006-8ef4-e568c25e0ded`。 | PASS |

**产品问题与复现**

- Devin 干净项目的 MCP 新任务被模型预检拦截。在 lihe 打开仅指向隔离目录的 Devin 新窗口，用 `submit_task(new_session=true, approval_mode=ask)`，省略可选 `model`。实机操作 `43966dc3-3ad6-49d5-a72f-6a8435edec3c` 返回 `FAILED/native_task_model_unavailable`，未进入审批初始化。Cursor 初次没有匹配项目窗口时返回同一错误，操作 `ae4e60c5-655e-42c2-80e9-05e23ff1a5f4`。Cursor 打开匹配项目窗口后通过。各回执均未出现 `native_task_approval_initialization_blocked`。
- OpenCode 审批回退后未取得提交回执。文档脚本启动服务后，对隔离项目提交仅回复标记的新任务。操作 `0455360a-eebe-4c7f-ba9e-c1ee22f5a0fe` 的边界记录原生消息 ID `msg_23aab573f001752ef69d4f6ad1`，随后为 `UNKNOWN`。原生消息列表为空，提交失败根因尚未确定。保留原 ID，未重发。
- C3 覆盖 `submit_task` 的 `when=queue`。追加操作 `9cf932c9-307a-4973-9bb7-dfb0eecb5643` 与长任务操作 `5a400cdc-ba8c-4268-9895-2d877e7f8934` 均关联步骤 1 的会话 `cbeb51a8-b722-448f-8d16-3e6e983bd624`。`when=now` 未在本轮执行。

**清理。** 本轮 Codex、OpenCode 会话归档成功，操作分别为 `e93076b0-7a09-4a12-8664-1f389660d743`、`7d2279ec-9008-4e3b-b754-298d69375cf2`。Cursor MCP 未提供归档动作，已关闭本轮 Cursor 与 Devin 隔离窗口并读回原窗口仍在。QA 终端已关闭。按文档启动的 OpenCode 服务仍运行。本轮未修改产品源码、停止或重启 3939、提交或推送。

## v566 实机问题修复（2026-12-03 UTC）

- **Cursor / Devin 新建任务。** `67c1792` 恢复 v538 的原生默认回退。调用方省略 `model`、`effort` 且选择器无法确认时，仍用原生默认创建并提交，创建回执带 `native_creation.model_unconfirmed: true`。显式指定的设置仍经原生校验。保留项目、窗口、忙碌及草稿检查。回归覆盖两个软件的新窗口、审批回退、原生完成及显式模型或 effort 无法核对时的拒绝。
- **OpenCode 原生失败。** v566 与 v538 的普通消息请求都发送 `model: { providerID, modelID }`。上一轮省略的是 MCP 的模型参数，RA 仍解析模型并组装原生请求。正式 OpenCode 1.15.5 数据库的 `session_message` 现有 `seq INTEGER NOT NULL`，而同版本的干净临时库没有该列。在隔离实例里，显式模型和服务端默认都能保存原生用户消息。仅为临时库添加该列后，两种 `prompt_async` 请求均返回 HTTP 204，随后原生日志报 `SQLITE_CONSTRAINT_NOTNULL`，原生历史均无用户消息，与正式验收中的表现一致。具体请求格式沿用 v538。正式 OpenCode 数据库和服务保持原状。证据见 [正式原生日志](/home/lihe/.local/share/opencode/log/2026-12-03T065013.log:395) 和 [隔离实例对照输出](/home/lihe/atest/ra-repair/_shots/v566-post-acceptance/opencode-1.15.5-sqlite.txt)。
- **OpenCode 回执。** 同一原生会话的 `session.error` 能关联到当前已记录的 `prompt_async` 尝试，且成功读取原生历史确认无对应用户消息时，沿原任务和操作 ID 记为 `FAILED`。错误码为 `native_opencode_submission_failed`，`native_error` 保留原生错误详情。迟到的证据可通过原任务 ID 读回。错误归属或消息历史未确认时保持 `UNKNOWN`，原生用户消息已出现时沿消息 ID 正常核对。回归覆盖即时失败、迟到失败、错会话、错消息、历史不可用和真实用户消息已出现的情况。
- **验证。** `npm run test:regression` 203 通过、0 失败。`node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell` 全部通过。`git diff --check` 通过。修复只落在 `repair/v566`，正式 RA 3939 未操作。本轮做了隔离 OpenCode 1.15.5 实测和离线回归，修复后的正式 MCP/桌面链路待实机验收。

## 正式更新到 60f1576 与复测（2026-12-02 23:35 PST）

- 更新：增量补丁 `v566-to-v566b.patch`（回滚 `v566b-to-v566-rollback.patch`），由 `~/tmp/cl/switch-v566b.sh` 自动回滚流程执行。指纹 `4b40e34f…` → `87193345…`，PID 213644 → 277528，确认保留。
- Devin 新建任务、显式 ask、不传 model：任务 `1679c60c-7500-43dd-b38a-c2d849197050` 创建并完成，输出 `RA566B_DEVIN_ASK_OK`，approval_initialization native_default / actual=null。PASS。注：用的是已打开的 native-final-devin 窗口（模型可读），model_unconfirmed 路径仅有回归覆盖；新开的隔离 Devin 窗口未被识别为可创建（native_creation_window_missing_or_ambiguous），疑为工作区信任弹窗。
- OpenCode：任务 `51f51195-88d0-46b4-a03e-1810da5e849c` 直接 FAILED/native_opencode_submission_failed，native_error 为 `NOT NULL constraint failed: session_message.seq`。PASS（RA 行为）。根因是本机 OpenCode 数据库结构与已装 1.15.5 不匹配，需升级 OpenCode 或修复其数据库。
- 中继重启会带走从中继终端启动的 opencode serve；本次已用 setsid 重新启动。
