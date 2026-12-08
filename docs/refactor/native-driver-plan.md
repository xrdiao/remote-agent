# RA 软件接入整理方案：每个软件一个原生驱动

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](core-unify.md) 与 [驱动接入](adding-an-app.md)。

状态：方案（2026-12-03）。适用分支 `repair/v566`，工作树 `~/atest/ra-repair`。正式 3939 当前运行 v566（指纹 `87193345…`）。

## 1. 为什么要整理

565 重构的目标是用统一的方式管理各个软件。v566 已经有了骨架：

- `server/agents/definitions.mjs` 静态声明每个软件的能力、传输方式和 Fusion 路由。
- `server/agents/registry.mjs` 为每个软件登记三个"面"：界面适配器（`server/apps/*.mjs`，PWA 用）、任务适配器（`server/integrations/ra-mcp/task-adapters/*.mjs`，MCP 用，有 18 个必需操作和 22 个账本钩子的正式契约）、Fusion 提供方（`server/fusion/providers/*`）。

但实际与软件交互的代码基本没有迁入骨架：

| 指标 | v538 | v566 |
| --- | --- | --- |
| `server/` 代码行数 | 约 39,800 | 约 53,500（+34%） |
| 软件专属分支（`app === 'cursor'` 这类） | 703 处，61 个文件 | 698 处，74 个文件 |

专属分支最集中的文件：`page/session-actions.js` 126、`agent/projects.mjs` 57、`overview.mjs` 45、`agent/chat.mjs` 33、`native-windows.mjs` 26、`session/navigation.mjs` 25、`fusion/agent.mjs` 25、`agent/menus.mjs` 22、`page/menus.js` 21、`integrations/ra-mcp/legacy-native-apps.mjs` 20。

具体问题：

1. **任务适配器多数是外壳。** Codex 适配器 148 行，靠 `task-adapters/legacy.mjs` 的 `protectDesktopTaskAdapter` 重新分类旧错误后转发。真正的逻辑在 `legacy-native-apps.mjs`（905 行）、`native-task-adapter.mjs`、`codex/task-transport.mjs`、`codex/task-native.mjs`，最终落到注入脚本 `page/session-actions.js`。
2. **同一个动作按入口重复实现。** OpenCode 发送消息有 4 份：PWA `apps/opencode.mjs`、MCP `task-adapters/opencode.mjs`、Fusion `fusion/opencode.mjs`、跨机 `peer/native-agent.mjs`。Cursor、Devin 的 PWA 走 `apps/*.submitPrompt`（模拟输入框提交），MCP 走 `page/session-actions.js` 的 `createDispatch`/`send`，是两套注入路径。
3. **修复只落在一条路径上。** v566 的审批回退、Devin 模型预检、OpenCode 失败判定都只修在 MCP 路径，PWA 和 Fusion 的同类逻辑没有一起变。这是"同一功能这里好、那里坏"的根源。
4. **做得对的地方。** Claude 只有 `claude/state.mjs` 一个 SDK 发送点；Codex 的 `turn/start`、`turn/steer` 集中在 `codex/state.mjs`。这两处是整理的样板。

本节数字来自 2026-12-03 的静态统计（`scripts/` 中将新增的统计脚本可复现，见阶段 0）。Fusion 与跨机路径只读到入口，阶段 0 的调用清单会逐项核实。

## 2. 目标结构

```
definitions.mjs（静态声明：能力、传输、地址规则）
        │
registry.mjs（每个软件绑定一个驱动）
        │
┌───────┴────────── 原生驱动 server/drivers/<app>/ ──────────────┐
│ 该软件唯一的原生 I/O 所在：发现、会话、发送、控制、设置、事件      │
│ 注入脚本、App Server/SDK/HTTP 客户端、回执证明都在这里             │
└───────┬──────────────┬──────────────┬──────────────┬─────────┘
        │              │              │              │
  PWA 会话/输入框   MCP 任务账本     Fusion 提供方     跨机 peer
 （server/agent、  （ra-mcp/tasks、 （fusion/*）      （peer/*）
  session、page UI） task-dispatch）
        │              │              │              │
        └──── 共享策略：审批初始化、容量、UNKNOWN 处理、回执分类 ────┘
```

规则：

- **驱动是唯一与软件交互的地方。** 入口层（PWA、MCP、Fusion、peer）只调用驱动，不直接调用注入脚本、App Server、SDK 或 HTTP。
- **入口层不写软件专属分支。** 差异通过 `definitions.mjs` 的能力声明和驱动返回值表达。允许的例外只有 `definitions.mjs`、`registry.mjs` 和驱动目录本身。
- **一个动作一份实现。** 每个软件的"发送"只有一处，PWA、MCP、Fusion、peer 共用；"取消""审批""设置"同理。
- **共享策略只写一次。** 新建任务审批初始化（`agent/new-task-approval.mjs`）、调度容量（`agent/dispatch-capacity.mjs`）、回执分类和 UNKNOWN 规则放在入口与驱动之间的共享层，不在各入口里各写一份。
- **行为基准不变。** 以 v538 行为为准，叠加 v566 已验证的修复（v566-review A/B/C 和实机修复）。整理是搬家，不是改功能；搬家时发现的行为分歧记录下来，按 v538 优先单独提交。

### 2.1 驱动契约

在现有 `task-adapter.mjs` 契约基础上收敛，不另起一套。一个驱动导出：

| 分组 | 操作 | 说明 |
| --- | --- | --- |
| 运行时 | `probe()`、`discover()` | 是否在运行、有哪些窗口/服务、能力实际可用性 |
| 会话 | `listSessions()`、`readSession()`、`readHistory()`、`createSession()`、`manageSession()` | 列表、读取、历史分页、新建、改名/归档 |
| 发送 | `send({ mode: 'start' \| 'steer' \| 'queue' })`、`readQueue()`、`queueAction()` | 一个入口覆盖新回合、插话、排队 |
| 控制 | `cancel()`、`approve()`、`answerQuestion()` | 按原生请求 ID 精确操作 |
| 设置 | `readSettings()`、`updateSettings()` | 模型、effort、fast、权限 |
| 文件 | `fileMentions()`、附件上传 | 有能力的软件才实现 |
| 事件 | `subscribe()` | 原生状态变化、完成、审批、提问 |

返回值统一为回执：`{ outcome: 'submitted' | 'not_submitted' | 'unknown', binding, ids: { nativeRequestId, nativeMessageId, nativeTurnId, nativeQueueId }, proof, reason }`。错误用现有 `TaskAdapterError` 的五种 kind。账本钩子（`ledger.*`）留在驱动里，由 MCP 任务账本调用。

PWA 需要的"界面"行为（输入框草稿、菜单、页面注入的显示逻辑）属于驱动的 `ui` 子模块，同样放在驱动目录下，入口层只拿能力声明和驱动返回的数据。

### 2.2 目录

```
server/drivers/
  contract.mjs          驱动契约校验（由 task-adapter.mjs 演进）
  shared/               回执、证明、错误分类等共用工具
  opencode/  index.mjs  http.mjs  state.mjs  ...
  claude/    index.mjs  sdk.mjs   state.mjs  ...
  codex/     index.mjs  app-server.mjs  window.mjs  ...
  cursor/    index.mjs  page/*.js  ...
  devin/     index.mjs  page/*.js  ...
```

`server/page/session-actions.js` 这类跨软件注入脚本按软件拆进 `drivers/<app>/page/`，公共的 CDP 辅助函数放 `drivers/shared/page/`。

## 3. 衡量标准

阶段 0 新增 `scripts/arch-metrics.mjs`，输出并可在 CI/check 中校验：

1. 每个软件每个动作的实现数（发送、取消、审批、设置）。目标：每项 1。
2. 驱动目录之外的软件专属分支数。目标：只剩 `definitions.mjs`、`registry.mjs` 和白名单里有理由的少数几处。
3. 入口层对软件原生模块的直接导入数。目标：0。

每个阶段结束时记录这三个数字，只允许下降。`node scripts/check.mjs` 增加 `arch` 项，数字回升时报错。

## 4. 分阶段

每个阶段都要满足：

- 每一步一个提交，提交说明写清搬了什么、删了什么。
- `npm run test:regression` 和 `node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch` 全过；搬迁前先为该软件的每个入口补齐回归用例，搬完后用例不改断言。
- 阶段末生成增量补丁和回滚补丁，按 AGENTS"正式中继操作"上线（独立单元执行、自动回滚、确认期限），然后对该软件做实机验收：PWA、MCP、Fusion 各走一遍新建、发送、插话/排队、取消、审批、设置、历史。
- 更新 `docs/refactor/native-driver-progress.md`：本阶段指标、实机结果、遗留问题。

| 阶段 | 内容 | 完成条件 |
| --- | --- | --- |
| 0 | 调用清单 + 指标脚本 + 驱动契约草案 + 各入口回归补齐 | `docs/refactor/native-call-matrix.md` 列出每个软件 × 每个动作 × 每个入口的实际调用点；`arch` 检查上线并记录基线；契约评审通过 |
| 1 | OpenCode 驱动 | OpenCode 发送等动作各 1 份实现；PWA/MCP/Fusion/peer 全部改调驱动；`apps/opencode.mjs`、`task-adapters/opencode.mjs`、`fusion/opencode.mjs`、peer 中的重复代码删除 |
| 2 | Claude 驱动 | 以 `claude/state.mjs` 为核心收拢 `apps/claude.mjs`、`task-adapters/claude.mjs`、`fusion/providers/claude.mjs` |
| 3 | Codex 驱动（后台 + 窗口两个传输） | `codex/state.mjs`、`task-transport.mjs`、`task-native.mjs`、`apps/codex.mjs` 及 `legacy-native-apps.mjs` 的 Codex 部分并入驱动；`task-adapters/legacy.mjs` 的错误重分类不再需要 |
| 4 | Cursor、Devin 驱动 | `page/session-actions.js` 等注入脚本按软件拆分；PWA 输入框提交与 MCP 派发合成同一条发送路径；`legacy-native-apps.mjs`、`native-task-adapter.mjs` 删除 |
| 5 | 入口层清理 | `overview.mjs`、`agent/projects.mjs`、`agent/chat.mjs`、`agent/menus.mjs`、`session/navigation.mjs`、`native-windows.mjs` 等改为调用驱动和能力声明；驱动外专属分支降到白名单；文档与 AGENTS 更新 |

顺序理由：OpenCode 最简单、重复最明显，用来验证契约；Claude 和 Codex 已有单点发送，主要是收拢；Cursor、Devin 依赖页面注入，风险最大，放在契约稳定之后。

## 5. 风险与对策

- **行为漂移。** 搬迁前先补回归用例锁住各入口现有行为；用例断言不随搬迁修改。确有分歧时单独提交并写明以 v538 为准的理由。
- **注入脚本拆分影响 page-exports。** 拆分时保持导出名和协议不变，`page-exports`、`protocol` 检查必须通过；拆分与行为修改不放在同一提交。
- **正式环境中断。** 每阶段独立上线，带自动回滚；在途任务存在时不切换。
- **范围膨胀。** 本方案只整理软件接入。PWA 前端、Hub、手机端等不在范围内，除非为删除重复代码必须调整调用方。

## 6. 各阶段 prompt

以下 prompt 发给 Codex（建议 GPT-6.2-Sol，high），工作目录 `~/atest/ra-repair`。每个阶段完成并通过验收后再发下一个。

### 阶段 0：调用清单、指标与契约

```
在 lihe 的 ~/atest/ra-repair（分支 repair/v566）执行 docs/refactor/native-driver-plan.md 的阶段 0。不动正式 3939 和 ~/adxr_ws/src/remote-agent，不 push；每一步单独提交。

1. 调用清单：写 docs/refactor/native-call-matrix.md。对 codex、claude、opencode、cursor、devin，逐个动作（发现、列会话、读会话/历史、新建、发送 start/steer/queue、取消、审批、提问、读写设置、改名/归档、文件引用、事件订阅）列出 PWA、MCP、Fusion、peer 四个入口各自的实际调用链（文件:行号 → 最终原生调用）。标出重复实现、只在某个入口存在的修复、以及与 v538（~/atest/ra-v538）的行为差异。只记录事实，不改代码。
2. 指标：新增 scripts/arch-metrics.mjs，输出方案第 3 节的三个指标（每软件每动作实现数、驱动目录外的软件专属分支数及分布、入口层对软件原生模块的直接导入数），支持 --json。在 scripts/check.mjs 增加 arch 项：读取 docs/refactor/arch-baseline.json，任何指标高于基线即失败。生成并提交当前基线。
3. 契约：在 server/drivers/contract.mjs 写驱动契约校验，从 server/integrations/ra-mcp/task-adapter.mjs 演进（保留 TaskAdapterError、evidence、taskBinding，补充方案 2.1 的分组）。只写契约和单元测试，不迁移任何软件。
4. 回归补齐：对照调用清单，为每个软件在每个入口上的发送、取消、审批、设置补齐缺失的回归用例（放 test/regression/，沿用现有夹具风格），锁住当前行为。
5. 跑 npm run test:regression 和 node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch。新建 docs/refactor/native-driver-progress.md，记录基线指标和本阶段结果。

完成后回复：调用清单的主要发现（重复实现、单路径修复、与 v538 的差异）、基线指标、契约要点、新增用例数和测试结果。
```

### 阶段 1：OpenCode 驱动

```
在 ~/atest/ra-repair（repair/v566）执行 docs/refactor/native-driver-plan.md 的阶段 1：OpenCode 驱动。先读 docs/refactor/native-call-matrix.md 的 OpenCode 部分和 native-driver-progress.md。不动正式 3939，不 push；每一步单独提交。

1. 新建 server/drivers/opencode/，实现驱动契约。原生 HTTP/SSE 客户端与状态以 server/opencode/state.mjs 为基础迁入；发送、取消、审批、提问、设置、会话管理各保留一份实现，取当前最完整、已验证的版本（MCP 路径含 v566 的审批回退和原生失败判定），与其他入口的差异按 v538 优先处理并记录。
2. 把 PWA（server/apps/opencode.mjs 及其调用方）、MCP（task-adapters/opencode.mjs）、Fusion（server/fusion/opencode.mjs）、peer（server/peer/native-agent.mjs 的 OpenCode 部分）全部改为调用驱动，删除重复实现。registry.mjs 中 OpenCode 的三个面改为由驱动提供。
3. 回归用例断言不改；新增驱动契约测试。跑 npm run test:regression 和 node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch，arch 指标中 OpenCode 各动作实现数必须为 1。
4. 更新 native-driver-progress.md（指标前后对比、删除的文件和行数、行为差异处理）。

完成后回复：迁移和删除清单、指标变化、行为差异及处理、测试结果。上线和实机验收由主控另行执行。
```

### 阶段 2：Claude 驱动

```
在 ~/atest/ra-repair（repair/v566）执行 docs/refactor/native-driver-plan.md 的阶段 2：Claude 驱动。先读调用清单的 Claude 部分和 native-driver-progress.md，沿用阶段 1 的做法。不动正式 3939，不 push；每一步单独提交。

1. 新建 server/drivers/claude/，以 server/claude/state.mjs（唯一 SDK 发送点）为核心，收拢 server/apps/claude.mjs、server/integrations/ra-mcp/task-adapters/claude.mjs、server/fusion/providers/claude.mjs、server/claude/file-mentions.mjs 中的会话、发送、审批、提问、设置、文件引用、Goal 读写逻辑。
2. 所有入口改为调用驱动，删除重复实现。保持 Claude 与其他软件已对齐的功能（@ 文件引用、模型/审批菜单、历史图片与工具、改名/斜杠命令）不退化；无原生接口的功能（Goal 暂停/恢复）在能力声明中明确为不支持。
3. 回归与 check（含 arch）全过，Claude 各动作实现数为 1。更新 native-driver-progress.md。

完成后回复：迁移和删除清单、指标变化、行为差异及处理、测试结果。
```

### 阶段 3：Codex 驱动

```
在 ~/atest/ra-repair（repair/v566）执行 docs/refactor/native-driver-plan.md 的阶段 3：Codex 驱动。先读调用清单的 Codex 部分和 native-driver-progress.md。不动正式 3939，不 push；每一步单独提交。

1. 新建 server/drivers/codex/，包含两个传输：app-server（后台，来自 server/codex/state.mjs、task-native.mjs、task-transport.mjs、task-ledger.mjs）和 window（VS Code 侧栏/桌面窗口，来自 server/apps/codex.mjs、server/apps/codex/、server/windows.mjs 的 Codex 部分、page/codex.js 及 page/session-actions.js 中的 Codex 分支）。turn/start、turn/steer、thread/queue/add 只保留一处调用。
2. 保留 v566 已验证的行为：续写只核对会话 ID 与项目、并行写入由 App Server 拒绝；多窗口持有时优先所选窗口；后台发送不因桌面连接拒绝；新建默认 approve_for_me 并原生确认；未列出的会话可按 ID 打开。
3. legacy-native-apps.mjs 中 Codex 相关部分并入驱动，task-adapters/legacy.mjs 的错误重分类改为驱动直接抛出 TaskAdapterError 后删除。PWA、MCP、Fusion（providers/codex-backend.mjs 与 window 提供方）、peer 改调驱动。
4. 回归与 check（含 arch）全过，Codex 各动作实现数为 1。更新 native-driver-progress.md。

完成后回复：迁移和删除清单、指标变化、行为差异及处理、测试结果，以及 window 传输中仍需实机诊断的点（例如侧栏 WebView 定位）。
```

### 阶段 4：Cursor、Devin 驱动

```
在 ~/atest/ra-repair（repair/v566）执行 docs/refactor/native-driver-plan.md 的阶段 4：Cursor 与 Devin 驱动。先读调用清单的 Cursor、Devin 部分和 native-driver-progress.md。不动正式 3939，不 push；每一步单独提交，注入脚本拆分与行为修改不放在同一提交。

1. 拆分注入脚本：把 server/page/session-actions.js、page/devin.js、page/menus.js、page/agents.js、page/chat-*.js 等文件中的 Cursor、Devin 逻辑按软件拆到 server/drivers/cursor/page/、server/drivers/devin/page/，公共 CDP 辅助放 server/drivers/shared/page/。保持 page-exports 和协议不变。
2. 新建两个驱动，PWA 输入框提交（apps/cursor.mjs、apps/devin.mjs 的 typeDraft/submitPrompt）与 MCP 派发（createDispatch/send）合成同一条发送路径，覆盖 start、steer（含 Cursor 入队再提升为插话）、queue。保留 v566 修复：显式 approval_mode 无法确认时按原生默认继续创建；未指定模型时读不到选择器也照常创建并标记 model_unconfirmed；项目/窗口歧义、忙碌、草稿检查保留。
3. 删除 server/integrations/ra-mcp/legacy-native-apps.mjs、native-task-adapter.mjs 及不再使用的 legacy 模块。Fusion window 提供方和 peer 改调驱动。
4. 回归与 check（含 arch）全过，Cursor、Devin 各动作实现数为 1。更新 native-driver-progress.md。

完成后回复：拆分与删除清单、指标变化、行为差异及处理、测试结果、需要实机确认的注入点。
```

### 阶段 5：入口层清理

```
在 ~/atest/ra-repair（repair/v566）执行 docs/refactor/native-driver-plan.md 的阶段 5：入口层清理。先读 native-driver-progress.md 和最新 arch 指标。不动正式 3939，不 push；每一步单独提交。

1. 逐个清理驱动外仍有软件专属分支的文件（以 arch 指标为准，重点 overview.mjs、agent/projects.mjs、agent/chat.mjs、agent/menus.mjs、session/navigation.mjs、native-windows.mjs、fusion/agent.mjs、fusion/controller.mjs、routes.mjs）：差异改由 definitions.mjs 能力声明或驱动返回值表达。确实无法消除的分支加入 arch 白名单并写明理由。
2. 删除已无调用方的模块和导出，合并只剩一个调用方的薄封装。
3. 更新 docs/integrations/ra-mcp.md、README 中的架构说明；把方案第 2 节的规则写成"新增软件接入指南"（docs/refactor/adding-an-app.md）。
4. 回归与 check（含 arch）全过；arch 基线更新为最终值并提交。更新 native-driver-progress.md 的总结：各阶段指标、代码行数变化、遗留问题。

完成后回复：最终指标与基线对比、删除的模块、白名单清单及理由、测试结果。
```

### 每阶段上线与实机验收（主控执行）

```
在 lihe 上线 repair/v566 的阶段 <N> 成果并做实机验收：
1. 从上次上线的提交生成增量补丁与回滚补丁（排除 docs），在正式目录 git apply --check 通过。
2. 按 AGENTS"正式中继操作"：确认无 RUNNING/WAITING/ACKNOWLEDGED 在途任务，用独立 systemd 单元执行切换脚本（核对指纹 → 应用 → check → 重启 → 版本与稳定性检查 → 等待确认，超时自动回滚）。
3. 对本阶段涉及的软件，分别从 PWA、MCP、Fusion 各走一遍：新建、发送、插话或排队、取消、审批、设置读写、历史读取；用隔离项目 _shots/<阶段>-accept/<app>，稳定 client_request_id，UNKNOWN 沿原 ID 对账。
4. 全部通过才写确认文件保留；任一核心项失败则回滚并记录。结果写入 native-driver-progress.md 和 HANDOFF。
```
