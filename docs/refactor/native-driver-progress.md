# 原生驱动整理进度

## 阶段 0 · 2026-12-03

已完成静态调用清单、架构检查、驱动契约草案和入口离线回归。工作树为 `repair/v566`，产品行为基于 `8885b4e`。正式环境验收沿用 `docs/repair/v566-review.md` 的既有记录。本阶段未修改生产入口逻辑，未部署或实机验收。

| 提交 | 结果 |
| --- | --- |
| `f643c47` | [调用清单](native-call-matrix.md)，覆盖五个软件、四个入口及 v538 源码对照 |
| `ee91075` | [架构基线](arch-baseline.json)、统计脚本、`check --only arch` 与两项指标测试 |
| `99095e2` | 驱动契约草案与六项单测 |
| `3c55348` | 补齐 25 项各入口离线回归 |
| 本次文档提交 | 阶段结果、覆盖证据与调用清单复核补记 |

### 基线

| 软件 | 发送 | 取消 | 审批 | 设置 | 驱动外分支 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Codex | 3 | 4 | 3 | 10 | 336 |
| Claude | 1 | 1 | 1 | 1 | 10 |
| OpenCode | 4 | 4 | 5 | 3 | 43 |
| Cursor | 1 | 1 | 3 | 3 | 183 |
| Devin | 2 | 4 | 2 | 7 | 203 |

驱动外专属分支共 **775** 处，分布在 **74** 个文件。主要分布为 `server/page/session-actions.js` 126、`server/agent/projects.mjs` 57、`server/overview.mjs` 51、`server/agent/chat.mjs` 39、`server/native-windows.mjs` 与 `server/session/navigation.mjs` 各 32。入口直连原生模块 **132** 条，PWA 84、MCP 33、Fusion 13、peer 2。同一脚本扫描 v538 得到 789 处分支（60 个文件）和 85 条直接导入。阶段方案初稿中的 703/698 是早期统计值。

运行 `node scripts/arch-metrics.mjs --json` 可查实现坐标、分文件分支及导入明细。`arch` 对 20 个软件/动作计数、分支总数与每软件分支数、直接导入总数与每入口导入数分别应用上限。分文件分布用于定位变化。统计按已知原生调用签名及实际提交控件统计实施点，共用底层操作只计一次。设置包含下一轮生效的写入策略，OpenCode 的第五处审批是独立自动审批。脚本扫描 `server/` 的源码，分支匹配软件 ID 比较、`case` 和纯软件列表的 `includes`，同一列表为每个涉及的软件记一处。原生直接导入覆盖软件底层目录、注入/窗口模块、Claude SDK 与驱动内部模块的静态路径。计算生成的路径和新增的原生 API 签名需要补充统计规则。

### 契约

`server/drivers/contract.mjs` 校验运行时、会话、发送、控制、设置、文件及事件分组。发送接受 `start`、`steer`、`queue`。原生队列读/写成对声明，文件引用和附件上传按声明获得，`ui` 和 `ledger` 可选。契约复用 `TaskAdapterError`、`evidence` 和 `taskBinding`，保留五类错误和账本提交依赖。回执校验覆盖 `submitted`、`not_submitted`、`unknown`、原生 ID、binding 及证明归属。现有注册表仍使用原适配器，草案经单元测试验证，待后续阶段评审及接入。

### 入口回归

下表列出当前发送、取消、审批、设置四项的离线证据。带有桌面窗口的入口使用模拟 CDP 注入端点，后台使用模拟 App Server、SDK 或 OpenCode HTTP。peer 用例从工作区鉴权之后的原生动作分发开始，使用原生 HTTP 夹具。

| 软件 | PWA | MCP | Fusion | peer |
| --- | --- | --- | --- | --- |
| Codex | `account-display` 后台发送、设置、精确停止及请求回复；`composer-binding` 的窗口提交 | `codex-contract` 任务发送、插话、取消、审批、模型读写 | `account-display` App Server 四项；`native-window-entries` 窗口四项；`fusion-provider` attempt 归属 | 签名工作区原生任务入口无该软件 |
| Claude | `claude-nuc-offline` SDK 发送、取消、审批、菜单 | `claude-facade` UUID 发送、取消、审批、下轮设置 | `claude-parity` Worker 发送和精确结果；`claude-facade` 发送设置、审批和停止 | 签名工作区原生任务入口无该软件 |
| OpenCode | `opencode-compat` 发送 variant、审批、取消及设置读回 | `opencode-compat` 四项，含 UNKNOWN 与明确失败 | `fusion-provider` Worker 回执；`opencode-compat` 发送设置、审批和取消 | `peer-native-entry` 发送、取消、审批去重和默认模型核对；模型写入接口不存在 |
| Cursor | `native-window-entries` 四项，含会话切换和原生消息 ID | `cursor-compact` 四项，含原生排队和插话 | `native-window-entries` 窗口 provider 四项 | 签名工作区原生任务入口无该软件 |
| Devin | `native-window-entries` 四项，含原生消息 ID 与菜单读回 | `devin-compact` 四项，含当前 ACP 配置和读回 | `native-window-entries` 窗口 provider 四项 | 签名工作区原生任务入口无该软件 |

### 验证

- `npm run test:regression` 通过 **236** 项，失败 **0**。比阶段前增加 33 项，其中指标 2、契约 6、入口 25。
- `node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch` 全部通过。
- 在临时目录加一条原生发送、一处软件分支和一条直连导入，`check --only arch` 对对应的五个限值报增长并以状态 1 退出。
- Git 源码指纹为 `b04c9588ea222c0d1b541b145ef4a2a20f6bd63752556f299d093cc4cc0ff665`，QA 脚本指纹为 `cacdc6a703332aef31453d545b6cd2fcd8e9c54e5571e82b50c3dec909f78523`。本地提交，未推送。

## 阶段 1 · OpenCode 驱动 · 2026-12-03

OpenCode 的 HTTP/SSE、会话与设置状态迁入 `server/drivers/opencode/`。注册表从驱动取得 PWA、MCP 与 Fusion 三个面，peer 通过同一驱动执行原生动作。原生 HTTP 已收敛为一套发送、取消和审批/提问写入。工作台、任务账本与 peer job 仍各自核对所属的 session、message 和 request。

### 迁移与删减

| 原路径 | 驱动内路径 | 行数 |
| --- | --- | --- |
| `server/apps/opencode.mjs` | `ui.mjs` | 519 → 500 |
| `server/integrations/ra-mcp/task-adapters/opencode.mjs` | `task.mjs` | 464 → 462 |
| `server/fusion/opencode.mjs` | `fusion.mjs` | 159 → 162 |
| `server/opencode/*.mjs` | 客户端、状态、启动、附件、会话管理与任务读回共 11 个模块 | 原 1,162 行随模块迁移，移除旧路径和过渡导出 |
| `server/peer/native-agent.mjs` | 保留工作区授权和 job 账本，改调驱动入口 | 373 → 368 |

`native-operations.mjs` 集中构造发送、取消、审批和提问的原生请求，`driver.mjs` 提供契约与回执。设置持久选择共用同一写入口。原生目录查询和恢复、概览预览、ChatGPT 绑定会话也走驱动。Office 文档文本提取迁入 `lib/document-text.mjs`，与预览 worker 共用。按 Git 改名前后匹配，`server/` 和 `lib/` 合计新增 498 行、删除 314 行，净增 184 行，包含驱动契约、入口边界及回执适配。

### 行为对照

- 普通消息、原生命令与 `/compact` 沿用 v538 的请求格式。PWA 与 MCP 使用已选模型，Fusion 使用 attempt 设置，peer 仍按目标原生配置核对显式模型。peer 省略模型时原生请求也省略模型。原生 HTTP 成功仅证明请求返回，发送结果仍由各自的原生用户消息或 job 协议判定。
- MCP 继续沿用 v566 的 `native_default` 审批初始化、发送前持久化原请求 ID、同会话 `session.error` 与无用户消息的失败归因。无法确认的结果继续留在原 ID 对账。PWA 摘要、Fusion attempt 与 peer job 保留原有回执规则。
- OpenCode 的 PWA 自动审批及手动审批共用原生回复调用。PWA 菜单按现有标签选择，MCP 设置按已公布的候选读回。Fusion 和 peer 都通过驱动写任务权限规则，peer 继续核对已授权目录、范围和请求身份，保留原有防重逻辑。
- 取消使用同一个原生 `/abort`。MCP 保留精确任务/轮次验证和后续终态读回。PWA 维持 204 或布尔真值回执。Fusion 和 peer 保留原协议的传输确认。
- PWA、MCP 与 Fusion 的会话归档沿用本地投影和原生更新。peer 仍按 job 关闭原生会话，并保持工作区级状态范围。

### 指标

| 指标 | 阶段 0 | 阶段 1 |
| --- | ---: | ---: |
| OpenCode 发送实现 | 4 | 1 |
| OpenCode 取消实现 | 4 | 1 |
| OpenCode 审批实现 | 5 | 1 |
| OpenCode 设置实现 | 3 | 1 |
| 全部驱动外软件专属分支 | 775 | 774 |
| OpenCode 驱动外专属分支 | 43 | 42 |
| 驱动外专属分支涉及文件 | 74 | 73 |
| 全部入口直接导入原生模块 | 132 | 111 |
| PWA / MCP / Fusion / peer 直接导入 | 84 / 33 / 13 / 2 | 75 / 24 / 11 / 1 |

驱动外剩余分支按后续阶段清理。架构上限已按实测收紧。临时目录中的第二个 OpenCode 取消调用使 `arch` 以失败退出，报告 `1 → 2`。

### 验证

- 新增 6 项驱动契约测试，覆盖注册、发送三种请求格式、原生 ID 和 UNKNOWN、审批/提问、取消、设置/会话/事件及 peer HTTP 读取。原回归断言保留，移动夹具导入路径。
- `npm run test:regression` 通过 **242** 项，失败 **0**。`node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch` 全部通过。
- 源码指纹 `918a46f7c2926eb260679e4684756d16c76c9212b2e70c52230f8aac6a07ad1a`。QA 脚本指纹 `91cdc0d50e4ce2b0d029f8f2b7a34d3e7ee7448afb6728e3a35591dfdad8a70b`。
- 本阶段以离线验证交付。正式环境上线和实机验收由主控另行执行。

## 阶段 2 · Claude 驱动 · 2026-12-03

Claude Agent SDK 和原生状态迁入 `server/drivers/claude/`。PWA、MCP、Fusion 由代理注册表接入驱动，概览与服务生命周期使用驱动的公开入口。peer 签名工作区的原生任务入口仍只提供 OpenCode。

### 迁移与删减

`9f44d7e` 迁入核心模块，`9f862c2` 切换入口并移除旧路径。

| 原路径 | 驱动内路径 | 行数 |
| --- | --- | ---: |
| `server/claude/*.mjs` | SDK、状态、队列、会话设置、历史、内容、文件引用等 13 个模块 | 2,080 行迁移，旧路径移除 |
| `server/apps/claude.mjs` | `ui.mjs` | 594 → 588 |
| `server/integrations/ra-mcp/task-adapters/claude.mjs` | `task.mjs` | 464 → 467 |
| `server/fusion/providers/claude.mjs` | `fusion.mjs` | 251 → 257 |

删除 16 个旧路径和迁移期间的过渡导出。`driver.mjs` 实现分组契约，`session-management.mjs` 合并三个入口的原生改名和归档，连同删除操作共用写入保护和 SDK 读回。分叉继续使用已有的原生边界校验与导入实现。Git 按重命名匹配统计，`server/`、`lib/` 共新增 464 行、删除 274 行，净增 190 行，主要来自驱动契约、原生回执和入口接线。

### 行为对照

- v538 没有 Claude 接入，本次以 v566 的既有行为和回归为基准。PWA 普通发送、同会话追加和 RA 下一轮队列保留原有回执。MCP 与 Fusion 保留各自的任务、attempt 和原生 UUID，发送待确认时继续沿用原 ID。Claude 只有在 SDK 消费首条消息时才持久化预留的会话。
- 取消、审批、提问共用驱动操作。MCP 仍核对精确任务、回调和原生轮次，PWA 维持原有会话交互范围，Fusion 仍核对 attempt 所属轮次。审批和提问只有收到原生结果才视为已确认。
- PWA 模型与审批菜单保留受支持的当前轮调整。MCP 会话设置用于下一次提交，Fusion 的模型和思考强度随 attempt 传入 SDK。历史图片、工具投影、@ 文件引用和斜杠命令沿用已有逻辑。
- 会话操作发送后统一读取同一原生会话的结果。缺少读回证据时保留“结果待确认”，PWA 仅在确认后更新资料库。Goal 沿用原生快照和 `/goal` 读取、设置和清除；能力声明中 `goalPause`、`goalResume` 为 `false`。

### 指标

| 指标 | 阶段 1 | 阶段 2 |
| --- | ---: | ---: |
| Claude 发送 / 取消 / 审批 / 设置实现数 | 1 / 1 / 1 / 1 | 1 / 1 / 1 / 1 |
| 全部驱动外软件专属分支 | 774 | 774 |
| Claude 驱动外专属分支 | 10 | 10 |
| 驱动外专属分支涉及文件 | 73 | 73 |
| 全部入口直接导入原生模块 | 111 | 87 |
| PWA / MCP / Fusion / peer 直接导入 | 75 / 24 / 11 / 1 | 62 / 17 / 7 / 1 |

`arch-baseline.json` 将直接导入上限收紧到实测值。Claude 四项实现均位于驱动的 `state.mjs`。

### 验证

- 新增 7 项驱动契约测试，覆盖注册与能力、发送和原 ID 读回、取消/审批/提问、UUID 预留、会话写入与读回、Goal、设置/文件/事件。既有回归断言保留，仅随迁移更新夹具导入路径。
- `npm run test:regression` 通过 **249** 项，失败 **0**。`node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch` 全部通过。
- 源码指纹 `931420fc06b0b3f870b11982ad9c01fbef528991ef55b75b0ce5dfeed3fa7aca`。QA 脚本指纹 `91cdc0d50e4ce2b0d029f8f2b7a34d3e7ee7448afb6728e3a35591dfdad8a70b`。
- 本阶段为离线验证，正式环境上线和实机验收由主控另行执行。

## 阶段 3 · Codex 驱动 · 2026-12-03

App Server 与桌面/VS Code WebView 两种传输迁入 `server/drivers/codex/`。PWA、MCP、Fusion 使用共用的原生发送、取消、审批和设置入口。签名工作区 peer 的 Codex 发现沿用窗口目录，原生任务端点仍仅提供 OpenCode。

### 迁移与删减

| 提交 | 内容 |
| --- | --- |
| `a7d2351` | 建立两种传输目录，迁入 App Server 状态、任务账本、Codex WebView 探测及注入片段 |
| `90bb935` | 明确选用后台传输时保留绑定，将写入竞争交给 App Server，补齐回归 |
| `c9aefa3` | 切换 PWA、MCP、Fusion 及目录入口，删除过渡导出，合并重复原生调用 |
| 本次提交 | 驱动回执测试、架构基线、迁移记录 |

| 原路径或模块 | 驱动内落点与删减 |
| --- | --- |
| `server/codex/*.mjs` | 10 个模块迁入 `app-server/` 和 `task/`，包括连接、会话目录、状态、任务传输和账本 |
| `server/apps/codex.mjs`、`server/apps/codex/*.mjs` | 4 个模块迁入 `ui/`，含型号、权限与账号菜单 |
| `server/windows.mjs` | Codex 发现、会话目录与读取上下文迁入 `window/discovery.mjs`，共享文件从 290 行减至 65 行 |
| `server/page/codex.js` 及 3 个 Codex 聊天片段、`server/page/session-actions.js` 和 `menus.js` | 注入逻辑集中于 `window/page/`，共享 `session-actions.js` 从 2,058 行减至 1,614 行 |
| `legacy-native-apps.mjs` 与 `task-adapters/codex.mjs` | Codex 原生探测、精确后端绑定、任务操作和回执迁入 `task/`，旧共享文件从 905 行减至 783 行 |
| `task-adapters/legacy.mjs` | 旧文件移除，Codex 原生守卫在失败处直接抛 `TaskAdapterError`。Cursor、Devin 沿用原有兼容处理，等待各自的驱动迁移 |
| `server/fusion/providers/codex-backend.mjs` 及窗口提供方 | 两种 Codex provider 由 `fusion/` 提供，通用窗口提供方通过能力配置处理主控工具绑定 |

按 Git 重命名匹配统计，`server/` 与 `lib/` 新增 1,410 行、删除 1,108 行，净增 302 行，包含分组契约、回执与两种传输的入口接线。

### 行为对照

- v538 的 `thread/resume` 续写保留原会话 ID 与项目检查，写入冲突由 App Server 拒绝。v566 的精确插话轮次证据仍有效。MCP 明确选择后台传输时保持原绑定，离线用例核对拒绝时发送次数为零、接受时为一次。
- 窗口发现保留多窗口 owner 排名和所选窗口优先。未出现在目录中的后台会话可按原生 ID 读取，既有授权、项目归属和会话归档检查继续适用。
- 新建后台任务的 `approve_for_me` 默认值及显式 `ask` 保持原生读回，审批初始化继续保护原生 sandbox 和 approval policy。发送超时继续按原任务、轮次和消息 ID 对账。
- 普通提交、插话、排队与容量重试都经同一个 App Server 请求方法发送 `turn/start`、`turn/steer` 或 `thread/queue/add`。窗口中已挂载的 composer 与 Fusion 的直接会话 RPC 仍使用各自的原生参数和回执。取消保留精确 task/turn 核对和有意的队列继续行为。
- Codex 的确定性绑定、接口与权限错误在失败处构造为类型化错误。已有原生 RPC 错误码和未决写入证据继续用于回执和账本。

### 指标

| 指标 | 阶段 2 | 阶段 3 |
| --- | ---: | ---: |
| Codex 发送 / 取消 / 审批 / 设置实现数 | 3 / 4 / 3 / 10 | 1 / 1 / 1 / 1 |
| Codex 驱动外专属分支 | 336 | 235 |
| 全部驱动外软件专属分支 | 774 | 663 |
| 驱动外专属分支涉及文件 | 73 | 64 |
| 全部入口直接导入原生模块 | 87 | 76 |
| PWA / MCP / Fusion / peer 直接导入 | 62 / 17 / 7 / 1 | 56 / 13 / 6 / 1 |

Codex 的每个动作由 `operations.mjs` 的共享入口计数。`arch-metrics --json` 同时列出 App Server、窗口 composer 和窗口 RPC 的原生调用坐标。基线测试在驱动内和外部分别加入一处重复原生中断，验证检查会报告 `1 → 3`。

### 验证及窗口实机诊断

- 新增 7 项离线回归，包括精确后台发送 1 项、驱动契约 5 项、架构 1 项。既有断言保留，随迁移更新夹具路径。
- `npm run test:regression` 通过 **256** 项，失败 **0**。`node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch` 全部通过。
- 侧栏 WebView 定位待实机核对。在多个 VS Code 窗口、侧栏收起或重载时，核对 workbench、`openai.chatgpt` 的 `webviewView`、目标 ID 和 WebSocket 是否仍一一对应，验证 `/json/list` 漏报时 `Target.getTargets` 的回退。核对多窗口同时持有同一会话时的所选窗口排名。
- 窗口写入待实机核对。PWA/MCP 的已挂载 composer 发送，Fusion 的会话 RPC，取消、审批、设置应各自读回同一项目、会话和请求或轮次。还需实测桌面已连接时 App Server 对同会话并发写入的真实返回。
- 源码指纹 `52875f0f432042c368268d56ac1ed5334afef4afe717ab5f61dea253eb4e55c9`。QA 脚本指纹 `84329eecea241b62ba2849644c555775ce99005c06af1655109bd4ada3246e67`。本阶段为离线验证，上线和实机验收由主控另行执行。

## 阶段 4 · Cursor 与 Devin 驱动 · 2026-12-03

Cursor 与 Devin 的页面操作、任务回执和窗口发现由各自驱动提供。PWA、MCP、Fusion 共享原生动作入口，peer 通过驱动发现桌面窗口。签名工作区的原生任务端点继续沿用 OpenCode 的现有范围。

### 拆分与删减

| 提交 | 内容 |
| --- | --- |
| `db03a02` | 单独拆分注入片段，保留 196 个页面导出和消息协议 |
| `3b4b2ce` | 接入两套驱动，统一 composer 提交与回执，复用 Cursor 原生队列提升 |
| `570e1cd` | 切换 MCP、Fusion、peer 发现，移除旧适配路径，收敛取消、审批和设置写入 |
| 本次提交 | 驱动与架构回归、基线上限、PWA 请求 ID 对账、进度记录 |

- Cursor 的会话/队列操作、文件与历史投影、模型菜单及项目选择进入 `server/drivers/cursor/page/`。Devin 的 legacy 与 shared ACP、composer、菜单、历史和请求回调进入 `server/drivers/devin/page/`。原 `server/page/session-actions.js` 的共享调度部分迁入 `server/drivers/shared/page/`，从 1,614 行减至 637 行。公共页面片段继续组合在同一个注入闭包中。
- 删除 `server/integrations/ra-mcp/legacy-native-apps.mjs`、`native-task-adapter.mjs`、旧 Cursor/Devin 适配器与 UI 路径、`legacy-signals.mjs` 和桌面旧错误包装。通用目录、工作区授权、执行前复核和 Codex 仍使用的桌面控制保留在 `drivers/shared/desktop-task-runtime.mjs`、`window-session.mjs` 和同目录的公共模块。Devin 的 ACP 模型写入与读回迁入自身驱动。
- 按 Git 重命名匹配统计，`server/` 与 `lib/` 新增 2,562 行、删除 2,287 行，净增 275 行。

### 行为对照

- MCP 继续通过已绑定的 PWA composer 提交，保留任务 ID、原生队列或消息回执及对账。Fusion 保留无需切换普通会话的窗口提交方式。Devin 的已挂载 composer 和 Fusion 的 ACP 提交共享驱动入口，各自沿用原生参数和证据。
- Cursor PWA 在明确选择运行中插话时，复用 MCP 的入队与提升路径，只提交原消息一次。已提交必须证明队列项与原请求、原轮次和原生消息一致。证据不足时保留原请求与待确认回执。普通排队沿用原生队列。
- Cursor/Devin 新建任务的显式审批模式无法在原生确认时，继续创建，回执保留 `native_default` 和原因。未指定模型或思考强度且无法读取当前模型时继续创建，回执标记 `model_unconfirmed`。显式模型无法核对、项目/窗口歧义、忙碌、提问和草稿保护保持生效。
- Devin 旧版 CLI 沿用原生能力。当前轮次没有原生插话能力时，普通排队和队列立即交付仍可用。取消与审批继续核对 provider、会话、活动轮次或原生请求。

### 指标

| 指标 | 阶段 3 | 阶段 4 |
| --- | ---: | ---: |
| Cursor 发送 / 取消 / 审批 / 设置实现数 | 1 / 1 / 3 / 3 | 1 / 1 / 1 / 1 |
| Devin 发送 / 取消 / 审批 / 设置实现数 | 2 / 4 / 2 / 7 | 1 / 1 / 1 / 1 |
| Cursor 驱动外专属分支 | 178 | 108 |
| Devin 驱动外专属分支 | 198 | 106 |
| 全部驱动外软件专属分支 | 663 | 452 |
| 驱动外专属分支涉及文件 | 64 | 49 |
| 全部入口直接导入原生模块 | 76 | 61 |
| PWA / MCP / Fusion / peer 直接导入 | 56 / 13 / 6 / 1 | 51 / 3 / 6 / 1 |

`arch-metrics --json` 同时记录已归入驱动入口的原生传输调用。绕过共享入口新增 Cursor 发送或 Devin 设置写入的夹具仍会使 `arch` 超出上限。

### 验证及实机待确认

- 新增 5 项回归，覆盖两套驱动注册和发送模式、Cursor PWA 精确插话、插话按钮未确认时的队列保留，以及旁路写入的架构检查。既有断言保留。
- `npm run test:regression` 通过 **261** 项，失败 **0**。`node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch` 全部通过。
- Cursor 需在 Editor 和 Agents 窗口核对项目定位、已挂载 composer 的真实发送回执，以及队列行的 Steer 控件在滚动和 hover 后的渲染状态。核对真实 bubble 和 `chatGenerationUUID` 属于原轮次，且原队列项已消费。
- Devin 需在实际安装的 legacy/shared ACP 窗口分别核对工作区信任、当前 React composer 回调与 `providerId`、模型目录与原生默认回执、排队与取消回执。按原生能力验证 shared ACP 同轮追加及 legacy CLI 队列立即交付。
- 源码指纹 `3196496bfc137dfd07ceb256d349f4de20fccb00be2e0f53f6b39aa1a11b7f33`。QA 脚本指纹 `34e4e5012954edd972c73db74289bf3e95c22478610583455d9c4eddf0457345`。本阶段为离线验证，正式环境实机验收由主控执行。

## 阶段 5 · 入口层清理 · 2026-12-03

入口按能力声明、已绑定的传输和驱动返回值处理概览、项目会话、菜单、聊天、通知与 Fusion 调度。九个重点文件的 293 处可识别软件专属分支全部清理，文件合计减少 732 行。发送、取消、审批和设置的 20 个软件/动作计数均为 1。四个入口沿用已有项目和会话核对、原生回执、权限及队列规则。

| 提交 | 内容 |
| --- | --- |
| `1d7b2ab` | 移交概览、项目、窗口绑定、菜单与 Fusion 原生能力 |
| `573dddb` | 清理其余入口，拆分设置与 Fusion 注入片段，移除兼容转发层 |
| `16c8ee3` | 更新 README、RA MCP 架构和 [新增软件接入指南](adding-an-app.md) |
| 本次提交 | 锁定最终基线、逐行白名单和新回归 |

删除 `server/agent/index.mjs`、`server/fusion/providers.mjs`。`server/apps/compatibility.mjs` 合并到唯一调用方 `server/routes.mjs`。旧 `server/page/fusion-tools.js` 与 `server/page/settings.js` 分拆到 Cursor、Devin、Codex 及共享注入目录。Codex 路由诊断迁入驱动任务目录。删除项目路径和驱动入口中失去调用者的转发导出。

### 各阶段指标

| 阶段 | 动作实现合计 | 驱动外分支 / 文件 | 入口导入 PWA / MCP / Fusion / peer | 回归通过 | 生产代码行数 新增 / 删除 / 净变化 |
| --- | ---: | ---: | --- | ---: | --- |
| 0 · 基线和契约 | 63 | 775 / 74 | 132（84 / 33 / 13 / 2） | 236 | +87 / −0 / +87 |
| 1 · OpenCode | 51 | 774 / 73 | 111（75 / 24 / 11 / 1） | 242 | +498 / −314 / +184 |
| 2 · Claude | 51 | 774 / 73 | 87（62 / 17 / 7 / 1） | 249 | +464 / −274 / +190 |
| 3 · Codex | 35 | 663 / 64 | 76（56 / 13 / 6 / 1） | 256 | +1,410 / −1,108 / +302 |
| 4 · Cursor 与 Devin | 20 | 452 / 49 | 61（51 / 3 / 6 / 1） | 261 | +2,562 / −2,287 / +275 |
| 5 · 入口层 | 20 | 5 / 5 | 42（35 / 2 / 4 / 1） | 263 | +2,523 / −2,099 / +424 |

代码行数取相邻阶段 Git 差异，统计 `server/` 与 `lib/` 并启用重命名识别。相对最初工作点 `8885b4e`，整个阶段净增 1,462 行。剩余 42 条导入都指向共享注入组装、窗口发现或 CDP 窗口连接，仍计入相同指标。公共页面读取与连接协调留在共享层。

最终基线为 Codex 1、Claude 0、OpenCode 2、Cursor 1、Devin 1 处驱动外分支。白名单按路径及实际源码行匹配，每项只允许一处。新增、重复或已失效的记录均使 `arch` 失败。[架构白名单](arch-whitelist.json)

| 白名单文件 | 保留理由 |
| --- | --- |
| `server/chat-images.mjs` | Cursor 工具图片在交付前核对原生生成来源 |
| `server/fusion/control.mjs` | 签名 peer Worker 的派工协议核对 OpenCode 与远端模型格式 |
| `server/fusion/remote-peer.mjs` | 签名模型目录校验 OpenCode、电脑及项目 |
| `server/http/api.mjs` | Devin 固有通知操作校验窗口软件及当前会话 |
| `server/overview-actions.mjs` | Codex 专用概览核对接口校验电脑和入口 ID |

### 验证与遗留

- `npm run test:regression` 通过 **263** 项，失败 **0**。新增 2 项白名单回归，覆盖等量替换、移除后失效及重复分支。已有功能回归断言均保留。
- `node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch` 全部通过。196 个注入导出和既有消息类型检查通过。
- 签名 peer 原生任务范围为 OpenCode。Claude Goal 暂停和恢复依能力声明为不支持。
- 实机待查项目沿用各阶段记录。重点包括 Codex 多窗口与侧栏 WebView 所有权、Cursor 队列提升后的原生 generation 和回执、Devin legacy/shared ACP 窗口的信任和模型读回。本轮为离线验证。
- 源码指纹 `34058926ca97dabe534c1509d3f8c4699aa6e6822a6583f855a53c5c338a948f`。QA 脚本指纹 `0bdcf464768f695133705632801f4a9367662294fd980badec132f148da3e6a9`。

### lihe 正式环境试切换 · 2026-12-03

阶段 5 fb66942 已获上线授权。**BLOCKED，试切换未启动。** 02:48 PST 复核正式 3939 为 active、v566、PID 277528，源码指纹 87193345afe6cb8923321dc5149cba62e96a42ffee584cd3a1d1eb37ea5898db，对应上次上线提交 60f1576。

- 对候选生成正向、回滚补丁，排除 `docs/` 和 Markdown 文档。正向补丁在正式目录通过 `git apply --check`。回滚补丁和正向补丁的反向检查均在应用后的临时副本通过。副本的 624 个产品文件与 `fb66942` 逐文件比对一致。
- 临时副本的 syntax、imports、page-exports、protocol 和 app-shell 通过。以交付目录内的基线和白名单核对副本的 arch，通过 5 处分支与 42 条导入检查。
- 文件与 SHA-256 清单保存在 `/home/lihe/atest/ra-v566-delivery/phase5-preflight.xow2dN`。
- switch-phase5.sh 已通过独立 systemd 单元的只读预检。独立控制端收到 controller-go 后只中断指定 Codex 轮次 01a23b7d-7ccb-7980-b6e8-57fdbd82f0e3。原生事件于 02:45:08 PST 确认 turn_aborted / interrupted，旧会话未恢复。
- 停轮后宿主机完整读回 177 条任务、276 条操作及 5 个 Fusion 分片。RUNNING、WAITING、ACKNOWLEDGED、STARTING、SUBMITTING 和操作 STARTED 均为 0。Fusion 无未结束 attempt 或待执行 effect。Codex App Server 无已加载线程，OpenCode /session/status HTTP 200 且无状态条目。
- PWA 正式入口缺少 cutover.json 和可核验的独立配对登记，Fusion 浏览器入口依赖同一登记。lihe MCP 曾返回配对设备，后续任务和会话调用出现传输错误，Claude、Cursor、Devin 的实况以及 PWA 内存写入读回未完成。五个软件的三入口阶段 5 核心项均为 **BLOCKED**。OpenCode 既往 SQLITE_CONSTRAINT_NOTNULL 仍待真实发送复验。

[独立控制端结果](/home/lihe/atest/ra-v566-delivery/phase5-preflight.xow2dN/controller-result.md) · [状态记录](/home/lihe/atest/ra-v566-delivery/phase5-preflight.xow2dN/controller-status.md)

### lihe 正式上线与实机验收 · 2026-12-03 03:05

- 上线：补丁 `v566b-to-p5.patch`（60f1576→fb66942，排除 Markdown，sha256 1873b230…），回滚 `p5-to-v566b-rollback.patch`（8a253966…）。由独立 systemd 单元执行 `~/tmp/cl/switch-p5.sh`：指纹 87193345… → 34058926…，PID 277528 → 801694，03:08:43 确认保留。切换前无 RUNNING/WAITING/ACKNOWLEDGED 任务。
- MCP 入口 PASS：Codex 后台新建 `8b5b4308-ab3e-45f2-b89a-9897e60aa7cb`（approve_for_me confirmed，输出 P5_CODEX_OK）；Cursor 新建 `c7144938-8f1c-423f-8237-52b8388489f3`（ask→native_default，P5_CURSOR_OK）、同会话长任务 `a2e9bf8a-e170-4a1c-b53f-514e72e84051` + `when=queue` 追加 `55cfac11-a85d-4227-8c9a-a89a31f64f68`（QUEUED→空闲后发送→P5_CURSOR_APPEND_OK）；Devin 新建 `7a5707ae-55ab-4ac7-885c-73d23ef4b857`（ask→native_default，P5_DEVIN_OK）。
- FAIL（既有问题，非本次整理引入：`drivers/claude/protocol.mjs` 与 60f1576 的 `claude/protocol.mjs` 判定逻辑相同）：Claude 新建 `250e3737-9772-43a9-a2b4-6221aea4337a`，lihe 未登录，原生回复 "Not logged in · Please run /login" 后任务持续 RUNNING，cancel_task 返回 cannot_prove_active_native_turn_for_cancel。
- BLOCKED：OpenCode（`opencode serve` 未运行，数据库问题未修）；PWA 与 Fusion 入口未测。

### 补充实机验收 · 2026-12-03 03:25–03:35

- lihe 停止 Claude 验收（用户决定：lihe 不登录 Claude，Claude 只在 NUC 验收）。卡住的任务 `250e3737-…` 终止其 Claude 子进程后转为 UNKNOWN（`claude_stream_closed_without_exact_result`）。
- `repair/v566` 经用户授权推送到 origin（`2a949b9`）。
- NUC：原 3939 为 v565 release 目录（`ebb748f`，指纹 4f53cda1…，VS Code 终端手动启动）。新工作树 `~/atest/ra-v566-nuc`（`2a949b9`，指纹 34058926…，复用旧 node_modules）。`~/atest/ra-nuc-switch/switch.sh` 以独立单元切换，新中继运行于 systemd 用户单元 `ra-nuc-relay-v566`（临时单元，重启电脑后不会自动拉起），PID 420754，03:31:50 确认保留。环境变量只保留代理/显示/PATH/RA_*。
- NUC Claude BLOCKED：本机 Claude 登录过期（`.credentials.json` expiresAt=0，直接运行 `claude -p` 同样报 OAuth expired）。RA 侧任务 `8a182f72-…` 立即 FAILED，但 error=operation_failed、note=success，未带出原生错误文字。会话列表读取正常。
- lihe MCP 补测：Codex 同会话续写长任务 `c006945c-…` PASS，紧接着的后续消息 `aafb5bcb-…` PASS（传不是最新任务的 continue_task_id 会得到 task_continuation_mismatch）；Cursor 取消 `d3b6112d-…` PASS（native_turn_interruption_confirmed）。
- FAIL：Devin 同会话续写 `041c5b90-1959-442c-9392-7752b7a43c73`，消息已到达原生（acp3），会话进入等待权限 `["acp/devin-cli/marmalade-halibut","4"]`，但任务记为 UNKNOWN/native_submit_unconfirmed、pending=null，approve_task 返回 invalid_native_request_id。

### NUC Claude 实机验收 · 2026-12-03 03:41–03:53

用户在 NUC 重新登录 Claude 后，在 NUC 3939（`2a949b9`，指纹 34058926…）经 MCP 对隔离项目 `~/atest/p5-accept/claude` 验收，会话 `d17fcc87-76a7-40c4-8899-2abd7f2e1ffb`。

| 项目 | task | 结果 |
| --- | --- | --- |
| 新建 + 读文件 | `68554152-7f98-41a8-843b-099cb2085d87` | PASS，NUC_P5_FILE_OK |
| 续写 + 前台 Bash 20s | `95bc3a44-7805-4480-9ad9-1f21d50420d8` | PASS |
| 写文件审批（WAITING → approve once → CONFIRMED） | `cd92cdd9-7649-4201-884c-ed05b6befacf` | PASS，文件已创建 |
| 设置读取（模型、权限）与写入（model=sonnet 读回 CONFIRMED） | — | PASS |
| `when=queue` | — | FAIL：`native_operation_unsupported`。静态能力声明 raQueue/steer=true，但 task_submission_modes 只有 idle，与 Cursor/Devin 不一致 |
| 长工具审批后取消 | `990b3600-e5e0-46bd-9347-f78586dae3e5` | FAIL：批准 60s Bash 后审批回执 UNCONFIRMED，任务转 UNKNOWN；运行中 cancel_task 返回 UNKNOWN 且未中断，命令跑完后审批补为 CONFIRMED、任务 COMPLETED |

备注：Claude Code 会拦截超过约 20 秒的前台 sleep 或转后台，取消测试需用真实长命令。

### v566 实机验收缺陷修复 · 2026-12-03

| 问题与实机证据 | 修复与回归 |
| --- | --- |
| Devin 续写任务 `041c5b90-1959-442c-9392-7752b7a43c73` 已收到原生用户消息 `acp3`，等待请求 `["acp/devin-cli/marmalade-halibut","4"]`，RA 仍返回 `UNKNOWN/native_submit_unconfirmed` | `ef4434d` 在原生提交尚未返回时核对新增用户消息及同一轮的待处理请求。确认后原任务直接进入 `WAITING`，`pending.id` 可作为 `approve_task.request_id`。新增 2 项回归，覆盖新建立即等待审批与续写立即等待提问，均核对原任务 ID、交互结果和单次发送。 |
| Claude 在 NUC 的任务 `8a182f72-5826-4838-a29a-7556e12f54fa` 认证过期时回执为 `FAILED/operation_failed` 且 `note=success`。lihe 的任务 `250e3737-9772-43a9-a2b4-6221aea4337a` 收到 `Not logged in · Please run /login` 后停在 `RUNNING`，按原任务取消失败。 | 识别 SDK 原生认证诊断，任务记为 `FAILED/claude_authentication_failed`，错误原文写入 `native_error`。迟到错误沿原任务 ID 核对。缺少原生 interrupt 回执的旧版 SDK，可关闭仍由当前进程持有、与原任务精确绑定的查询，确认查询退出后记为 `CANCELLED`。CLI 明确报告未登录时，能力发现提供不可用原因，已有历史仍可读取。新增 6 项回归，包含错误归属与正常回复误判保护。 |

- `npm run test:regression` 通过 271 项，失败 0。两项修复合计新增 8 项。
- `node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch` 全部通过。架构检查仍为 5 处已审查分支、42 条直接导入、20 个各为 1 的动作计数。
- 源码指纹 `7fbc9daf809a0adb2fed796508034c12609cb574d730ac9acc792e1e4728f84d`。QA 脚本指纹 `0bdcf464768f695133705632801f4a9367662294fd980badec132f148da3e6a9`。
- 本轮为修复分支的离线验证。正式 3939 未操作，修复未推送。

### Claude 长工具审批与原生中断

NUC 任务 `990b3600-e5e0-46bd-9347-f78586dae3e5` 批准长时间 Bash 后停在 `UNKNOWN`。原实现需等待工具结果才能确认 `canUseTool` 答复。驱动现在用同一查询的 `tool_progress` 确认对应的已批准工具调用，记下事件 UUID 并将任务置为 `RUNNING`。未收到执行证据时，任务保留绑定和待核对的审批，迟到的进度可在原任务 ID 上确认。

新增 2 项离线回归，验证立即及迟到的原生执行进度、同会话错误请求排除、批准去重、按原任务 ID 调用 SDK interrupt，以及收到匹配的 `aborted_tools` 结果后进入 `CANCELLED`。完整回归 273 项通过，六项静态检查（含 arch）全部通过。源码指纹 `07db05f1232a101b1d4fdadb9ccca69f4ba4c77465fec87966c054746befa49e`。未实机复验。

### Claude 同会话队列与原生插话

NUC 的 Claude 任务 `when=queue` 此前返回 `native_operation_unsupported`。现在任务队列复用 Cursor、Devin 的 RA 空闲派发，绑定已有会话并保持原任务与操作 ID。结果未知时沿原 ID 核对，未开始派发的队列任务可按原 ID 取消。

`send_message when=now` 可在原任务所属设备的兼容 SDK 回合里提交文本 priority next。原生回执区分同轮插话和下一轮执行。能力发现报告该设备当前能否排队或插话，`task_submission_modes` 为 `idle`、`queue`。

新增 4 项离线回归，覆盖自动选中已有会话后等待空闲、续写队列取消、队列派发后迟到回执去重，以及插话能力和归属校验。完整回归 277 项通过，六项静态检查（含 arch）全部通过，架构基线仍为 5 处已审查分支、42 条直接导入、20 个各为 1 的动作计数。源码指纹 `4783d6e411de8ec8a67e307dbe7d69a43d3c94ef2b6fe75105ae8863a4b70b33`。未实机复验。

### 修复上线与复测 · 2026-12-03 04:07–04:13

- 上线 `6fe836b`（含 ef4434d、089c70a、6d7b5f2、6fe836b）：lihe 补丁 `p5-to-p6.patch`，指纹 34058926… → 4783d6e4…，PID 801694 → 922350，04:13:37 确认；NUC 工作树 2a949b9 → 6fe836b（`~/atest/ra-nuc-switch/update.sh`），PID 420754 → 438127，04:13:10 确认。分支已推送到 origin `6fe836b`。
- NUC Claude PASS：`when=queue` → QUEUED → 空闲后在原会话发送并完成（`a6d1111b-9c4b-4eb9-9bf7-91b73f91ae6a`，P6_CLAUDE_QUEUE_OK）；长工具审批后取消 `998728c9-1860-45fc-bd18-8635fbf8cc7a` 最终 CANCELLED/native_turn_interruption_confirmed，会话显示 "[Request interrupted by user for tool use]"。
- NUC Claude 遗留：批准长时间 Bash 后 approval_response 仍为 UNCONFIRMED，任务停在 WAITING（未转 RUNNING），说明本机 SDK 0.3.334 在该场景未发出 tool_progress；取消确认比请求晚约 45 秒，是否在命令运行中真正中断待核实。
- lihe 回归：Codex `63be543e-…`、Cursor `cd5f0a02-…` 续写 PASS。
- Devin 修复未实机复测：旧会话 `acp/devin-cli/marmalade-halibut` 仍停在审批提示并占住 Devin 窗口，新建报 native_creation_window_missing_or_ambiguous；需在 lihe 的 Devin 窗口里处理该提示后复测。

### Claude SDK 应答与执行证据分离

NUC 任务 `998728c9-1860-45fc-bd18-8635fbf8cc7a` 的 40 秒 Bash 已应答 `canUseTool` 请求 `9a4ac831-…`。该轮缺少 `tool_progress`，审批持续 `UNCONFIRMED`，取消约 45 秒后才确认。

- 驱动交付 `allow` 后让 SDK 处理回调，并核对原查询仍活动、回调未中止。审批回执记录 `outcome=answered` 和 `sdkAnsweredRequestId`，清除 pending，任务进入 `RUNNING`。SDK 不单独提供权限应答的原生执行确认。匹配的工具结果、助手续帧或工具进度到达后，用原事件 UUID 补记证据。
- 对仍有已批准工具待返回的回合，取消沿用精确绑定的 SDK `interrupt()`。等待原生结果时，回执可返回 `cancel_waiting.detail=等待工具结束`。原生工具结果返回后清除该提示，只有匹配的原生中断结果才确认这条取消路径的终态。
- 在隔离 HOME 中以本地假模型服务驱动实际 Claude SDK 0.3.334 / CLI 2.1.334。第二次探针保留默认原生后台设置，前台 Bash 已运行约 1.6 秒后发出中断。SDK 约 3 ms 返回中断回执，约 8 ms 返回 `aborted_tools`，21 ms 时 Bash 和子进程均已退出，未写入预定的自然结束标记。该探针没有复现 NUC 的延迟。两台正式 3939 均未操作。
- 新增 4 项回归，覆盖无 `tool_progress` 的应答、工具结果和助手续帧补记、SDK 回调中止，以及延迟中断回执。完整回归 281 项通过，六项静态检查（含 arch）全部通过。源码指纹 `a00d03c89d247a14386de3395085c12ff31d7e470cd4d1025cf2ac7ce1a4917d`。

### Claude 应答修复上线与复测 · 2026-12-03 04:34–04:37

- 上线 `9078d24`：lihe 补丁 `p6-to-p7.patch`，指纹 4783d6e4… → a00d03c8…，PID 922350 → 976754；NUC 工作树 6fe836b → 9078d24，PID 438127 → 452958。两台均确认保留，分支已推送。
- NUC Claude 任务 `b0ada503-3369-4a3a-9bd7-39b6e34413f7`：批准 60 秒 Bash 后 approve_task 立即返回 RUNNING、approval CONFIRMED（sdkAnsweredRequestId）PASS。运行中 cancel_task 返回 cancel_waiting=等待工具结束；10 秒内 Python 进程已退出，自然结束标记文件未写出，约 62 秒后任务记为 CANCELLED/native_turn_interruption_confirmed。中断 PASS，但此间任务显示 UNKNOWN，确认滞后约一分钟。
- lihe 回归：Codex `061871ef-…`、Cursor `274551c7-…` PASS。Devin 仍因旧会话停在审批提示未能复测。

### Devin 续写复测 · 2026-12-03 04:41

用户在 Devin 窗口拒绝旧审批后，会话 `acp/devin-cli/marmalade-halibut` 空闲（并补出了 acp7 回复）。续写任务 `1ea96ecb-963a-49de-a16e-d8060fa91ca8`（操作 `9497a650-54ef-4ab3-987d-824f707f5a2b`）：Devin 未弹审批，原生历史已有用户消息 acp8 和回复 acp12（P7_DEVIN_OK），但任务仍为 UNKNOWN/native_submit_unconfirmed、native_message_id 为空，对账未补回。FAIL。结论：Devin 续写已有会话的发送回执本身对不上，与是否审批无关（P5 的 041c5b90 也是续写）；新建会话的发送正常。

### Devin 续写发送回执与旧任务对账

只读读取 lihe 目标窗口的 shared ACP 会话 `acp/devin-cli/marmalade-halibut`，确认两次续写的原生用户消息都带 Markdown 转义反引号。原发送回执只归一化空白，因而漏掉已送达消息。探针读取时，历史为 `replayed`、摘要为空，确认消息共 13 条。120 条上限保留绝对 ACP 编号，对这两次发送没有影响。旧台账只有 `submitting` 时间和原请求 ID，缺少此前对账依赖的原生消息 ID。

修复将已知转义形态用于发送、进度、审批和提问的消息比较。回执基线使用确认消息的绝对位置，只匹配新消息。已完整加载的历史可以带摘要。旧 `UNKNOWN` 续写在显式查询时按原提交区间、精确会话、唯一用户消息与回复和原生完成标记核对，拒绝归属冲突。没有证据的记录保持原状态。整个对账过程不再次发送。

| 旧任务 | 候选驱动直接只读核对原生历史 | 用户消息出现时间 |
| --- | --- | --- |
| `041c5b90-1959-442c-9392-7752b7a43c73` | `acp3` → `acp7`，`P5_DEVIN_LONG_OK` | 提交后 160 ms |
| `1ea96ecb-963a-49de-a16e-d8060fa91ca8`，原操作 `9497a650-54ef-4ab3-987d-824f707f5a2b` | `acp8` → `acp12`，`P7_DEVIN_OK` | 提交后 86 ms |

只读探针使用正式任务台账和原生窗口现有数据，未写回正式任务状态，未操作 lihe 或 NUC 的 3939。新增 4 项回归，覆盖 130 条历史、转义反引号、加载后保留摘要、普通续写与即时审批/提问，以及旧消息移出 120 条可见范围后的原操作对账和重复候选拒绝。`npm run test:regression` 通过 285 项，失败 0。syntax、imports、page-exports、protocol、app-shell、arch 全部通过。源码指纹 `9210c850430eea1e92467fb89a9667077c39ba9cd45aa09992900082c2922ffc`。

### Claude 取消确认与任务账本时序

NUC 任务 `b0ada503-3369-4a3a-9bd7-39b6e34413f7` 的 Python 子进程在取消后 10 秒内退出，任务约 62 秒后才确认取消。代码确认了两处可能积累延迟的环节。原账本在发送取消前就将任务记成 `UNKNOWN`，原生事件和自动对账均跳过该状态。Claude 驱动也曾等 SDK 迭代器释放并看到 interrupt 回执后才公开中断终态。NUC 的原验收缺少逐帧时间戳，无法拆分该次延迟来自原生帧还是账本读回。

本机用隔离 HOME 和本地假模型服务运行实际 Claude SDK 0.3.334 / CLI 2.1.334。前台 Bash 已执行约 1.6 秒后发送 interrupt，约 2 ms 后收到 SDK 应答，6 ms 时收到带原 tool-use ID 的明确中断错误，7 ms 时收到用户中断提示，9 ms 时收到 `aborted_tools`。21 ms 时 Bash 与子进程均已退出，自然结束标记未写入。本机探针未复现 NUC 的分钟级延迟。

- Claude、Codex、Cursor、Devin 的取消处理中保留 `RUNNING` 并带 `cancel_requested`。原生工具尚未返回时，Claude 保留 `cancel_waiting`。事件携带的会话和轮次触发精确读回，即使事件发生在取消写入锁持有期间，也会排队更新原任务。
- Claude 使用匹配的原生中断结果或明确归属到已批准工具的原生中断错误确认取消。SDK 应答和通用工具错误分别保留为观察证据。已确认终态无需等待 SDK 流释放。
- 在 `RA_NATIVE_CANCEL_CONFIRM_TIMEOUT_MS`（默认 10000 ms）内缺少终态证据时，记录 `UNKNOWN/native_cancel_confirmation_timeout`。迟到结果沿原任务或取消操作 ID 对账。
- 新增 3 项回归，覆盖子进程提前退出与延迟 SDK 终态、超时与迟到证据，以及 Codex App Server 原生取消事件。Cursor、Devin 既有回归改为验证窗口事件直接落盘。完整回归 288 项通过，失败 0，六项静态检查（含 arch）全部通过。源码指纹 `ad3167af0506c6d02df916a7ec7de8ae8d9a663d9498bc4112c096d9fd28f970`。两台正式 3939 均未操作。

### 调度占用存活核对与人工释放

[调度占用审计](dispatch-occupancy-audit.md)记录了 MCP、Fusion、Fusion 后台、peer 和 Claude next-turn 各自的占用入口、释放条件与已知漏点。任务 `250e3737-9772-43a9-a2b4-6221aea4337a` 的正式记录显示 Claude 返回未登录后仍占用名额。源码审计还确认了 Fusion 小写 `unknown` 被计数、peer 只对已有提交凭据的正常回合做终态核对，以及来源读失败会额外占位。

- 中继每 30 秒读取各来源的原生状态，可用 `RA_DISPATCH_OBSERVATION_INTERVAL_MS` 调整。精确终态直接补记。原生明确空闲却找不到结果、会话消失或查询脱离时，任务落 `UNKNOWN` 并立即释放。临时读失败有两个周期的证据窗口。无有效启动保留或原生观察的 holder 最迟三个周期后停止计数。
- Fusion 按 attempt 和原生回合核对，Codex 后台按线程、轮次和 App Server 连接核对，peer 保留 grant、原任务和消息绑定，Claude next-turn 按队列请求和所属 SDK 查询释放。来源异常仅显示诊断。`list_dispatch_capacity` 显示绑定、`native_observed_at`、`stale`、`expired` 和隔离记录，按原访问边界隐藏其他所有者的绑定。
- Claude 在收到可归属的认证错误时直接落 `FAILED`，保留原生错误文字，即使 SDK 还在清理迭代器。SDK 流退出后缺少终态的任务按原绑定判为 `UNKNOWN`。
- `ra_control reconcile_task` 使用原 `task_id` 和稳定的 `client_request_id`。原生仍运行或等待时保留占用，核对不出时写 `occupancy_release` 并释放。任务和原操作记录继续可查，迟到终态可用原任务 ID 核对，整个流程不再次发送。

新增 10 项离线回归，覆盖进程退出、认证错误与 SDK 清理延迟、空闲无结果、窗口关闭、会话删除、陈旧内存 holder、短暂读取失败的保留期，以及手工对账的归属、去重和迟到终态。完整回归结果 `298 通过，0 失败`。syntax、imports、page-exports、protocol、app-shell、arch 全部通过。架构基线仍为 5 处已审查分支、42 条入口直接导入、20 个各为 1 的动作计数。源码指纹 `ba21321d6020dd0372be490230ee3ed958b3005ce903567fca712457b799caad`。两台正式 3939 均未操作，本轮未实机复验。

### `1f1549c` 正式切换与实机复测 · 2026-12-03

仅推送 `origin/repair/v566`，从 `9078d24` 快进至 `1f1549c`。lihe 与 NUC 切换前在途任务均为 0。lihe 使用增量和回滚补丁，正反向检查通过。两台六项静态检查通过，候选源码指纹为 `ba21321d6020dd0372be490230ee3ed958b3005ce903567fca712457b799caad`。lihe 05:39:15 达到稳定状态，PID 1122376。NUC 05:45:21 达到稳定状态，PID 473235。两台候选的 `NRestarts` 均为 0。

| 复测 | 任务 ID | 回执原文字段与结论 |
| --- | --- | --- |
| lihe Devin 免审批续写 | `c362865b-058a-423a-8a42-908ee4084383`，操作 `714792f0-5f74-4f65-b9e4-55b0a47b7f53` | **FAIL**。`continue_task_id` 定位 `acp/devin-cli/marmalade-halibut`，`ACKNOWLEDGED` → `RUNNING`，原生用户消息 `"native_message_id":"acp13"`。原生历史显示精确提示，后面没有回复。候选最终返回 `"state":"UNKNOWN","note":"native_occupancy_unverified"`，释放记录为 `"previous_state":"RUNNING","native_reason":"devin_native_turn_unverifiable"`。 |
| lihe Devin 需审批续写 | `4a8b1853-54ef-4622-bace-0ccb83bd8bcf`，操作 `819c0b83-366c-4989-9fb0-fcf02e1974fd` | **FAIL**。`continue_task_id` 定位空闲 QA 会话 `acp/devin-cli/bevel-reptile`。`get_task` 和 `operation_status` 沿原 ID 返回 `"state":"UNKNOWN","note":"native_submit_unconfirmed"`，任务读回 `"error":"native_send_outcome_unknown","native_message_id":"","pending":null`。原生历史未读到该新提示或请求，无法审批。沿原 ID 对账，没有重发。 |
| NUC Claude 批准 60 秒 Bash 后取消 | `58fee416-04b0-4701-a2c4-51cc12b90cc4`，批准操作 `d6854dec-eaad-4a36-a086-93c2ecd5e9de`，取消操作 `44354e3e-3e7b-48d0-88a0-9777bd9c41f5` | **PASS**。权限请求 `cf6bc820-17a6-4fe8-8920-226e1fbb93fd` 的回执为 `"state":"CONFIRMED"`、`"outcome":"answered"`。取消回执为 `"state":"RUNNING","cancel_requested":true,"note":"native_cancel_requested_unconfirmed","cancel_waiting":{"reason":"native_tool_exit","detail":"等待工具结束"}`。首次读回已为 `"state":"CANCELLED","note":"native_turn_interruption_confirmed","native_result_id":"ec3d4faa-4b95-4398-ad4d-5eeaed4a23bf"`。原生确认落账距取消操作开始 324 ms，距取消回执完成 45 ms。采样期间未出现 `UNKNOWN`。 |
| lihe Codex 续写 | `47ffd1fd-62a7-4bdf-bcb6-a0b240c25b34`，操作 `2af5d573-0ccc-4e33-8369-de4456c65747` | **PASS**。原线程 `01a23c26-1515-7152-a1c6-366ea3e2e85a`，`ACKNOWLEDGED` → `"state":"COMPLETED","output":"RA_1F1549C_CODEX_CONTINUE_OK"`。 |
| lihe Cursor 续写 | `2f7d61b5-cf89-4319-b623-105bf1035eea`，操作 `a4dfac07-b0b9-487d-92b0-50f9deb091e6` | **PASS**。原线程 `cbeb51a8-b722-448f-8d16-3e6e983bd624`，`ACKNOWLEDGED` → `"state":"COMPLETED","output":"RA_1F1549C_CURSOR_CONTINUE_OK"`。 |
| 两台容量及自动释放 | lihe `c362865b-058a-423a-8a42-908ee4084383` | **PASS**。lihe 持有该任务时 Devin `"in_use":1`，周期核对后为 `"in_use":0`。隔离回执为 `"state":"UNKNOWN","reason":"native_occupancy_unverified","stale":true,"expired":true,"occupies":false`。两台五个软件最终均报 `"in_use":0,"complete":true`。 |
| 手工按原 ID 核对释放 | lihe `c362865b-058a-423a-8a42-908ee4084383` | **BLOCKED**。线上 `describe` 返回 `reconcile_task`，连接器拦在调用前，原文 `Parameters failed connector schema validation: action [enum]: Value 'reconcile_task' not in allowed enum`。当前会话没有刷新此连接工具列表的入口。该请求没有服务端操作 ID。 |

Devin 原生日志 `~/.local/share/devin/cli/logs/devin_20261202-224735_219718.log` 与 `_219719.log` 在验收期间重复出现 `remote config revalidation failed, keeping last-good value: error decoding response body: request or response body error: operation timed out`。该日志与本次异常同窗出现，尚无证据把超时归到这两个具体原生回合。Codex 与 Claude 本轮新会话已归档。

完整原始回执位于 `~/atest/ra-v566-delivery/1f1549c-accept-receipts.json`。因 Devin 两项核心复测未通过，两台均未写保留确认。回滚结果见下方。

**回滚已验证。** lihe 于 2026-12-03T05:57:08-08:00 恢复 `9078d24`，PID 1154862。NUC 于 2026-12-03T05:53:04-08:00 恢复 `9078d24`，PID 474630。两台均服务 `v566`，指纹 `a00d03c89d247a14386de3395085c12ff31d7e470cd4d1025cf2ac7ce1a4917d`，进程稳定。候选提交仍在 `origin/repair/v566`。


### Devin 续写的草稿就绪与原生提交证据

只读探测 lihe 的 Devin QA 窗口 `2F5255ABBFEDC89375226CB42E2F1FAA`。当前 `acp/devin-cli/bevel-reptile` 走 shared ACP，Slate 编辑器、React Send 控件和 ACP 会话属于同一个 store。当前空草稿下，按钮 `disabled=true`，React `isInputEmpty=true`、`submitDisabled=true`，`aria-disabled` 未设置。原生按钮通过 `checkAndSubmit` 处理发送，驱动原来在 CDP 写入后直接调用 `onSubmit`，缺少等待 React 提交及核对按钮就绪的步骤。提交前的 transcript 或控件读取报错也曾被统一折叠成未知。

| 原任务 | 只读核对 |
| --- | --- |
| `4a8b1853-54ef-4622-bace-0ccb83bd8bcf` | 原提交栅栏为 05:49:27.804 PST，70 ms 后已记 `UNKNOWN/native_submit_unconfirmed`，原读回无用户消息和原生 ID。当前原生同文 `acp43` 出现在 05:59:23.359 PST，后有 `acp46` 回复，相距近 10 分钟，不能用来确认原提交。原回执缺少当时的 React props、基线异常及 handler 证据，无法追溯具体命中的门禁。 |
| `c362865b-058a-423a-8a42-908ee4084383` | 同一个窗口中的另一个会话 `acp/devin-cli/marmalade-halibut`。原实机回执及当时历史已经确认该次用户消息 `acp13`，随后因无可核对结果落 `UNKNOWN/native_occupancy_unverified`。当前重放历史没有该原提示，且位置 13 为 thought，不能把当前同编号条目归到原任务。已有当时的接受证据，不能将它归为发送未触发。 |

现在在同一 renderer 按短时限观察已提交的 React fiber、正确的输入框及原生 Send 控件，通过后只调用一次原生 handler。观察只重读，原会话或控件归属变化时停止。PWA 和 MCP 回执记录 `native_submit_observation`，以 `draft_ready_at`、`handler_called_at`（含分支和函数）及 `accepted_at`（含原生消息或队列 ID）区分三段。同一请求保留拒绝原因。明确未触发记 `FAILED/native_devin_submission_not_triggered`。已调用而缺少原生接受证据保持 `UNKNOWN`，沿原 ID 核对。对 handler promise 尚未返回的发送，确认精确原生回显后可立即继续读取审批或提问。原生提交路径没有增加 Enter 或自动重投。

新增 4 项离线回归，覆盖 React 未提交后就绪、门禁或基线拒绝且没有 handler（含同文消息不能提前认领）、未结束的 handler promise 已产生原生消息和待审批请求，以及 handler 抛错无回显。PWA 夹具继续断言原生消息 ID，并核对证据字段。完整回归 **303 通过，0 失败**，syntax、imports、page-exports、protocol、app-shell、arch 全部通过。驱动内指标 Devin 从 1 降至 0，总额外调用点从 45 降至 44。源码指纹 `c9d1d388e6c0009ede0e19befd321402e41f83b21538f6f2b4278098492308bc`。本轮实机仅做只读探测，候选尚未上线或发送，待授权后重跑第 0 步。


### `b202ee3` 第 0 步复测与双机确认保留 · 2026-12-03

两台从 `9078d24` 更新到 `b202ee3`。分别由独立 systemd 用户单元执行，切换前完整台账 `IN_FLIGHT_COUNT 0`。lihe 正反补丁与指纹校验通过，NUC 工作树核对了目标提交，两台现场六项静态检查通过。仅推送了 `origin/repair/v566` 到 `b202ee3`。

| 主机 | 新 PID | 稳定时间（PST） | 切换日志确认（PST） |
| --- | --- | --- | --- |
| lihe 正式 3939 | `1259652` | `06:52:17`，`restarts=0` | `CONFIRMED 2026-12-03T07:00:23-08:00` |
| NUC 3939 | `485883` | `06:48:36`，`restarts=0` | `CONFIRMED 2026-12-03T07:00:52-08:00` |

两台保留 `b202ee3`，HTTP 版本为 `v566`。确认文件 `~/atest/ra-v566-delivery/b202ee3-lihe.ok` 与 NUC 的 `~/atest/ra-nuc-switch/b202ee3-nuc.ok` 均写入 `c9d1d388e6c0009ede0e19befd321402e41f83b21538f6f2b4278098492308bc`。lihe 正向补丁 SHA-256 为 `c6fb2faf73612033e962f802c64cd7c4452b4d165ff8c67bcfb67e0095a08d70`，回滚补丁 SHA-256 为 `c4eab09a158a218639ca20658f4c9c83cadf7278f418d2ba025cbb12b05b4f79`。

lihe 复测使用 Gemini 配对设备 `22b59edc`，复核了原任务账本和操作回执。Devin 两条续写在同一隔离项目 `native-final-devin`、同一窗口 `devin:2F5255ABBFEDC89375226CB42E2F1FAA` 和原会话 `acp/devin-cli/bevel-reptile` 完成。

| 核心项 | 任务和操作 ID | 回执原文字段 |
| --- | --- | --- |
| lihe Devin 免审批续写 **PASS** | 锚点 `8ab49044-bf35-4f50-a0f6-f66163f12b60`，操作 `36e6c57c-e682-4537-803b-04ad821cfbd4`。续写 `db5efee0-2d13-46cb-a6ea-4e25a27bab6e`，操作 `729e75a4-7a29-4d64-b59c-3af749c962a3` | 锚点 `{"state":"COMPLETED","output":"RA_B202EE3_DEVIN_ANCHOR_OK","native_message_id":"acp47","native_result_id":"acp49"}`。续写 `"reason":"explicit_continuation"`、`ACKNOWLEDGED → COMPLETED`，`{"output":"RA_B202EE3_DEVIN_NOAPPROVAL_OK","native_message_id":"acp50","native_result_id":"acp52"}`。 |
| lihe Devin 需审批续写 **PASS** | `9ecdc241-ab1e-44b2-a981-4b7ed60bc422`，操作 `fe8cb536-a5ad-4c65-bd0e-a2b1bfb5e243`，审批操作 `e17e72dc-918f-406e-b265-4ec83f55a04f` | `ACKNOWLEDGED → WAITING → COMPLETED`。`"native_message_id":"acp53"`。`{"kind":"permission","id":"devinp-cfe267a5ebe0e922610cfdd026a99e6df78d284797f640c90068ffc7b327be08"}`，`Exec(printf)`。`approval_response={"state":"CONFIRMED","decision":"once","evidence":{"turnId":"01a23c69-945a-75ce-a641-ad64033f7e6f","outcome":"answered"}}`，结果 `{"output":"RA_B202EE3_DEVIN_APPROVAL_OK","native_result_id":"acp56"}`。 |
| NUC Claude 批准 60 秒 Bash 后取消 **PASS** | `d178f4a2-80fc-4520-a254-887e579db85a`，发起 `f49bfb0d-1024-4c1b-91e5-9945b920402c`，审批 `94e123e8-c41e-4327-9760-dc3568b59837`，取消 `b0c18ff1-8473-4c21-a51c-0402e8dc1469` | 原生 `canUseTool` 请求 `2d2d7a6b-d098-402f-9945-e98133478f93`，批准后 `{"state":"CONFIRMED","outcome":"answered"}`。取消回执 `{"state":"RUNNING","cancel_requested":true,"note":"native_cancel_requested_unconfirmed","cancel_waiting":{"reason":"native_tool_exit","detail":"等待工具结束"}}`。首次读回 `{"state":"CANCELLED","note":"native_turn_interruption_confirmed","native_result_id":"50b8ef59-2d7c-4d84-9fc4-3e1558d8c1f7"}`。终态落账距取消操作开始 304 ms，距取消回执完成 17 ms。采样未出现 `UNKNOWN`。 |
| lihe Codex 续写 **PASS** | 锚点 `c0a0413d-04a2-41db-ab4f-3dd1c550d2c8`。续写 `8ae58a7d-44eb-4a86-8817-4615c9ba6000`，操作 `82cf3c2f-d92d-4897-afbb-6004e5ec8761` | 原线程 `01a23c67-7336-78a0-a1ad-57c45bc11a21`。锚点 `approval_initialization={"requested":"approve_for_me","actual":"approve_for_me","state":"confirmed"}`，`{"state":"COMPLETED","output":"RA_B202EE3_CODEX_ANCHOR_OK."}`。续写 `{"state":"COMPLETED","output":"RA_B202EE3_CODEX_CONTINUE_OK."}`。 |
| lihe Cursor 续写 **PASS** | 锚点 `89ae2264-ed8c-4adb-b8cc-a19b53be3a98`，操作 `34c89b8b-a474-4645-9eee-1a0a7b0bb8c2`。续写 `55ba6310-191d-412e-83bf-9583f6496812`，操作 `789dcdc2-5e0a-4c79-9709-dcaa25fdcc5f` | 窗口 `cursor:4DC94A4AB1935D3136B4B6A4CC3CA918`，原会话 `1d8e8d8f-0495-4d0e-bc4b-a7e504fe847f`。两次均 `"state":"COMPLETED"`，输出分别为 `RA_B202EE3_CURSOR_ANCHOR_OK` 和 `RA_B202EE3_CURSOR_CONTINUE_OK`。 |
| 容量与原 ID 手工核对释放 **PASS** | `reconcile_task` 操作 `65885aee-2807-4847-ac3a-1ac65cb39139`，原任务 `c0a0413d-04a2-41db-ab4f-3dd1c550d2c8` | Gemini 配对通道调用成功，已结束任务返回 `"state":"COMPLETED"`，无重发、无残留占用。lihe 前后及 NUC 收尾均是五软件 `{"in_use":0,"available":3,"complete":true}`。 |

Devin 三段证据原文

| 原生消息 | `native_submit_observation` |
| --- | --- |
| `acp47` | `{"branch":"shared_acp","draft_ready_at":1796309742765,"handler":"onSubmit","handler_called_at":1796309742765,"accepted_at":1796309742991,"native_message_id":"acp47"}` |
| `acp50` | `{"branch":"shared_acp","draft_ready_at":1796309784216,"handler":"onSubmit","handler_called_at":1796309784216,"accepted_at":1796309784454,"native_message_id":"acp50"}` |
| `acp53` | `{"branch":"shared_acp","draft_ready_at":1796309881916,"handler":"onSubmit","handler_called_at":1796309881916,"accepted_at":1796309882135,"native_message_id":"acp53"}` |

NUC 首个验收准备任务 `b5b119cf-ee87-499f-ab65-2ef2cfa0ccaf` 的裸 `sleep 60` 被 Claude 工具拦截，随后原生选择后台运行，未产生审批请求。这条任务未用于取消判定。上表使用重新建立的隔离任务及原生前台 Bash 执行证据。

已归档本轮 Codex QA 线程 `01a23c67-7336-78a0-a1ad-57c45bc11a21`，操作 `d5d04ed5-0fd7-4196-a299-85ec005009f6` 返回 `{"state":"SUCCEEDED","result":{"ok":true}}`。原始证据保存在 `~/atest/ra-v566-delivery/b202ee3-accept-receipts.json`，包含两台切换日志、lihe 指定任务和操作台账、NUC 审批及取消回执与 Codex 归档回执。
