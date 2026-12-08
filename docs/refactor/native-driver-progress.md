# 原生驱动整理进度

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](core-unify.md) 与 [驱动接入](adding-an-app.md)。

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

调度占用审计（历史路径 `dispatch-occupancy-audit.md`）记录了 MCP、Fusion、Fusion 后台、peer 和 Claude next-turn 各自的占用入口、释放条件与已知漏点。任务 `250e3737-9772-43a9-a2b4-6221aea4337a` 的正式记录显示 Claude 返回未登录后仍占用名额。源码审计还确认了 Fusion 小写 `unknown` 被计数、peer 只对已有提交凭据的正常回合做终态核对，以及来源读失败会额外占位。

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

### PWA 与 Fusion 实机验收

2026-12-03，lihe 正式 3939（PID 1259652）与 NUC 3939（PID 485883）均使用 `b202ee3`、v566 和源码指纹 `c9d1d388e6c0009ede0e19befd321402e41f83b21538f6f2b4278098492308bc`。Codex、Cursor、Devin 在 lihe 串行实测，Claude 仅用 NUC。两台都新建独立 Chrome profile，通过现有机主页面核对同一六位码并批准，仅增加本轮测试设备。验收核对配对签名、实际手机版视口、活动 Service Worker 和缓存字节。正式服务和产品源码未改动，用户原设备未操作。

正式脚本的 `CodexClient` 导入和 `codexWindows` 导出引用了重构前路径，直接 `--list` 无法启动。只在临时验收入口重定位这些导入，并复用仓库的 runner、浏览器操作、版本校验及资源清理。新增的定向测试使用真实 PWA 点击、文件选择和签名回读。lihe 的证据目录是 `/home/lihe/adxr_ws/src/remote-agent/_shots/b202ee3-browser-accept-20261203`。NUC 的测试入口与本机日志位于 `/home/oem/atest/ra-v566-nuc/_shots/b202ee3-browser-accept-20261203/`，汇总镜像为 `/home/lihe/adxr_ws/src/remote-agent/_shots/b202ee3-browser-accept-20261203/nuc-qa-summary.json`。

PWA 操作以原始操作 ID、原生消息 ID 或会话 ID 追踪。只有 MCP 才记录任务账本的 `task_id`。浏览器详细操作、网络事件和逐步断言都在下方各行的原结果中。清理失败造成的初轮未派发用独立批次继续。表格使用每场景最后一次实际执行结果，旧回执仍保存在原报告里。

#### 同一会话跨入口

| 复现步骤 | 原任务及操作 | 结论与证据 |
| --- | --- | --- |
| 在正式仓库下建立无独立 Git 根的隔离子目录，MCP 新建 Codex 后台锚点，PWA 打开该原线程。MCP 持续同一线程启动前台 Bash，PWA 确认原生消息可见后按原任务 ID 取消。 | 锚点 `d9d19a21-1f2a-4dd0-92bf-406623e88fc2`，续写任务 `487c9351-ffa9-43fb-8008-827752289821`，发送操作 `b34aafc0-61cb-442a-abd5-b6a74ae81014`，取消操作 `6f8e87fc-0ca4-46a0-abcf-4d2c35234ae7`。 | **FAIL**。PWA 同一会话只有一条原生用户消息，MCP 取消回执 `{"state":"FAILED","error":"task_project_changed"}`。提交时 `project_scope` 为上层正式 Git 根，目录保持同一路径。原回合后来在 Codex 原生档案出现 `task_complete`，账本转为 `UNKNOWN/task_project_changed`。已归档线程 `01a23c7f-44be-74f1-827c-813c3fd15813`，归档操作 `5ce19dc9-47f1-420d-a264-3cf3c0fd3620`。原始回执和 PWA 状态见 `/home/lihe/adxr_ws/src/remote-agent/_shots/b202ee3-browser-accept-20261203/cross-entry`。 |
| 在新隔离项目先初始化独立 Git 根，按相同步骤从 PWA 打开，再从 MCP 发送和取消。 | 锚点 `2ab76726-c0c6-4046-9231-7fcd6fe4f38c`，续写任务 `44218126-35de-4439-bef7-d1900ab8fb8c`，发送操作 `b34c2476-889b-4455-acd0-8d4aad1f8aa7`，取消操作 `b9b0a81f-c0eb-42be-899e-35bb6169739c`。 | **PASS**。PWA 先观察到同一原生消息运行中，取消后显示 `stopped`，原任务 `CANCELLED/native_turn_interruption_confirmed`。PWA 发送请求数为 0，原生消息只有一条。隔离线程归档操作 `65afbc4e-b6ea-4568-ab60-11093233bca3` 返回 `SUCCEEDED`。证据 `/home/lihe/adxr_ws/src/remote-agent/_shots/b202ee3-browser-accept-20261203/cross-entry-git/result.json` 和 `cross-entry-cancelled.png`。 |

#### Fusion 与旧会话配置

- **lihe Codex 创建 PASS，闭环 FAIL**。从 PWA 打开 Fusion → 新建隔离项目 → 绑定后台 Codex → 原生发送要求只派一个子 Agent 回复标记。工作台 `7455a9ac-2975-43cc-87f6-5037e0f428a6`，主线程 `01a23c7b-7024-77b1-867b-7c78d16007ae`。120 秒内没有创建子任务，末态回执 `{"status":"running","tasks":{"done":0,"total":0,"running":0},"works":{"done":0,"total":0},"busy":true}`。子任务、完成回调及主控验收均未取得。初次自动删除超时，随后通过 PWA 停止和移除指定工作台，原记录已写 `removedAt`。见 `/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-13-37-754Z-linux-1296149/report.md`、`/home/lihe/adxr_ws/src/remote-agent/_shots/b202ee3-browser-accept-20261203/fusion-cleanup.json`。
- **旧配置核对**。旧 Codex 窗口会话缺少会话级 MCP 时仍有精确的旧版守卫，见 `server/drivers/codex/window/page/fusion-tools.js:40`。本轮新 Codex 后台工作台的绑定 `cfa600c2-44b0-427e-9099-c25bc3ed3294` 实际有会话级 MCP，主控错误字段为空。该旧错误未在这条新后台会话出现，未恢复或重放旧会话的工具请求。新窗口传输和派发超时原因尚无相同错误的运行证据。配置取证 `/home/lihe/adxr_ws/src/remote-agent/_shots/b202ee3-browser-accept-20261203/fusion-binding-evidence.json` 仅保留绑定 ID 和布尔值。
- **NUC Claude 创建首屏 FAIL，派发 BLOCKED**。通过 PWA 新建隔离工作台并配置 Claude 主控，点击打开后 20 秒内未满足同一主会话首屏条件。工作台 `b972684f-18d9-4952-9585-058d14a23b72`，主线程 `e286832f-592a-4861-a667-7445530cc729`。本轮没有启动子任务派发。见 `/home/oem/atest/ra-v566-nuc/_shots/browser-tests/2026-12-03T15-28-03-630Z-linux-496471/report.md`。

#### 产品问题与复现

| 问题 | 最小复现与观察 |
| --- | --- |
| PWA 冷重开未恢复聊天视图 | 用配对浏览器打开任一新建隔离 Codex、Cursor、Devin 或 Claude 会话，退出原 PWA 文档，使用同一 profile 重新打开入口。签名连接、应用选择和原线程恢复，页面仍在概览。lihe 三款原始失败状态均为 `ready=true, mode="chat", conversation=false`。Claude 等待聊天视图超时。完整截图及日志见下方 `qa.reopen`。显式重连用例另有通过记录。 |
| Codex 跨入口取消错误拒绝无独立 Git 根的项目 | 上方跨入口原任务尝试同项目同会话，MCP 拒绝 `task_project_changed`，原生回合自然完成。另一个独立 Git 根项目同流程取消通过。 |
| Fusion 新工作台无法完成真实子任务闭环 | lihe 新后台主会话可以创建及发送，工作和子任务计数没有变化。NUC 的 Claude 主控打开后首屏超时。上节保留了请求和原生会话证据。 |
| Devin 停止与插话回执不一致 | 在隔离会话启动生成，先验证已送达的原消息和在途轮次。停止用例的原生停止确认未成功。插话用例取得新消息回执，但追加前轮次 `01a23c8a-63e1-736e-b23d-99d290de28a2` 变成 `01a23c8a-69c0-728b-ad32-e2b23d9c8853`，没有达成同轮断言。原操作及截图见 `execution.stop`、`execution.steer`。 |
| Cursor 返回原会话未恢复问题卡片 | 在本轮隔离会话 A 触发原生提问，打开隔离 B，再回到 A。返回后等待原问题 20 秒超时。原会话与截图见 `questions.answer/cursor`。 |
| Cursor 纯图片迟迟未终结 | 在隔离会话上传单张测试 PNG 后不加文字发送。原生消息 ID `f6b6d499-30d9-4f91-a8c8-8ec9655e3b37`、操作 `1ae8d3d2-4ec1-4d9a-834c-300883e78e60` 已确认，120 秒未取得生成完成。见 `composer.image-only/cursor` 截图和原报告。 |

Codex 纯图片的原 runner 在附加速度档核对处超时。原生同一消息对应的用户内容为 `input_image`，轮次 `01a23c78-2c17-7fb0-8fb5-c9d42e65ebfe` 已有 `task_complete`。因此纯图片送达及原生完成有独立证据，原速度断言失败单列验收工具边界。原生图片与终态取证 `/home/lihe/adxr_ws/src/remote-agent/_shots/b202ee3-browser-accept-20261203/codex-image-native.json`。Claude 第一轮通用用例使用了不适合窗口无关的空项目断言与过宽的标记匹配，定向复验使用真实已分配会话及精确追加文本。Claude 的专用排队和追加用例取得同一原生消息与回合证据。两台用例均沿原 ID 核对，未重复尝试悬而未决的原操作。

OpenCode 按已知本机数据库环境问题记 `BLOCKED`，没有启动或修复服务。Devin QA 会话返回了原生能力表，实际缺失样本未取得。相同 CLI 的队列复验明确回报当前输入框无原生排队能力。缺少原生审批、问卷或长历史样本的子项记 `BLOCKED`。

#### 逐项记录

lihe 自动化场景汇总 46 PASS、12 FAIL、8 BLOCKED。曾因测试工具前置或额外断言失败、但有定向复验证据的，阅读同类后续条目。

| 软件 / 步骤 | 结果 | 原生 ID 或操作 ID | 原始证据 |
| --- | --- | --- | --- |
| codex · `composer.attachments-and-errors` 多图排队与单图取消、项目文件补全、发送失败保留草稿 | PASS | `thread 01a23c8c-6313-7052-9161-eda1fdcf46ed · operationId 8b1c2ab0-f59f-4263-a8ac-a5e9973a0a53 · requestId f0bdf4d74c37fde68ee797c6fcd21134` | `L6/worker-1/2026-12-03T15-34-55-568Z-1350438-w1-task-4/results.json` · `composer-attachments-after-send-error.png` |
| codex · `composer.image-only` 纯图片发送有缩略图和确定回执 | FAIL · 本轮 Codex 原生归档确认精确轮次速度超时（20000ms） | `operationId 2ef793f8-c15a-44a5-b9b6-c893f346b238 · messageId 01a23c77-e909-70d0-ad79-4756003cb35c:user-message:7cec9064-d080-4a19-9733-96a7ff48a386 · requestId 74defd066e4780fe27df09b48c7954c1` | `L1/worker-1/2026-12-03T15-13-37-754Z-1296149-w1-task-1/results.json` · `composer.image-only-codex.png` |
| codex · `composer.send` 真实发送、回执、草稿清空与重进 | PASS | `thread 01a23c77-e909-70d0-ad79-4756003cb35c · operationId 5392738b-3197-4a91-aea6-967cd8611fc1 · messageId 01a23c77-e909-70d0-ad79-4756003cb35c:user-message:cfc9a74c-e99a-4446-ae30-dd3b96a2bce2 · requestId 64c6cb67bb4ee0c47b8e6d8d115a4329` | `L1/worker-1/2026-12-03T15-13-37-754Z-1296149-w1-task-1/results.json` |
| codex · `connection.reconnect` 主动重连保持原会话和草稿 | PASS | `thread 01a23c85-d011-7fd2-a34b-92147adc5165` | `L4/worker-1/2026-12-03T15-28-15-693Z-1331486-w1-task-4/results.json` |
| codex · `conversation.body` 正文与原生摘要归属一致 | PASS | — | `L2/worker-1/2026-12-03T15-25-29-018Z-1322490-w1-task-5/results.json` |
| codex · `conversation.history` 历史分页、消息身份及首屏不变 | PASS | — | `L2/worker-1/2026-12-03T15-25-29-018Z-1322490-w1-task-8/results.json` |
| codex · `execution.queue-delivery` 排队后按顺序自然发送 | PASS | `thread 01a23c87-244c-7901-accf-9d75bf53e0d3 · operationId 9811e4cd-d753-4937-96dc-0c0975a3f377, c131b250-631b-455c-aec8-b011d654c56e · messageId 01a23c87-244c-7901-accf-9d75bf53e0d3:user-message:fae84690-e72a-4cfe-8546-50d1340b5cf9, 01a23c87-244c-7901-accf-9d75bf53e0d3:user-message:af5c8951-bbeb-4bb3-826e-9d06693465e9 · queueId 01a23c87-4761-7432-a10f-2f8a406edffb · requestId 0d719ad5eb448c32cd466c86869bcebe, ee5b1a63d9320ad817dc0795af75d257` | `L5/worker-1/2026-12-03T15-30-17-014Z-1337981-w1-task-1/results.json` |
| codex · `execution.steer` 生成时立即追加的原生回执 | PASS | `thread 01a23c89-ba3f-7b50-bdbc-dac1bf52aa06 · operationId 7b1e1c40-9b3d-4727-8751-2f03a67ce7d9, dc9c09a7-f500-4e99-9a69-0a7e5e7aa3b5 · messageId 01a23c89-ba3f-7b50-bdbc-dac1bf52aa06:user-message:4bf8249a-385c-4e59-9cbf-5e93c969f9af, 01a23c89-ba3f-7b50-bdbc-dac1bf52aa06:user-message:2cde0bdf-53f6-47ab-99ef-e7502ede1303 · requestId 6388936b9bd0d0d846f9066fcd6e6881, 61eb278ac9a2b5a8e63f95bdf1bf1c3a` | `L5/worker-1/2026-12-03T15-30-17-014Z-1337981-w1-task-7/results.json` |
| codex · `execution.stop` 原生生成中停止并恢复可编辑 | PASS | `thread 01a23c8e-e3e1-71c1-87e9-519bfaaf76a3 · operationId 8179a6d3-bc56-4ade-846a-3e930c5c7790, f3b40ae1-1216-444b-90f9-6a8eab9c26bf · messageId 01a23c8e-e3e1-71c1-87e9-519bfaaf76a3:user-message:ad3aa220-8fc5-4e35-baf8-8a6247524962, 01a23c8e-e3e1-71c1-87e9-519bfaaf76a3:user-message:a0b558af-e702-459b-a05b-a34f55341fe7 · requestId ed071bf547a643eecea4cd766ee736b0, 23c8f0573c19af1e5c69ca84d82655fd` | `L8/worker-1/2026-12-03T15-38-44-162Z-1359284-w1-task-1/results.json` |
| codex · `models.change` 切换模型并读回、恢复 | PASS | — | `L3/worker-1/2026-12-03T15-26-03-928Z-1323951-w1-task-3/results.json` |
| codex · `models.codex-menu` Codex 模型菜单和原生速度档位往返 | PASS | — | `L3/worker-1/2026-12-03T15-26-03-928Z-1323951-w1-task-2/results.json` |
| codex · `models.codex-permissions` Codex 三种权限实际切换并回读 | PASS | — | `L3/worker-1/2026-12-03T15-26-03-928Z-1323951-w1-task-1/results.json` |
| codex · `models.effort-roundtrip` 思考强度往返与原生回执 | PASS | `thread 01a23c84-b9f6-7132-be7e-3f9604412480` | `L3/worker-1/2026-12-03T15-26-03-928Z-1323951-w1-task-8/results.json` |
| codex · `models.read` 模型、强度和权限原生菜单 | PASS | — | `L2/worker-1/2026-12-03T15-25-29-018Z-1322490-w1-task-11/results.json` |
| codex · `overview.card` 折叠卡片打开、返回、展开摘要 | PASS | — | `L2/worker-1/2026-12-03T15-25-29-018Z-1322490-w1-task-2/results.json` |
| codex · `qa.file-attachment` PWA 文件附件入原生消息 | PASS | `thread 01a23c8b-6434-74d1-8a29-755e79e235f7 · operationId 3c6344a7-78a1-487c-8719-4a0f79a52b3d · messageId 01a23c8b-6434-74d1-8a29-755e79e235f7:user-message:edffdde7-1d8a-4419-92cc-576b48fbb9c9 · requestId ba7e5180093d458522f346b75c1b1fc0` | `L6/worker-1/2026-12-03T15-34-55-568Z-1350438-w1-task-1/results.json` · `pwa-file-attachment.png.png` |
| codex · `qa.pwa-approval` 确认单次原生操作或如实缺少样本 | BLOCKED · 原生回合未产生可实际审批的卡片 | `operationId 7ddf3ed7-5516-430b-bc76-84a134320b6f · messageId 01a23c90-d979-7ec0-90d2-9fe19179c3a2:user-message:d87bfccb-a710-47e0-b79f-6408c2d293af · requestId 1430593cdb8547b9fd82c4f78cb98241` | `L11/worker-1/2026-12-03T15-40-52-772Z-1366708-w1-task-1/results.json` · `qa.pwa-approval-codex.png` |
| codex · `qa.reopen` 卸载页面再打开恢复原会话与聊天视图 | FAIL · 重新打开后恢复原会话与聊天视图 | `thread 01a23c85-49f6-7250-a696-498934ae84b5` | `L4/worker-1/2026-12-03T15-28-15-693Z-1331486-w1-task-1/results.json` · `qa.reopen-codex.png` |
| codex · `questions.answer` 真实问题、切换保留和回答 | PASS | `thread 01a23c8a-8955-7e00-82b0-8c547cdb1750 · operationId 0bb23bb9-c5a5-437b-abaf-2227177b171a · messageId 01a23c8a-8955-7e00-82b0-8c547cdb1750:user-message:8eed6aee-aafa-4e15-96f9-aa03e5bf8f9b · requestId 0190fcb9295198a380530aec8527be6c` | `L5/worker-1/2026-12-03T15-30-17-014Z-1337981-w1-task-10/results.json` |
| codex · `sessions.native-created` 空会话有原生 ID、持久记录和电脑端目录入口 | PASS | `thread 01a23c86-6046-7c92-87e5-602afc4acd2b` | `L4/worker-1/2026-12-03T15-28-15-693Z-1331486-w1-task-7/results.json` |
| cursor · `composer.attachments-and-errors-cross-agent` 多图取消及明确发送拒绝后保留正文与附件 | BLOCKED · Cursor 图片已进入原生输入框。发送前的活动会话检查缺少可重复控制的原生拒绝样本 | `thread 01a23c8c-6313-7052-9161-eda1fdcf46ed` | `L6/worker-1/2026-12-03T15-34-55-568Z-1350438-w1-task-5/results.json` · `composer.attachments-and-errors-cross-agent-cursor.png` |
| cursor · `composer.image-only` 纯图片发送有缩略图和确定回执 | FAIL · 原生生成完成超时（120000ms） | `operationId 1ae8d3d2-4ec1-4d9a-834c-300883e78e60 · messageId f6b6d499-30d9-4f91-a8c8-8ec9655e3b37 · requestId d9854f667ea4b15d58bafdf5c77aaa3d` | `L1/worker-1/2026-12-03T15-13-37-754Z-1296149-w1-task-2/results.json` · `composer.image-only-cursor.png` |
| cursor · `composer.send` 真实发送、回执、草稿清空与重进 | PASS | `thread 415ea502-362a-45f8-b0d9-f712d7176422 · operationId a101f27f-6b68-4ffa-9ff7-91bb50222fde · messageId 37ea6509-d902-4049-92ef-1d39202c8c7c · requestId 2ccce72d2c00100bfefece5316e8a088` | `L1/worker-1/2026-12-03T15-13-37-754Z-1296149-w1-task-2/results.json` |
| cursor · `connection.reconnect` 主动重连保持原会话和草稿 | PASS | `thread f86d126a-59ae-4451-a03a-023505ee2dec` | `L4/worker-1/2026-12-03T15-28-15-693Z-1331486-w1-task-5/results.json` |
| cursor · `conversation.body` 正文与原生摘要归属一致 | PASS | — | `L2/worker-1/2026-12-03T15-25-29-018Z-1322490-w1-task-6/results.json` |
| cursor · `conversation.history` 历史分页、消息身份及首屏不变 | PASS | `thread 6f66fbfa-032e-4d8a-9da6-a2656b493689` | `L7/worker-1/2026-12-03T15-38-15-844Z-1357676-w1-task-1/results.json` · `cursor-native-history.png` |
| cursor · `execution.queue-delivery` 排队后按顺序自然发送 | PASS | `thread a5425f5f-5aa5-490d-a88d-e39cbf3840f8 · operationId 1a9c9483-65a1-4146-809c-8c351b9445e3, d7b11279-aa6f-4bd6-83a3-5e1478418483 · messageId cd5c800e-dac8-42ae-bf71-3257a03f074a · queueId f5a21fac-e3e1-4ace-8ed9-f03b662b2790 · requestId 890b9aa035e8a05d23e15deb5060a876, 9fba545ce2fb7f464d0d8730286ebc02` | `L5/worker-1/2026-12-03T15-30-17-014Z-1337981-w1-task-2/results.json` |
| cursor · `execution.steer` 生成时立即追加的原生回执 | PASS | `thread 421a7308-4433-4db8-98b1-c9152c9498e2 · operationId a22b6718-653b-4e5d-bed1-b0cabc819f93, 01b1954d-5c34-4a9e-a766-15823a06cd23 · messageId 88080b80-c2ce-4b41-b1dd-a259c99f3553 · queueId 191cc6b4-97e4-4489-9066-5d98f08d9399 · requestId 0c0a8373fbcfeb2c1d5d4c38d4fb1425, cab3ed5fc3b390f610bd61ff90683750` | `L5/worker-1/2026-12-03T15-30-17-014Z-1337981-w1-task-8/results.json` |
| cursor · `execution.stop` 原生生成中停止并恢复可编辑 | PASS | `thread a5872f6f-ac5b-45a0-82a0-a52cc767aa2e · operationId 6b335dfd-6b3c-46b5-be1c-5cedf66f6724, 17d0bc73-513c-42b4-975a-02fb1dcb0243 · messageId 4af544fe-42e1-42e0-90e1-f45585c29468, 73bfa8a1-f23f-4e54-9bd3-8435a349106d · requestId 4edd9b21f438ab634728610dae0d7ca0, bac2c38ece83403c91be9335cb362947` | `L5/worker-1/2026-12-03T15-30-17-014Z-1337981-w1-task-5/results.json` |
| cursor · `models.change` 切换模型并读回、恢复 | PASS | — | `L3/worker-1/2026-12-03T15-26-03-928Z-1323951-w1-task-4/results.json` |
| cursor · `models.effort-roundtrip` 思考强度往返与原生回执 | PASS | `thread f9c4e1ea-4a0e-44bf-9c4d-eca33aba1664` | `L3/worker-1/2026-12-03T15-26-03-928Z-1323951-w1-task-9/results.json` |
| cursor · `models.fast-roundtrip` 原生 Fast 开关往返与签名回读 | PASS | `thread fb9a67b9-c586-493c-8451-173e3cc6b9e2` | `L3/worker-1/2026-12-03T15-26-03-928Z-1323951-w1-task-6/results.json` |
| cursor · `models.read` 模型、强度和权限原生菜单 | PASS | — | `L2/worker-1/2026-12-03T15-25-29-018Z-1322490-w1-task-12/results.json` |
| cursor · `overview.card` 折叠卡片打开、返回、展开摘要 | PASS | — | `L2/worker-1/2026-12-03T15-25-29-018Z-1322490-w1-task-3/results.json` |
| cursor · `qa.desktop-native-permission` 桌面原生权限读取与安全候选切换 | BLOCKED · 原生会话没有独立权限选择器 | `thread 96044fb8-e262-45e3-84bb-481d3ead6ff9` | `L12/worker-1/2026-12-03T15-42-18-262Z-1370589-w1-task-1/results.json` · `qa.desktop-native-permission-cursor.png` |
| cursor · `qa.file-attachment` PWA 文件附件入原生消息 | PASS | `thread 6c4f56af-66a7-45c1-aff8-c40154c286ee · operationId 44b430d1-f08b-493b-82e4-6e922303106e · messageId b81579b5-310a-4ffa-8939-541964d35c45 · requestId 7cfba9bd85df5479ebba9c79a1411435` | `L6/worker-1/2026-12-03T15-34-55-568Z-1350438-w1-task-2/results.json` · `pwa-file-attachment.png.png` |
| cursor · `qa.pwa-approval` 确认单次原生操作或如实缺少样本 | BLOCKED · 原生回合未产生可实际审批的卡片 | `operationId 79684f37-ec5a-4742-a19b-2c63ab0274e0 · messageId d5473317-6aff-4be4-924b-4e54abcf560c · requestId bb00b12e8af25cf96ac3e3b2f6e3c90f` | `L11/worker-1/2026-12-03T15-40-52-772Z-1366708-w1-task-2/results.json` · `qa.pwa-approval-cursor.png` |
| cursor · `qa.reopen` 卸载页面再打开恢复原会话与聊天视图 | FAIL · 重新打开后恢复原会话与聊天视图 | `thread e2fd72f8-80b8-4720-b5ad-8982b2fb7d96` | `L4/worker-1/2026-12-03T15-28-15-693Z-1331486-w1-task-2/results.json` · `qa.reopen-cursor.png` |
| cursor · `questions.answer` 真实问题、切换保留和回答 | FAIL · 返回 A 后恢复原生问题超时（20000ms） | `operationId da5a44d7-d09a-4328-858a-add78632d429 · messageId 89712c6b-8c1b-4c08-bd53-00999ae09f1b · requestId e0c0cf1847671a4234d4776543a32857` | `L9/worker-1/2026-12-03T15-39-18-432Z-1360679-w1-task-1/results.json` · `questions.answer-cursor.png` |
| cursor · `sessions.native-created` 空会话有原生 ID、持久记录和电脑端目录入口 | PASS | `thread e32d209b-2f6a-42aa-9537-d898e0640d3c` | `L4/worker-1/2026-12-03T15-28-15-693Z-1331486-w1-task-8/results.json` |
| devin · `composer.attachments-and-errors-cross-agent` 多图取消及明确发送拒绝后保留正文与附件 | BLOCKED · Devin 原生输入框就绪及图片计数变化缺少可重复的发送前拒绝样本 | `thread 01a23c8c-6313-7052-9161-eda1fdcf46ed` | `L6/worker-1/2026-12-03T15-34-55-568Z-1350438-w1-task-6/results.json` · `composer.attachments-and-errors-cross-agent-devin.png` |
| devin · `composer.image-only` 纯图片发送有缩略图和确定回执 | PASS | `thread acp/devin-cli/healthy-xenon · operationId c27d4804-5a85-4952-99e7-d16340e740f9 · messageId acp3 · requestId 966060efdfd814d1913c9e3cb4dbf225` | `L1/worker-1/2026-12-03T15-13-37-754Z-1296149-w1-task-3/results.json` |
| devin · `composer.send` 真实发送、回执、草稿清空与重进 | PASS | `thread acp/devin-cli/healthy-xenon · operationId c89093e5-0d49-4a54-8626-77e53c47543d · messageId acp0 · requestId cac4a924bf89f5bef63d9a9e5ea43e19` | `L1/worker-1/2026-12-03T15-13-37-754Z-1296149-w1-task-3/results.json` |
| devin · `connection.reconnect` 主动重连保持原会话和草稿 | PASS | `thread acp/devin-cli/dorian-hydrant` | `L4/worker-1/2026-12-03T15-28-15-693Z-1331486-w1-task-6/results.json` |
| devin · `conversation.body` 正文与原生摘要归属一致 | PASS | — | `L2/worker-1/2026-12-03T15-25-29-018Z-1322490-w1-task-7/results.json` |
| devin · `conversation.history` 历史分页、消息身份及首屏不变 | PASS | `thread acp/devin-cli/extreme-telephone` | `L7/worker-1/2026-12-03T15-38-15-844Z-1357676-w1-task-2/results.json` |
| devin · `execution.queue-delivery` 排队后按顺序自然发送 | BLOCKED · Devin devin-cli: 当前原生输入框未提供排队 | `thread acp/devin-cli/three-gondola` | `L13/worker-1/2026-12-03T15-42-42-431Z-1372123-w1-task-1/results.json` |
| devin · `execution.steer` 生成时立即追加的原生回执 | FAIL · Devin 追加仍属于原生运行中的同一轮 + actual - expected  + '01a23c8a-69c0-728b-ad32-e2b23d9c8853' - '01a23c8a-63e1-736e-b23d-99d290de28a2'              ^  | `operationId 8492626c-dbfd-43a8-b535-251cbf97aa67, edc3319c-fb6a-482d-a456-79713ada86db · messageId acp0, acp1 · requestId b31c12f7fa772e548e5e1b9df9c86f88, 8423e3d8b3c80da0f6da74fa717053a3` | `L5/worker-1/2026-12-03T15-30-17-014Z-1337981-w1-task-9/results.json` · `execution.steer-devin.png` |
| devin · `execution.stop` 原生生成中停止并恢复可编辑 | FAIL · 原生状态回读确认停止，不能以自然结束通过 | `operationId bc3cbe48-dae1-453a-9df2-7a86832bf0d3 · messageId acp0 · requestId 9a11bd6d1db3cd36c78bff2c6139e118` | `L5/worker-1/2026-12-03T15-30-17-014Z-1337981-w1-task-6/results.json` · `execution.stop-devin.png` |
| devin · `models.change` 切换模型并读回、恢复 | PASS | — | `L3/worker-1/2026-12-03T15-26-03-928Z-1323951-w1-task-5/results.json` |
| devin · `models.effort-roundtrip` 思考强度往返与原生回执 | PASS | `thread acp/devin-cli/steel-button` | `L3/worker-1/2026-12-03T15-26-03-928Z-1323951-w1-task-10/results.json` |
| devin · `models.fast-roundtrip` 原生 Fast 开关往返与签名回读 | PASS | `thread acp/devin-cli/puzzle-muenster` | `L3/worker-1/2026-12-03T15-26-03-928Z-1323951-w1-task-7/results.json` |
| devin · `models.read` 模型、强度和权限原生菜单 | PASS | — | `L2/worker-1/2026-12-03T15-25-29-018Z-1322490-w1-task-13/results.json` |
| devin · `overview.card` 折叠卡片打开、返回、展开摘要 | PASS | — | `L2/worker-1/2026-12-03T15-25-29-018Z-1322490-w1-task-4/results.json` |
| devin · `qa.desktop-native-permission` 桌面原生权限读取与安全候选切换 | BLOCKED · 原生会话没有独立权限选择器 | `thread acp/devin-cli/thoughtful-workshop` | `L12/worker-1/2026-12-03T15-42-18-262Z-1370589-w1-task-2/results.json` · `qa.desktop-native-permission-devin.png` |
| devin · `qa.devin-profile-fallback` Devin 原生能力表缺失时的实际回退 | BLOCKED · 专用 QA 原生会话实际返回能力表，未改写产品状态制造回退 | `thread acp/devin-cli/fanatical-rhinoceros` | `L4/worker-1/2026-12-03T15-28-15-693Z-1331486-w1-task-10/results.json` · `qa.devin-profile-fallback-devin.png` |
| devin · `qa.file-attachment` PWA 文件附件入原生消息 | PASS | `thread acp/devin-cli/prickle-tortoise · operationId 60a3b756-9e73-48de-bd56-8632d81cd5f6 · messageId acp0 · requestId 0a7682e6b8a3cb466d101e8f2ad31e42` | `L6/worker-1/2026-12-03T15-34-55-568Z-1350438-w1-task-3/results.json` · `pwa-file-attachment.png.png` |
| devin · `qa.pwa-approval` 确认单次原生操作或如实缺少样本 | FAIL · 所选项目超时（20000ms） | `thread acp/devin-cli/grape-moral` | `L11/worker-1/2026-12-03T15-40-52-772Z-1366708-w1-task-3/results.json` · `qa.pwa-approval-devin.png` |
| devin · `qa.reopen` 卸载页面再打开恢复原会话与聊天视图 | FAIL · 重新打开后恢复原会话与聊天视图 | `thread acp/devin-cli/sunrise-sunday` | `L4/worker-1/2026-12-03T15-28-15-693Z-1331486-w1-task-3/results.json` · `qa.reopen-devin.png` |
| devin · `questions.answer` 真实问题、切换保留和回答 | PASS | `thread acp/devin-cli/sulfuric-event · operationId 6f31ade9-d92e-4826-9bd0-be1279839eb7 · messageId acp0 · requestId 95b40cbcede5e8472d0e11f0c1f6a159` | `L10/worker-1/2026-12-03T15-40-25-875Z-1365809-w1-task-1/results.json` |
| devin · `sessions.native-created` 空会话有原生 ID、持久记录和电脑端目录入口 | PASS | `thread acp/devin-cli/quilled-princess` | `L4/worker-1/2026-12-03T15-28-15-693Z-1331486-w1-task-9/results.json` |
| 全局 · `connection.ready` 原配对认证及实时连接 | PASS | — | `L2/worker-1/2026-12-03T15-25-29-018Z-1322490-w1-task-1/results.json` |
| Fusion · `fusion.create` 独立项目启用并打开主工作台 | PASS | `thread 01a23c7b-7024-77b1-867b-7c78d16007ae` | `L1/worker-1/2026-12-03T15-13-37-754Z-1296149-w1-task-4/results.json` |
| Fusion · `fusion.dispatch` 子任务、审阅和交付真实闭环 | FAIL · Fusion 已创建子任务超时（113681ms）；最后状态 {"status":"running","tasks":{"done":0,"total":0,"running":0},"works":{"done":0,"total":0},"busy":true} | `operationId af5f58d3-cbf5-41a5-9c32-9f14d179d73b · messageId 01a23c7b-7024-77b1-867b-7c78d16007ae:user-message:2a8d44f3-5cc7-46ab-840f-14d9d8f033dc · requestId 708c07105df2daa3b51dde1b4f8da6e8` | `L1/worker-1/2026-12-03T15-13-37-754Z-1296149-w1-task-4/results.json` · `fusion.dispatch-shared.png` |
| 全局 · `runner.cleanup` 清理本轮资源 | FAIL · [{"thread":"01a23c8a-9fdb-7553-b045-b9a0d3b9d3eb","error":"控件 [data-ov=\"proj\"][data-id=\"9c2edc937b8afeb7\|[\\\"codex\\\",\\\"\\\",\\\"/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-30 | — | `L5/worker-1/2026-12-03T15-30-17-014Z-1337981-w1-task-10/results.json` |
| 全局 · `runner.restore` 恢复配对浏览器原现场 | FAIL · [{"restore":"恢复原可见视图超时（20000ms）"}] | — | `L7/worker-1/results.json` |

NUC 自动化场景汇总 18 PASS、5 FAIL、2 BLOCKED。曾因测试工具前置或额外断言失败、但有定向复验证据的，阅读同类后续条目。

| 软件 / 步骤 | 结果 | 原生 ID 或操作 ID | 原始证据 |
| --- | --- | --- | --- |
| claude · `claude.native-next` Claude PWA 追加与原生同轮终态 | BLOCKED · 原生轮次已完成，本轮未产生指定工具批准边界 | `operationId f0720495-e2a7-4549-bfae-6f4f7b2d2a32 · messageId 0d2b7868-11be-46d0-866c-103b2ad506ed · requestId 1160a851-9be9-4568-9dfa-968715b5be49` | `N1/worker-1/2026-12-03T15-14-43-716Z-490373-w1-task-1/results.json` · `claude.native-next-claude.png` |
| claude · `claude.session` Claude 配对目录打开原生会话 | PASS | `thread 0b7e7106-12fb-42f4-98d3-b65eb24f71d2` | `N1/worker-1/2026-12-03T15-14-43-716Z-490373-w1-task-3/results.json` |
| claude · `composer.image-only` 纯图片发送有缩略图和确定回执 | PASS | `thread b5b754e1-8c03-49b9-b2d1-3ed3f5913d8b · operationId 7f4a1128-f896-4f5a-97d5-bfbc6dd5dc26 · messageId c69afe1d-5ebe-4c76-a875-7afa8381ed63 · requestId 98d7033d-f3a0-4350-9c60-c26c15a0007b` | `N2/worker-1/2026-12-03T15-18-07-027Z-491348-w1-task-1/results.json` |
| claude · `composer.send` 真实发送、回执、草稿清空与重进 | PASS | `thread b5b754e1-8c03-49b9-b2d1-3ed3f5913d8b · operationId 47fba5c9-f5a5-4753-9c8b-6be9689ae0ce · messageId a3af8278-29da-4849-837d-8b480253b1cd · requestId 15cad960-2b83-4a46-bd52-2bcc203828c7` | `N2/worker-1/2026-12-03T15-18-07-027Z-491348-w1-task-1/results.json` |
| claude · `connection.reconnect` 主动重连保持原会话和草稿 | PASS | — | `N2/worker-1/2026-12-03T15-18-07-027Z-491348-w1-task-8/results.json` |
| claude · `conversation.body` 正文与原生摘要归属一致 | PASS | — | `N2/worker-1/2026-12-03T15-18-07-027Z-491348-w1-task-14/results.json` |
| claude · `execution.queue-delivery` 排队后按顺序自然发送 | FAIL · 该会话实际发出排队请求超时（20000ms） | `operationId f2d49244-1822-4bc3-8687-298bf7726aaf, 8393d9dd-66f2-42a1-9066-94b0e4f471fe · messageId 9de8dd9c-2045-47dc-b79d-c0d5db16e111, c2a1c6f5-0ca1-4bc9-a7d6-2ec5fc4f6014 · requestId 1d394c22-f679-4a9e-8f96-77bf49ac2218, e9f548a8-a2f1-4f80-bd72-fa13fd7602d0` | `N2/worker-1/2026-12-03T15-18-07-027Z-491348-w1-task-3/results.json` · `execution.queue-delivery-claude.png` |
| claude · `execution.stop` 原生生成中停止并恢复可编辑 | PASS | `thread 3c88db69-7a7a-4810-b70a-205a083119d6 · operationId e168240f-cd2f-44d3-a525-931c3af6ad4e, a2505975-5784-4964-ba16-bb5698ad24ad · messageId 83eb86a7-91d0-44ee-ad0f-72d39f5702f5, 286a1388-5995-4e92-ae47-e6194c8024e5 · requestId 99de6e44-11d4-4c49-a548-1a0fba543246, 2b19daf1-b1cf-49a0-b62e-a99152fa6fa8` | `N2/worker-1/2026-12-03T15-18-07-027Z-491348-w1-task-2/results.json` |
| claude · `models.change` 切换模型并读回、恢复 | PASS | — | `N2/worker-1/2026-12-03T15-18-07-027Z-491348-w1-task-9/results.json` |
| claude · `models.effort-roundtrip` 思考强度往返与原生回执 | FAIL · 只使用本轮归属确认的原生会话 | — | `N2/worker-1/2026-12-03T15-18-07-027Z-491348-w1-task-10/results.json` · `models.effort-roundtrip-claude.png` |
| claude · `models.read` 模型、强度和权限原生菜单 | PASS | — | `N2/worker-1/2026-12-03T15-18-07-027Z-491348-w1-task-15/results.json` |
| claude · `overview.card` 折叠卡片打开、返回、展开摘要 | PASS | — | `N2/worker-1/2026-12-03T15-18-07-027Z-491348-w1-task-13/results.json` |
| claude · `qa.claude-controlled-queue` Claude 受控原生待批期间 queue | PASS | `thread f31ac42b-25b7-4b1c-9f85-f018e66589d9 · operationId d914f3d7-b346-43ef-b991-89e6d833d7c1, 05106dc5-4037-4b89-8149-ccbd325d1271 · messageId 54536f55-1f90-4c03-b09c-ed2ef7152195 · queueId d0583fac-d8d4-4bb7-b23f-8b21092d7586 · item permission:2c2a165f-0589-41ba-bfd7-d15dad6358ff · requestId 1b74a23c-cb23-4046-a2cd-f2bbbb105802, d0583fac-d8d4-4bb7-b23f-8b21092d7586` | `N7/worker-1/2026-12-03T15-35-02-817Z-499277-w1-task-1/results.json` |
| claude · `qa.claude-controlled-steer` Claude 受控原生待批期间 steer | PASS | `thread 143fc35a-58d6-4035-a7e0-8105d04cb46d · operationId 9ba84b10-e423-4146-b1ad-f7496ca6ab1c, 52994f4b-67a4-40f5-9ffd-7ca04ca7ed90 · messageId e9fc1274-1fcf-43ea-bae7-8ac77ad29dee · queueId 7f245168-bc62-4f25-aa72-205a7a96c758 · item permission:b782ba48-a4af-4694-ac9e-04eaff257d45 · requestId 55408c9f-54a4-4812-a7f6-6696102281f7, 7f245168-bc62-4f25-aa72-205a7a96c758` | `N7/worker-1/2026-12-03T15-35-02-817Z-499277-w1-task-2/results.json` |
| claude · `qa.claude-effort` Claude effort 原生菜单读取与两档回读 | PASS | `thread 89150176-046c-43ca-913b-a9f5c4ecc748 · operationId cce3cc77-1cb9-4175-ad59-d282f9303ef5 · messageId 6b0c3e5f-c129-4802-bcb2-965331c6ed8c · requestId a7ab1ba4-4f87-4595-9540-a98f4957b973` | `N5/worker-1/2026-12-03T15-29-56-484Z-496836-w1-task-2/results.json` |
| claude · `qa.claude-fast` Claude Fast 候选读取和受支持时的切换 | PASS | `thread e63b3646-41a1-49bc-8eab-6ffec8a5b97e · operationId 7b1bf1d5-de4b-453e-9747-2cb62063422c · messageId 75ed1c37-64f5-4cfd-8fc5-de1674b02279 · requestId d5409d81-dcca-44d1-b001-df2b6d825ef5` | `N5/worker-1/2026-12-03T15-29-56-484Z-496836-w1-task-3/results.json` |
| claude · `qa.claude-mention` Claude 文件补全进入原生提示 | PASS | `operationId b6848929-f53a-444e-9ceb-6cfa7ca7ad97, b61b2b39-e7f3-4547-818e-eb2a8900d4dd · messageId 21a28dde-a71c-4359-91c0-37f3e74e1c59, 27b1c37e-8b07-4ff0-b9a2-3edb42eb8308 · resultId msg_011Chf2M1vwT8t9pube2b3bu:0 · requestId c382ee2e-427a-4a16-be37-8a79ad76faaa, c278bcdd-19b8-461f-8157-b7f2a19a6505` | `N3/worker-1/2026-12-03T15-24-12-601Z-494865-w1-task-1/results.json` · `claude-file-reference.png.png` |
| claude · `qa.claude-permission` Claude 权限设置原生读取切换恢复 | PASS | `thread 32b172cf-4dd2-4d01-b0fc-3d1cb0214ec1 · operationId e9084833-8b64-4a3e-86e5-9c0fa328c3d8 · messageId 61ebe765-8929-4cce-8ebc-959e82f31035 · requestId a008d161-4c14-4280-b021-86cfecfd7b97` | `N5/worker-1/2026-12-03T15-29-56-484Z-496836-w1-task-4/results.json` |
| claude · `qa.file-attachment` PWA 文件附件入原生消息 | PASS | `thread def6a5bd-3710-472f-9363-bd53b7da95b3 · operationId e794e503-e2ec-4369-a189-e73ca486ab69, 1b2c560a-9296-4a48-9380-0be025986f4f · messageId 57a1f1a8-6489-478e-9f7c-3f7619db4a8d, 867e4a2c-c9b1-479f-8b19-8c9e0eaf9a0b · requestId 2c48d0bc-22e3-4390-8496-87c0169e087c, 6a843007-4bac-4170-9fa1-8af468e13544` | `N3/worker-1/2026-12-03T15-24-12-601Z-494865-w1-task-3/results.json` · `pwa-file-attachment.png.png` |
| claude · `qa.pwa-approval` 确认单次原生操作或如实缺少样本 | PASS | `thread 00764822-b71f-4cc8-8d8d-9c257a194f0f · operationId 99dd3ab6-0d11-46f4-a8a6-d5f521c12c00 · messageId 864e4ab7-54df-479e-b768-21a12a55928e · item permission:e35dded1-e5ab-4a28-aa50-c80e33600f7b · requestId de27b80a-841d-4a43-a09d-43cd7b939358` | `N3/worker-1/2026-12-03T15-24-12-601Z-494865-w1-task-4/results.json` · `pwa-native-permission.png.png` |
| claude · `qa.reopen` 卸载页面再打开恢复原会话与聊天视图 | FAIL · 自动恢复同一原生会话和视图超时（20000ms） | `operationId 7785a0f6-f922-4dfd-8656-0091c45367c6 · messageId 48c43c5a-b603-4bdc-a567-3fad417fa90c · requestId 2a97fa8d-832a-416b-bd63-9044aa83ef33` | `N5/worker-1/2026-12-03T15-29-56-484Z-496836-w1-task-1/results.json` · `qa.reopen-claude.png` |
| claude · `questions.answer` 真实问题、切换保留和回答 | FAIL · 原生问题卡片实际可见 | `operationId 9eb32c2d-db36-4c8f-ad84-10107cef3950 · messageId c8bf3a88-57cd-4598-becf-533e6926c0e4 · requestId cb792810-c314-4d82-80a1-b4cd700e5218` | `N2/worker-1/2026-12-03T15-18-07-027Z-491348-w1-task-4/results.json` · `questions.answer-claude.png` |
| 全局 · `connection.ready` 原配对认证及实时连接 | PASS | — | `N1/worker-1/2026-12-03T15-14-43-716Z-490373-w1-task-2/results.json` |
| Fusion · `fusion.create` 独立项目启用并打开主工作台 | FAIL · Fusion 主会话首屏超时（20000ms） | — | `N4/worker-1/2026-12-03T15-28-03-630Z-496471-w1-task-1/results.json` · `fusion.create-shared.png` |
| Fusion · `fusion.dispatch` 子任务、审阅和交付真实闭环 | BLOCKED · 依赖场景 fusion.create 的状态为 failed | — | `N4/worker-1/2026-12-03T15-28-03-630Z-496471-w1-task-1/results.json` |

证据目录索引

- L1 `/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-13-37-754Z-linux-1296149`
- L2 `/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-25-29-018Z-linux-1322490`
- L3 `/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-26-03-928Z-linux-1323951`
- L4 `/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-28-15-693Z-linux-1331486`
- L5 `/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-30-17-014Z-linux-1337981`
- L6 `/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-34-55-568Z-linux-1350438`
- L7 `/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-38-15-844Z-linux-1357676`
- L8 `/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-38-44-162Z-linux-1359284`
- L9 `/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-39-18-432Z-linux-1360679`
- L10 `/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-40-25-875Z-linux-1365809`
- L11 `/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-40-52-772Z-linux-1366708`
- L12 `/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-42-18-262Z-linux-1370589`
- L13 `/home/lihe/adxr_ws/src/remote-agent/_shots/browser-tests/2026-12-03T15-42-42-431Z-linux-1372123`
- N1 `/home/oem/atest/ra-v566-nuc/_shots/browser-tests/2026-12-03T15-14-43-716Z-linux-490373`
- N2 `/home/oem/atest/ra-v566-nuc/_shots/browser-tests/2026-12-03T15-18-07-027Z-linux-491348`
- N3 `/home/oem/atest/ra-v566-nuc/_shots/browser-tests/2026-12-03T15-24-12-601Z-linux-494865`
- N4 `/home/oem/atest/ra-v566-nuc/_shots/browser-tests/2026-12-03T15-28-03-630Z-linux-496471`
- N5 `/home/oem/atest/ra-v566-nuc/_shots/browser-tests/2026-12-03T15-29-56-484Z-linux-496836`
- N6 `/home/oem/atest/ra-v566-nuc/_shots/browser-tests/2026-12-03T15-32-41-922Z-linux-498375`
- N7 `/home/oem/atest/ra-v566-nuc/_shots/browser-tests/2026-12-03T15-35-02-817Z-linux-499277`

#### 收尾

自动化逐项记录所拥有的会话、工作台和窗口。lihe 原自动清理漏掉的隔离 Codex B 已通过 `48889611-ab20-48a8-87cd-1f134cc01780` 补归档，两条跨入口测试会话已归档，失败 Fusion 工作台已明确停止和移除。两台只关闭本轮的独立 Chrome 窗口，保留 QA profile 与取证。正式 lihe PID 1259652、NUC PID 485883，收尾时两台 `NRestarts=0`。浏览器关闭记录分别位于 `/home/lihe/adxr_ws/src/remote-agent/_shots/b202ee3-browser-accept-20261203/browser-closed.json` 和 NUC 的 `/home/oem/atest/ra-v566-nuc/_shots/b202ee3-browser-accept-20261203/browser-closed.json`。回归 303 项通过，六项静态检查通过。本轮没有发布。

## 运行时状态与重启恢复

- 运行时清单见 runtime-state.md（历史路径 `runtime-state.md`）。任务行、归属、原生绑定、审批与取消栅栏以及待派意图已持久化。连接、回调、锁和调度投影仍按原生状态重建。
- 启动时逐软件执行一次原生占用核对，复用运行中的证据判定，核对结束后唤醒该软件的队列。已派发但未确认的任务只读原生，不重发。没有终态证据的空闲会话、已脱离的原生查询、归属变化及核对不到的中断提交释放容量并保留 UNKNOWN 原因。已存在的 UNKNOWN 跳过自动恢复。尚未跨过派发边界的持久意图继续按原 ID 和现有授权排队。
- 持久取消请求先读取同一原生回合。已中断则补记 CANCELLED，证据缺失且期限已过则降为 UNKNOWN，尚在期限内则重新设置原期限。Claude 队列为脱离旧 SDK 查询的已提交记录持久化 UNKNOWN 原因，保留接收证据；正常回合记录精确终态证据，旧的接收回执继续可读。
- 隔离子进程回归实际发出 SIGKILL，重启后覆盖提交已完成、提交无证据、运行、脱离、空闲无结果、等待审批、已取消与取消无证据、排队以及已有 UNKNOWN。断言容量、原任务 ID、原生待办 ID 和发送次数。Claude 队列夹具补验磁盘降级、既有接收回执和精确终态证据。
- 离线回归 304 通过、0 失败。syntax、imports、page-exports、protocol、app-shell、arch 全部通过。验证环境使用隔离 HOME 和原生夹具。正式 3939 未参与。
- 本地实现提交为 `2aa2210`、`b68a808`，运行时源指纹为 `feeb33115fd474ea1cac5735d355a33189b17d76bb23f25d5dcf9c7207f35887`。

## 任务处理结构化诊断

- MCP 任务按原 task ID 持久化轨迹，PWA 发送按原 operation ID 持久化。记录派发、会话选择、基线、原生写入、回执匹配、状态变更、审批、取消及对账。任务的提交、审批、取消和对账 operation ID 可以定位到同一条任务轨迹。PWA 停止请求在原生回合和会话都唯一匹配时并入原发送轨迹，其余控制请求各自保留。发送前被停止或断开时，原发送轨迹会记录取消原因。PWA 队列接收通过普通队列 ID 表达，只有取得原生证据时才标注原生队列 ID。
- 记录保存在 RA 数据目录的 `task-diagnostics/traces.sqlite`。每条轨迹最多保留 96 个事件，每个候选 ID 列表最多显示 16 项。前几日记录按 UTC 日归档，最多保留 14 个 UTC 日。中继启动与每小时维护，写入时也会跨日清理。提示词、回复正文、工具参数、附件、文件路径、认证凭据和原始异常文本均不进入轨迹。回执错误保留经过白名单筛选的原因码。
- MCP 通过 `ra_read` 的 `read_task_diagnostics` 查询，`params` 指定 `task_id` 或 `operation_id` 之一。PWA 在「菜单 → 应用设置与帮助 → 开发者模式 → 任务诊断」查看，默认填入该设备最近一次 PWA 发送的操作 ID。两处均按已配对设备归属读取，查询不触发原生调用。历史任务只会出现启用诊断后新增的事件。
- Devin 续写夹具覆盖输入未提交、发送控件禁用、handler 拒绝、已调用 handler 却读到文本不符的消息。轨迹分别指出实际 renderer 分支、门禁、已调用的 handler、读到的消息 ID 和排除原因；断言仍只尝试一次提交。Claude 夹具覆盖认证失败和取消延迟，能从原操作 ID 看出 SDK 中断应答、期限到达、转 UNKNOWN 与后续补记原生 CANCELLED 的顺序。
- 新增诊断存储、Devin 回执、PWA 配对查询及停止关联共 4 个离线用例，并扩展现有 Claude 用例。回归 **308 通过，0 失败**。syntax、imports、page-exports、protocol、app-shell、arch 全部通过。前端本地候选版本为 v567，正式 3939 未参与验证。
- 本地实现提交为 `c050b6f`、`150bfa7`、`b94e1b0`、`77d88a9`、`809de04`、`a918928`。运行时源指纹为 `d919f24075766d9e71aed66ad8516bfb27b7e2b15f3b96bb8912395e5f0af433`。

## MCP 实机验收脚本与双机试跑 · 2026-12-03

仓库入口为 [scripts/acceptance/run.mjs](../../scripts/acceptance/run.mjs)，用法与部署接口见 README（历史路径 `../../scripts/acceptance/README.md`）。脚本调用配对中继的 `ra_read` 与 `ra_control`，每次写入前保存稳定 client request ID 和 operation ID，未知回执按原 ID 读取。各软件各用单独的隔离 Git 项目。队列核对原生运行和真实入队，审批只批准可逐字匹配的本轮命令，历史按唯一标记和可见原生消息 ID 核对。退出码 0 为核心项通过，1 为核心项失败，2 为核心项阻塞，3 为连接、身份或 runner 故障。部署脚本可用 `--core` 选择确认门禁，用同一 run-id 的 `--phase before-restart` 与 `--phase after-restart` 核对外部重启前后。

| 目标 / 软件 | 新建 / 续写 | 排队 | 审批 | 运行中取消 | 设置读写 | 历史 / 归档 / 容量 |
| --- | --- | --- | --- | --- | --- | --- |
| lihe Codex | PASS / PASS | **FAIL** | PASS | PASS | PASS | PASS / PASS / PASS |
| lihe Cursor | **BLOCKED** `native_window_not_ready` | BLOCKED | BLOCKED | BLOCKED | BLOCKED | BLOCKED / 无 QA 会话 / PASS |
| lihe Devin | **BLOCKED** `native_creation_window_missing_or_ambiguous` | BLOCKED | BLOCKED | BLOCKED | BLOCKED | BLOCKED / 无 QA 会话 / PASS |
| NUC Claude | PASS / PASS | PASS | PASS | PASS | PASS | PASS / PASS / PASS |

OpenCode 纳入脚本用例矩阵。两台能力表都返回 `native_api_unavailable`，本轮实机指定的软件范围未包含 OpenCode。当前 runner 对该前置条件记 BLOCKED。正式中继未切换版本或重启。

- **Codex 排队失败**。在隔离项目新建后台线程 `01a23e2b-38db-7690-b63a-6768310fe901`。任务 `21317f1c-c9ad-4b06-a656-8df3f51d56f2` 原生进入 RUNNING。按项目调用 `submit_task when=queue`，带读回的模型 `gpt-6.2-sol` 与 effort `low`。任务 `9d5182cf-c6aa-450c-8b5e-2a9be0efe91a`、操作 `ebadc65a-4db5-5776-8eab-ddb6eda0616e` 返回 `{"state":"FAILED","error":"no_reusable_session","reason":"tuple_unconfirmed","thread_id":"","native_message_id":""}`。既有会话的显式续写队列方式此前也返回 `native_session_claimed`，对应操作 `8f0b5eb5-e53b-53e3-8ea6-89fad361ea9a`。第三轮核心门禁实际返回 1。
- **Codex 审批和取消**。任务 `89f03868-f615-4c37-b6e6-c272d0f2f407` 读到 native WAITING 请求 `codexr-a12b7bf698a3771540d664d546dfaf299d39da4cded3d77d30fd1628711e661c`，批准操作 `851fb347-1010-51f3-8054-66bb44f48347`，最终 `approval_response.state=CONFIRMED`、`outcome=answered`、任务 COMPLETED。运行任务 `85f66ac4-f7d4-4713-8255-140d5c3cecb2` 的取消操作 `7fd7edf9-ea88-5aab-8650-2b43da52fbba` 从 RUNNING 收敛到 `CANCELLED/native_turn_interruption_confirmed`。effort 从 `low` 切到 `medium` 并恢复 `low`，两次原生读回均一致。
- **NUC Claude**。同一会话 `2c654094-1f4a-4c3e-85db-016d54735e3a` 中，任务 `7687426c-8cce-4545-b9d5-4c3af0a29ba3` 首次回执 QUEUED，随后发送一次并完成。任务 `4f97e237-d2ae-46ce-84c4-ab56c7bcd5e4` 观察到审批请求 `5cb15806-aa15-429f-91a1-6273793bf63d`，批准后确认并完成。60 秒命令任务 `7bdeb5ec-9eca-458c-9381-cb357ee4a9be` 的取消操作 `fa57e48a-cba5-52b0-8ea9-60f486e7542d` 回执为 `RUNNING`、`cancel_requested=true`、`cancel_waiting.reason=native_tool_exit`，原 ID 随后达到 `CANCELLED/native_turn_interruption_confirmed`，结果 ID `11f1e007-0431-46a6-a749-10b69c44cdab`。定向设置任务 `d9948c53-1d77-4f86-953d-c4488adcc2f2` 的会话权限从 `default` 切换至 `plan` 并恢复，门禁退出 0。
- **历史与收尾**。已部署的 Claude 历史响应只有 role/text。将原始实机响应按修正后的规则复核，5 个标记均可唯一定位用户消息和回复，见 `nuc-b562/history-readback.json`。首轮 JSON 保留严格要求历史携带 ID 时的旧脚本 FAIL。两台本轮建成的 3 条 Codex 与 2 条 Claude 会话均归档。四个指定软件最后均 `{"in_use":0,"available":3,"complete":true}`。
- **重启门禁**。lihe 能对原 5 个 Codex 任务执行 `before-restart`，读取原终态并核对所有软件容量为空，退出 0。运行代际为 `192bd6d076244a7ba6abed9d6dfe908a`，PID 1259652，`NRestarts=0`。两台正式中继的 `after-restart` 实机结果为 BLOCKED。离线夹具通过独立启动代际验证了前后核对，并断言没有新增派发。
- **证据与验证**。五轮的 JSON、Markdown 和原键账本，以及 lihe 的重启前检查点均在 实机证据（历史路径 `../../_shots/mcp-acceptance/evidence/`） 下。首轮和定向复测单独保留，覆盖脚本对 native queue 路由、旧版设置菜单和 Codex 命令批准引号的调整。全量回归 310 通过、0 失败。syntax、imports、page-exports、protocol、app-shell、arch 全过。
- 本地实现提交为 `d8a20a9`，验收工具指纹为 `3e8682ef15e358632faf89979f60d85569b8df558445ab0eeacd05ad47cde191`。

## 状态判定时间窗与多入口并发

审计基线为 106e4ce。时间窗与写入顺序清单（历史路径 `timing-audit.md`） 记录状态影响、默认值和可调参数。共享模块集中 98 个预算、轮询或重试参数。RA_TASK_TIMING 接受 JSON，保留原默认值和现有的取消、占用环境变量。Fusion 增加独立的有限补证据窗口。

- 多入口对同一原生会话的写入使用共同占用。PWA、MCP、Fusion 在锁内复查归属，停止时重读准确回合。显式持久队列在冲突时保留原任务 ID，随后只提交一次。并发夹具还验证同一 Codex 线程的桌面和后台归并、其他会话可独立执行、已拒绝的动作不变更审批或取消账本。
- MCP 任务的 UNKNOWN 记录包含阶段、来源、原因和已知配置窗口。ra_read 的 list_task_unknown_sources 按当前配对设备和可选 app 读取聚合。当前不再 UNKNOWN 的任务不计入汇总，原有诊断在账本中保留。旧记录显示 legacy。
- OpenCode 在精确原生用户消息已出现时可早于 HTTP 返回确认。迟到回执沿提交 fence 结算。取消与审批的迟到读回只对原操作登记的观察生效。Devin 的发送预算在观察到原生 handler 后按既定窗口计算。无法精确归属的旧历史保持原有保守读回。

### 2×、5×、10× 慢响应

共享读回策略夹具覆盖 99 个组合，包括五个软件的创建、发送、停止、审批和提问，以及已声明的插话、排队。首次截止处只有无关联或无匹配证据，精确回执到达后每个组合都结算，最终误判 UNKNOWN 或 FAILED 均为 0。该矩阵使用合成证据。下表右侧另列实际驱动代码接入的原生形态夹具。

| 软件 | 共享组合 | 驱动定向路径 | 首次结果与后续证据 | 最终误判 UNKNOWN / FAILED |
| --- | ---: | --- | --- | ---: |
| codex | 21 | App Server 提交 | UNKNOWN，迟到原 RPC 回执后 ACKNOWLEDGED → COMPLETED | 0 / 0 |
| cursor | 21 | 同 generation 的排队提升 | 保留原队列 ID，原生回合读回后确认插话 | 0 / 0 |
| devin | 21 | 已有会话草稿就绪和提交 | 只调用一次 onSubmit，原生消息确认后完成 | 0 / 0 |
| claude | 21 | SDK 长回合取消 | RUNNING → 期限耗尽时 UNKNOWN → 原 aborted_tools 证据后 CANCELLED | 0 / 0 |
| opencode | 15 | HTTP 挂起时的 SSE 回执 | 精确原生用户消息先到即 ACKNOWLEDGED。另有先 UNKNOWN 后无需外部读请求就转 COMPLETED 的用例 | 0 / 0 |

Fusion 观察另覆盖 2×、5×、10× 的原回执。在首个窗口到期后保持原 attempt 观察，精确证据到达即结束。软窗口后仍缺证据时有固定终点。驱动定向用例覆盖表中的路径，每个驱动的其余动作由共享矩阵和既有回归覆盖。

最终离线回归 331 通过，0 失败。syntax、imports、page-exports、protocol、app-shell、arch 全部通过。驱动外专属分支仍为 5 处白名单，入口直接导入 42，20 个动作统计均在基线内。本轮验证使用隔离 HOME 和夹具。

最后一个产品提交为 d3c72ea，运行时源指纹为 37f2c432bd2e39b0f8f52eb7ba711ba803845e0c64db95521adb640a99ffc4aa。

## 外部软件兼容性探测

- [外部接口清单及版本证据](external-contracts.md) 收录五个软件的 DOM、React、SDK、CLI 和传输协议。历史验收缺少原生版本号的项目没有补填精确版本。运行时版本表只将确切证据覆盖的动作列为已验证。
- Cursor、Devin、Codex 窗口首次连接和 renderer 重建时检查已存在的控件、模型入口和方法。未挂载的控件显示 `degraded`，明确缺失的接口显示 `unsupported`。探测不会聚焦窗口、打开菜单或提交内容。
- Codex App Server 和 OpenCode 复用已有 RPC／HTTP／SSE 观察，Claude 从当前 SDK 导出、选定 launcher 的 `--version` 以及正常 Query 初始化和回调取得证据。未使用的写动作保留待观察原因。未验证版本和兼容性告警不会成为新的派发门槛。
- `list_app_capabilities` 新增 `compatibility.actions` 和 `compatibility.transports`。现有派发能力字段保留，明确的兼容性异常和未验证版本按观察记录告警。
- 新增 9 个离线用例，覆盖 Cursor 与 Devin 的提交接口缺失、未挂载的 Devin、Codex 版本与传输聚合、Codex RPC 变形、OpenCode 读取端点变化、Claude SDK 和 CLI 的互相独立以及新旧中断能力。夹具检查告警、回执和探测期间零原生提交。
- 离线回归 340 通过，0 失败。syntax、imports、page-exports、protocol、app-shell、arch 全部通过。page-exports 仍为 196，arch 仍为 5 处已审分支、42 处直接导入，20 个动作统计都在基线内。本轮未进行实机验收，正式 3939 未操作。

最后一个产品提交为 `2162b691488b7aef7f105607a66370096ff0adee`，运行时源指纹为 `49667cc93131440abc5e0e32b9b28b4ae7fe9dcb010a2dbe79d55371522686ae`。

## 部署流程入库与网络暴露复查

- 部署器与操作说明（历史路径 `../../scripts/deploy/README.md`） 支持正式脏工作树的补丁切换和 NUC 的本地提交检出。切换单元核对指纹、补丁 SHA-256 和适用性、任务台账及服务代际，为源码与中继数据写备份，并在候选指纹与六项检查通过后重启指定单元。确认期限可配置，证据和日志写入数据目录。核心验收失败、显式回退或确认超时走对应回滚路径。自动补丁回滚使用已应用正向补丁的精确逆操作。
- 可选 MCP 门禁调用现有 acceptance runner，原样传入核心项选择和原启动代际的检查点。用新 InvocationID 核对原任务和容量后，再执行独立的候选验收。正式切换和用户会话未参与本轮离线验证。
- 提供 lihe、NUC 和 OpenCode 的 systemd 用户单元模板。启动器从白名单构建环境，OpenCode 模板仅监听 loopback。模板通过本机 systemd-analyze verify 静态核对，未在正式环境安装。
- 主线迁移方案（历史路径 `mainline.md`） 记录现场 Git 状态、干净工作树测试和原路回滚路径，并列出清理前需要归档的工作树和分支。网络暴露面（历史路径 `network-exposure.md`） 逐项记录 HTTP／WS 路由、公开发现和认证边界、NUC 临时隧道的风险与收紧方式。
- 修复了 HTTP 和 WebSocket 错误可越过单请求边界、文件响应流错误及空媒体读取问题。匿名配对失败保留来源限频，但不再消耗全局 TOTP 额度。公开 OAuth 登记和授权页满额时，优先回收未完成配对的旧记录，保留已授权客户端和已送机主审核的事务。
- 新增 13 个离线用例，覆盖源码切换、回退、验收代际和参数传递、白名单环境及网络失败边界。回归 353 项通过，六项 check 全部通过。page-exports 为 196，arch 仍为 5 处已审分支、42 处直接导入和 20 项动作统计。

最终产品提交为 aa5ee0d6e66858ccd7b8c584451c21e0e0b1df9f，运行时源指纹为 2b597cc7e41d02f500a754f4fb5b94d79421c2cedb0bcac34c36a99824442bc1。本轮没有切换或重启正式 3939，没有推送。

## 数据留存与清理 dry-run

- 数据清点及保留规则（历史路径 `data-retention.md`） 记录 lihe 数据目录、ASR、测试材料、图片、MCP 操作收据与请求 ID 和 UNKNOWN 热账本。可重复执行的只读清点入口为 scripts/data-retention.mjs --dry-run。正式目录只读取，报告写入修复工作树的 _shots/data-retention-20261203。
- 现场有 6.28 GiB 两份经过 SHA-256 校验的独立下载待审核删除，14.68 GiB 已禁用语音环境和三个旧测试目录待审核归档。验收证据、身份、配对、用户历史、上传与所有原 ID 去重围栏均保留。16 条 UNKNOWN 没有达到归档条件。
- 候选支持 UNKNOWN 冷账本按原任务 ID 只读查询。归档不占用调度、不会参与恢复或触发原生观察。MCP 提供当前设备留存计数和只读语音运行态。新入口尚未上线。本轮没有执行归档、搬移、删除或正式服务操作。
- 新增 6 个离线用例，覆盖文档引用固定、只读扫描、下载校验、UNKNOWN 策略、内容完整性、所有权与只读查询和语音 worker 观察。离线回归 359 项通过，六项 check 全部通过，arch 指标保持在基线内。

最后一个实现提交为 115f34dddb8d6525f48117e8e64843293bc63424，运行时源指纹为 0c2bdbd240e0072e504f9b13d2a9a1bc990999ef7b2c46554cbee53cb1712642。

## v567 双机上线与在线复测 · 2026-12-03 PST

仅将 origin/repair/v566 从 b202ee3 推送到 90563c66。两台切换前的旧运行时指纹均为 c9d1d388e6c0009ede0e19befd321402e41f83b21538f6f2b4278098492308bc，完整任务账本无在途，容量记录五个软件均为零。两台由独立 systemd 用户单元执行，六项 check 全部通过。NUC 先以检出模式切换，Claude 核心项通过后，lihe 才用补丁模式切换。lihe 补丁排除 Markdown，正反向 apply --check 均通过。

两台最终 HTTP 版本为 v567，运行时指纹均为 `0c2bdbd240e0072e504f9b13d2a9a1bc990999ef7b2c46554cbee53cb1712642`。下列时间为日志原文 UTC。

| 主机 | 稳定记录与最终状态 | 确认日志 |
| --- | --- | --- |
| lihe 正式 3939 | `2026-12-04T02:02:32.468Z STABLE pid=2563558 boot=e9a0727ca85b4cc1a1d875e383d07390 restarts=0`，最终 `ActiveState=active`、`NRestarts=0`。 | `2026-12-04T02:19:49.260Z CONFIRMED 0c2bdbd240e0072e504f9b13d2a9a1bc990999ef7b2c46554cbee53cb1712642` |
| NUC 3939 | `2026-12-04T01:59:54.065Z STABLE pid=593541 boot=3b3191ba65ad46aca0741ed3b67dab63 restarts=0`，最终 `ActiveState=active`、`NRestarts=0`，工作树 HEAD 为 `90563c6686c33c80ed8f39f2d1e07d0da5336685`。 | `2026-12-04T02:20:15.981Z CONFIRMED 0c2bdbd240e0072e504f9b13d2a9a1bc990999ef7b2c46554cbee53cb1712642` |

lihe 确认文件和日志位于 `/home/lihe/.agent-remote/deploy/release-o1kfxC/{confirm,switch.log}`。NUC 位于 `/home/oem/.agent-remote/deploy/release-2JSaNl/{confirm,switch.log}`。lihe 正向补丁 SHA-256 为 `1c033e43f4139cf59b1b0884d7ae14527b13848541d782ccdb81e8034ea59589`，反向为 `f79c7ab75b376ae995772f6c693c6a48edca3b35046341d5d9a00884891db499`。两台在各自确认期限内核对了确认文件、指纹、服务和 HTTP 状态，没有发生自动回滚。

### 在线复测回执

| 项目 | 原任务和操作 ID | 实际结果 |
| --- | --- | --- |
| NUC Claude 前台 Bash 审批后取消 **PASS** | 任务 `ec171500-0090-454d-852d-26abdf8077c1`，发起 `851ce36b-23b7-4406-8ec1-b4bccbc79f16`，审批请求 `c1dfc8ca-ae72-40df-a1f5-242ca36085b9`，审批操作 `a519d374-a0e2-42ce-b7a8-9106312a9e63`，取消 `d89f8a9a-ad3d-4891-8ea8-32175ececad3` | 60 秒前台 Bash 的原生权限等待后，`approval_response.state="CONFIRMED"`、`evidence.method="canUseTool"`、`evidence.outcome="answered"`。批准后读到 `RUNNING`。取消回执的核心字段为 `{"state":"RUNNING","cancel_requested":true,"note":"native_cancel_requested_unconfirmed","cancel_waiting":{"reason":"native_tool_exit","detail":"等待工具结束"}}`。结果 `{"state":"CANCELLED","note":"native_turn_interruption_confirmed","native_result_id":"e031dec9-388e-45c2-9aca-a0bde3b88553"}`，距取消操作开始 352 ms。采样无 UNKNOWN。 |
| lihe Codex 后台新建、续写与对账 **PASS** | 锚点 `a289661d-af38-42c3-bde3-47d144a53d0d`，操作 `db3d5ef9-5561-418c-a8dc-5f78ab199960`。续写 `bb62bb9d-9a82-41a3-b9e0-06da6f978d4a`，操作 `608e6035-5f5a-4b39-824a-49bf4ce11f01`。对账操作 `a554b1ad-b9a8-4370-8d3f-058a069e30d2`。 | 原线程 `01a23ecd-ccb6-7450-8de7-049d8c01145b`。锚点和续写均由 ACKNOWLEDGED 转 COMPLETED，输出为 `RA_90563C66_CODEX_ANCHOR_OK` 和 `RA_90563C66_CODEX_CONTINUE_OK`。续写 `reason="explicit_continuation"`，原锚点对账 `state="COMPLETED"`。 |
| lihe Devin 免审批续写 **PASS** | `eaff9cba-ec54-4581-8da9-b37b9fde89ef`，操作 `37cea176-7296-45b2-a6a7-517300cf68f3` | 在 native-final-devin 的 `acp/devin-cli/bevel-reptile`，`reason="explicit_continuation"`，`{"state":"COMPLETED","output":"RA_90563C66_DEVIN_NOAPPROVAL_OK","native_message_id":"acp57","native_result_id":"acp59"}`。原生提交证据 `{"branch":"shared_acp","draft_ready_at":1796350595362,"handler":"onSubmit","handler_called_at":1796350595362,"accepted_at":1796350595644,"native_message_id":"acp57"}`。 |
| lihe Devin 需审批续写 **FAIL** | `ba66c223-2b81-41e9-9b93-a7cc8f17019d`，操作 `da71962e-3c40-4049-863c-3e5a2aa51176`。第二次 `6e5ce12c-3efa-41ff-89bb-a601911bab38`，操作 `cadcf4a3-c87e-4e8c-a031-77e19550586e`。 | 首次 `{"state":"FAILED","error":"native_devin_submission_not_triggered","native_submit_observation":{"branch":"shared_acp","failure_reason":"input_empty"}}`。输入框残留 QA 草稿，第二次 `{"state":"FAILED","error":"native_window_busy_waiting_or_draft"}`。两条均未产生原生消息 ID 或 UNKNOWN。这一轮未走到 WAITING 和 approve_task。 |
| lihe Devin 切回原会话前的定向尝试 | `bfb2a5f0-1a71-4d57-a370-f703245b6a0b`，操作 `d86363c5-be9f-4a41-a306-e6994ec23712`。 | 窗口原先显示 three-gondola，针对 bevel-reptile 的续写回执为 `{"state":"FAILED","error":"native_project_context_mismatch"}`。切回 bevel-reptile 后取得上面的免审批 PASS。 |
| lihe Cursor 续写 **BLOCKED** | 未取得可核对的任务 ID。 | Gemini 回报 `native_window_not_ready`。窗口仍在浏览器验收目录 native-permission-reading。本轮没有送达或完成证据。 |

### 能力与容量

lihe 由 Gemini 已配对设备 `22b59edc` 提供在线结果。进一步从两台独立配对入口复核容量，五个软件均为 `{"in_use":0,"available":3,"complete":true,"unknown_in_use":false}`。Gemini 核对本轮无新增 UNKNOWN。

- `list_app_capabilities.compatibility` 返回 Codex CDP 扩展 `26.1120.50957` 和 App Server，Cursor CDP `3.24.9`，Devin CDP `3.12.59/1.141.2`，Claude SDK `0.3.334`、实际 CLI `2.1.146`、捆绑 CLI `2.1.334`。OpenCode 为 unavailable。
- `list_task_unknown_sources` 回执为 `{"total":0,"sources":[],"complete":true,"invalid_record_count":0}`。该结果属于 Gemini 当前配对设备。
- `get_data_retention_stats.tasks` 回执为 `{"hot_records":9,"hot_unknown":0,"archived_unknown":0}`。
- `read_task_diagnostics` 返回完整轨迹。Codex 锚点 `a289661d-af38-42c3-bde3-47d144a53d0d` 有 19 条事件，Devin 任务 `ba66c223-2b81-41e9-9b93-a7cc8f17019d` 有 18 条事件。

用户明确要求在记录 Devin 审批未完成和 Cursor BLOCKED 的情况下保留两台部署。两台均已确认。Codex 临时线程 `01a23ecd-ccb6-7450-8de7-049d8c01145b` 的归档操作 `475723f1-b5ed-48c9-8aa0-d1b6110070f6` 返回 `{"state":"SUCCEEDED","result":{"ok":true}}`。NUC Claude 临时线程 `c6db6223-9fb9-44a9-ab89-157a52ee4a01` 的归档操作 `04c840bf-1e89-441c-aa9c-14c37dcfac78` 返回 SUCCEEDED，部署核对终端已关闭。

原始记录位于 lihe `~/atest/ra-v566-delivery/` 的 `90563c66-nuc-receipts.json`、`90563c66-lihe-gemini-ledger.json`、`90563c66-final-receipts.json` 与两台的 `90563c66-{lihe,nuc}-switch.log`。只读接口和 Cursor 的现场摘要来自 Gemini。未重发失败任务。

### v567 验收缺陷本地修复

本轮以 `17861718` 为起点，参考 v538 `a488b50e`。正式验收回执仍对应已部署的旧版本。产品候选为 v568，未进行正式环境切换。

| 项目 | 原始回执与定位 | 本地修复和回归 |
| --- | --- | --- |
| Codex MCP 排队 | `9d5182cf-c6aa-450c-8b5e-2a9be0efe91a` 自动路由返回 `no_reusable_session/tuple_unconfirmed`，显式续写操作 `8f0b5eb5-e53b-53e3-8ea6-89fad361ea9a` 返回 `native_session_claimed`。两条可在 `_shots/mcp-acceptance/evidence/lihe-rev3*` 和原操作归档核对。Git 历史显示 `52c5ba1c` 引入自动选路的完整原生模型和 effort 核对，也把同设备的排队占用豁免限定在自动路由。`4c4c1afb` 为部分驱动引入空闲派发，Codex 未接入。两处条件在 `9078d24` 已存在。旧的 PWA 原生排队 PASS 覆盖另一入口。 | `421fdaa9` 接入持久化空闲队列，容量满前绑定候选线程。唯一的同项目在途候选可延后核对模型和 effort，开始前重新确认。原任务 ID、线程、顺序和单次写入通过回归。 |
| Fusion 新工作台 | lihe 工作台 `7455a9ac-2975-43cc-87f6-5037e0f428a6` 的 Codex 主线程 `01a23c7b-7024-77b1-867b-7c78d16007ae` 原生档案显示，`ra_fusion_read` 和 `ra_fusion` 已被发现，三次只读调用原生完成，其中包括模型目录。首个写动作 `create_work` 所在的执行批次在 199.8 秒后中止，没有已完成的写工具项，Fusion 命令和任务均为零。因此没有到达子任务派发或回调。NUC 工作台 `b972684f-18d9-4952-9585-058d14a23b72` 的浏览器原报告 `/home/oem/atest/ra-v566-nuc/_shots/browser-tests/2026-12-03T15-28-03-630Z-linux-496471/worker-1/2026-12-03T15-28-03-630Z-496471-w1-task-1/results.json` 显示「Claude Code 会话已不存在，请刷新列表」。Claude SDK 预留 UUID 要到首轮才写入，普通 PWA 发送也缺少该工作台的 MCP 参数。 | `c01feecb` Claude 首屏接受同项目同 UUID 的 Fusion 预留绑定，首次 PWA 发送沿用已登记的 controller 配置与身份。Codex 对已到达的 MCP 请求补充对原生轮次及 exact tool call 的有界回读，并验证替换轮次不会认领。Codex 旧现场写请求卡住的具体原生原因，仍需上线后用原生写请求及审批日志核实。 |
| PWA 冷重开 | 四款软件的 `qa.reopen` 原始记录显示签名、应用选择及线程已恢复，正文视图仍为 `conversation=false`。现有首屏逻辑只在通知或用户选定默认进入聊天时触发正文。 | `0b52aaad` 记住上次实际展现的视图，经原有选会话和 ready 门禁打开已配对电脑的原线程。用户显式选择的默认入口及通知优先。回归覆盖冷启动、回概览、显式入口和通知。 |
| Devin 续写、停止和插话 | `ba66c223-2b81-41e9-9b93-a7cc8f17019d` 回执 `shared_acp/input_empty`，`6e5ce12c-3efa-41ff-89bb-a601911bab38` 回执 `native_window_busy_waiting_or_draft`。前者只有在所选编辑器与预期草稿核对通过后，才会到 Send 控件的空输入标记检查。停止操作 `bc3cbe48-dae1-453a-9df2-7a86832bf0d3` 未确认。插话操作 `edc3319c-fb6a-482d-a456-79713ada86db` 取得新消息 `acp1`，原生轮次却发生变化。 | `22bcebaf` 仅让经同一 Slate 编辑器确认的原草稿越过过时的空标记，真实禁用与请求归属检查仍有效。草稿保留，发送只调用一次。共享 ACP 停止通知等待同轮原生终态。立即追加取原生消息所属轮次，区分同轮和下一轮。三个新增用例覆盖审批等待、次轮回执、停止通知无返回值。 |
| Codex 跨入口取消 | `487c9351-ffa9-43fb-8008-827752289821` 与原取消操作 `6f8e87fc-0ca4-46a0-abcf-4d2c35234ae7` 返回 `task_project_changed`。账本中会话目录和上层 Git 作用域分开保存。旧 QA 目录已清理，现场 Git 标记在发送后有无变化无法追溯。 | `e6ea989b` 取消与原生终态观察核对原任务的精确目录，会话和轮次仍由驱动验证。上层 Git 根只用于派发作用域。回归覆盖无独立 Git 根启动、祖先作用域变化后按原 ID 中断。 |
| Cursor 问题卡与纯图片 | 提问操作 `da5a44d7-d09a-4328-858a-add78632d429` 切回原线程后仍未显示待答卡。纯图片操作 `1ae8d3d2-4ec1-4d9a-834c-300883e78e60` 取得原生用户消息 `f6b6d499-30d9-4f91-a8c8-8ec9655e3b37`，120 秒无终态。原会话在本机只读数据中未找到，无法核实当时模型是否已返回。同线程问题投影依赖瞬时 action manager，纯图发送回执原先没有要求验证图片数量。 | `009a0976` 问题卡由当前线程的原生待办与对应 bubble 决定。纯图片提交绑定实际附件，新原生消息须含对应图片数量。原生同轮最终输出及完成时间已确证时可结束陈旧的 generating 投影。回归拒绝未终止、待审批、异轮或无原生完成时间的结果。 |
| 交接 | v567 已部署记录中原有的「lihe 登录 Claude 后补测」待办已过时。 | 更新 HANDOFF，Claude 只在 NUC 验收。 |

全量 `npm run test:regression` 为 368 通过、0 失败。syntax、imports、page-exports、protocol、app-shell、arch 全过。产品指纹为 `c12431011141acb62d6505207bebf7b2b30957dbf0ffcf9cffb6e8042e858376`。Fusion 写调用与 Cursor 原始纯图终态须在获批上线后复测。

### v568 双机上线与复测

lihe 正式 3939 与 NUC 3939 均运行 `54a2cf4f`（v568），运行时指纹为 `f58b60281402896994d8b51e672b8dbd1cde3b5db9b61a52b8756fb4780ca6f0`。本轮只验收，未修改产品源码、重启中继、切版或回滚。原始回执及诊断轨迹保存在 lihe 的 `~/atest/ra-v566-delivery/54a2cf4f-accept-receipts.json`。

| 中继 | 确认原文 | 复测状态 |
| --- | --- | --- |
| lihe | `2026-12-04T04:13:24.729Z CONFIRMED f58b60281402896994d8b51e672b8dbd1cde3b5db9b61a52b8756fb4780ca6f0`（`~/.agent-remote/deploy/release-zfeNCW/switch.log`） | `remote-agent.service` active，PID 2847256，NRestarts=0，boot `956933c8023e4b9eb4c9719423e34bb2` |
| NUC | `2026-12-04T04:08:58.515Z CONFIRMED f58b60281402896994d8b51e672b8dbd1cde3b5db9b61a52b8756fb4780ca6f0`（`~/.agent-remote/deploy/release-OZGUBe/switch.log`） | `ra-nuc-relay-v566` active，PID 625931，NRestarts=0，boot `a2a3a14c95b94d7c89d275273ee86de7` |

lihe 分别用 `~/atest/v568-accept/{codex,cursor,devin}` 的新 Git 项目，NUC 用 `~/atest/v568-accept/claude`。MCP 写操作使用稳定的 `client_request_id`。遇到 UNKNOWN 沿原操作 ID 查询，没有重发。浏览器入口和部分原生动作的阻塞范围如下。

| 项目 | task_id / operation_id | 结果和回执关键原文 |
| --- | --- | --- |
| 1. lihe Codex MCP 自动排队 **FAIL** | 失败任务 `e6330eed-c6de-47ab-a96e-f42051fa913b` / `583254e0-d100-4a93-9523-f1bf42926c62`。在途前置任务 `b9617e38-b2e3-4681-a272-263a87da633e` / `6a86a547-6e6f-4032-a16e-eb261d86664a`。 | 先在隔离项目启动一个约 75 秒的前台任务，读到 RUNNING。以同项目、已读出的模型 `gpt-6.2-sol` 和 effort `low`，提交 `when="queue"`，省略线程及 `continue_task_id`。原始提交、`get_task` 和 `operation_status` 均为 `{"state":"FAILED","error":"no_reusable_session","reason":"tuple_unconfirmed","thread_id":"","native_message_id":""}`。派发停在 `preflight`，无原生写入。 |
| 1. lihe Codex 同线程显式排队 **PASS** | `8f7b40c4-4ca1-4e01-89a6-a609476dc68b` / `d091435e-d488-4318-8628-50df6c9ad157`。 | 在同一个前置任务仍 RUNNING 时，指定 `continue_task_id` 与 `when="queue"`。回执 `{"state":"QUEUED","reason":"explicit_continuation","note":"session_busy_or_waiting"}`。原 task_id 在同线程 `01a23f4c-3269-7d93-8fb8-3702a4c53568` 变为 `{"state":"COMPLETED","output":"RA_V568_CODEX_QUEUE_EXPLICIT_OK"}`。历史中前置用户消息时间为 `1796358321000`，唯一的排队用户消息为 `1796358403000`，顺序正确。 |
| 2. lihe Devin 隔离项目新建预检 **FAIL** | `50ed127b-5b24-4460-8164-ac2cbcf3fe3d` / `f3ed110b-8cc7-4cd6-8ee9-fe6e97034b50`。打开原生聊天面板改变前置条件后，`73b05b82-2378-4106-b5f6-bd3bba37a39b` / `7e932eef-1f1b-479b-aa4b-e81878817a26`。 | 在新 Git 项目打开精确归属的 Devin Editor 窗口 `91CFAB9D4644398292E0C5E65108A19D`。两次 MCP 新建预检均为 `{"state":"FAILED","error":"native_creation_window_missing_or_ambiguous","thread_id":"","native_message_id":""}`。已部署驱动只读检查在 `extract` 读取空转录时抛 `TypeError: Cannot read properties of undefined (reading 'length')`，调用方为 `agentStartupState`。生成脚本第 4341 行对应 `server/drivers/shared/page/chat-extract.js:9` 的 `devinData?.messages.length`，空转录对象缺少 `messages`。打开原生新聊天只出现没有原生线程及工作目录的 Cloud 草稿面板。 |
| 2. lihe Devin 需审批续写、停止、插话与草稿保留 **BLOCKED** | 无续写、停止或插话 task_id / operation_id。 | 隔离窗口没有可绑定的原生线程。没有借用原有 Devin 线程，也没有清除已有草稿。尚未实测 WAITING → approve_task → COMPLETED、停止、同轮与次轮区分，以及有草稿时的保留行为。 |
| 3. Codex、Cursor、Devin（lihe）及 Claude（NUC）PWA 冷重开、概览、通知、显式默认入口 **BLOCKED** | 未启动签名 PWA 用例，无 task_id / operation_id。 | lihe 独立 Chrome profile 按主机保护启动后，DevTools 仅在隔离回环内监听，主机 QA 连接失败。NUC 的原登记 CDP 端口已失效，守护启动器报 `APP NETGUARD: existing unprotected chrome process; close it before starting protected mode`。保留现有浏览器与配对。 |
| 4. lihe Codex 后台及 NUC Claude 的 Fusion 最小闭环 **BLOCKED** | 未取得本轮工作台、子任务及操作 ID。 | 同上，无法从隔离 PWA 新建工作台并发送控制请求。本轮没有得到 `create_work` 原生写请求、审批或回调，v567 的卡点在本版本未复现或排除。 |
| 5. lihe Codex 无独立 Git 根子项目取消 **MCP 子链 PASS，跨入口 BLOCKED** | 锚点 `cf0ef3b0-1cdf-40e6-8ac9-895ebb258930` / `7b075da5-99b4-4d82-906c-20dec1641d5f`。运行任务 `202b7739-33db-4880-98e2-b9a9ba45fd2f` / `86d3409a-0ed2-4fee-b2c5-3680805ed545`，取消 `51376f1d-5797-47b8-9a07-fef98161ab9d`。 | 原会话目录为 `~/atest/v568-accept/codex/non-git-subproject`，上层 Git 根为 `~/atest/v568-accept/codex`。续写运行后按原任务取消，读回 `{"state":"CANCELLED","note":"native_turn_interruption_confirmed","error":""}`，无 `task_project_changed`。浏览器阻塞，未覆盖 PWA 同时打开原线程的情形。 |
| 6. lihe Cursor 提问卡切回恢复 **BLOCKED** | A 提问任务 `6b7aec0e-37c3-48f0-91af-98ab2c80beb8` / `d326f484-4a17-41a7-a948-127c10627676`。B 会话 `c11505bd-f7f3-4e35-a48a-348515d232ef`，锚点 `3e3dccd7-79a4-44e8-a430-bebfc084e331` / `7b1d48ae-a2b6-44f1-b8e1-d1cc410c6cc9`。 | 隔离 Cursor 窗口已就绪。A 的原生提问用例返回 `state="COMPLETED", pending=null`，正文开头为「问卷已取消，没有收到 Blue 或 Red 的选择」，测试端未应答或取消。未取得可带着切换的待答卡，PWA 卡片恢复也未覆盖。 |
| 6. lihe Cursor 纯图片 **原生子链 PASS，PWA 待测** | 直接走 QA 窗口 renderer 的原生入口，无 MCP task_id / operation_id。请求 `f29e00de-184f-425e-8ece-024f67065b5d`，原生用户消息 `b7d2ee63-e9d4-4ef1-b12e-3a8e5d4b7f2b`，回合 `d81562a9-5148-4148-9723-25ca84d4f136`。 | A 的空输入框贴一张 PNG，触发一次 `nativeSessionAction`，返回 `true`。历史只有一条带一张图片的新用户消息。约 16 秒后读到原生 `busy=false`、`run.status="completed"`、`generation.end=1796359361708`，最终 assistant 消息 `c5714e41-e0cf-4d62-9d1c-ed82bd776102`。未覆盖 PWA 返回的终态。 |
| 7. NUC Claude 批准 60 秒 Bash 后按原 ID 取消 **PASS** | `5532fed8-5d04-4431-abe8-8364bae550ed` / `b6b2b05e-c4ef-4cbd-9749-116176d28c4d`。批准 `c64509b8-8585-4054-aacb-0b689fa2233c`，取消 `689ba426-f2b3-4848-a436-9f551ed6e7d9`。 | 使用前台 Bash 中的 60 秒 Python 等待夹具。WAITING 权限请求 `b1223c61-5458-4420-b0e1-0ec3f917e42b`，批准一次，`approval_response.state="CONFIRMED"`，证据 `method="canUseTool",outcome="answered"`。取消回执为 `{"state":"RUNNING","cancel_requested":true,"cancel_waiting":{"reason":"native_tool_exit","detail":"等待工具结束"}}`，原任务随原生证据转入 `{"state":"CANCELLED","note":"native_turn_interruption_confirmed","native_result_id":"4c84a83d-bfa3-473d-99d2-e1b8aec57ab9"}`。轨迹在取消请求开始后 49 ms 记录 CANCELLED，距原生中断应答 16 ms，没有 UNKNOWN。原始 `sleep 60` 夹具先被 Claude 工具规则拒绝，见独立任务 `df4475e2-faad-488e-a60a-83978552705f` / `96dc886f-ab76-4970-a869-469d8784b8df`。 |
| 7. lihe Codex、Cursor 普通续写 **PASS** | Codex `a34d2e4c-6871-4111-a9e7-c090a2e904cc` / `d34c742c-3f29-465d-9632-b20cf5f978c0`。Cursor `89125dba-1c74-409e-8a0b-289d3283e4f6` / `dd9452a9-1f94-4f63-aed2-a97cf2a046cc`。 | 均在原线程 `state="COMPLETED"`，输出依次为 `RA_V568_CODEX_CONTINUE_OK`、`RA_V568_CURSOR_CONTINUE_OK`。 |
| 8. 双机容量及任务 UNKNOWN 来源 **PASS** | 只读，无 task_id / operation_id。 | 两台五软件均 `{"in_use":0,"available":3,"complete":true,"unknown_in_use":false}`，无 holder。lihe 保留 10 个旧 UNKNOWN（Codex 7、Devin 2、OpenCode 1，来源 `legacy_unknown`），对比前后原任务 ID 一致。容量还显示其他设备的 6 条旧隔离记录，计数前后一致。NUC 为 0。连接器旧枚举拦住 `list_task_unknown_sources` 和 `read_task_diagnostics`，使用当前已部署实现只读访问任务账本及诊断存储，未更改认证配置。 |
| 8. 本轮会话收尾 **部分 PASS，Cursor 归档 BLOCKED** | Codex 冒烟线程 `01a23f41-74a2-79e1-b616-bc413db18d86` 归档操作 `ae3a93dc-ffef-4b01-a950-280bce4becdd`。另两条 Codex QA 操作 `71650f02-7755-4612-8a4e-fcc1bbf1817e`、`28b749be-e25a-463e-8ac1-4b74f5a85076`。Claude QA 归档 `cd050a1e-275c-482f-8fce-df40cecb8d1f`。 | 三条 Codex 和一条 Claude 归档操作均 `SUCCEEDED`。Cursor 归档操作 `e8f1c8f7-74bb-451d-85fe-e52f97079366`、`4a7ff61a-13af-4328-8dd9-5dc2c5a26f86` 按原 ID 仍为 `UNKNOWN/operation_failed`。原生只公开 `rename/delete`，两条线程原生读回 `archived=false`，保留历史。它们是会话管理操作回执，任务账本没有新增 UNKNOWN。已关闭本轮 Cursor、Devin 隔离窗口，核对原生目标消失。Claude 临时终端关闭操作 `254c9509-ab47-46c0-af67-7427e0901443` 成功。 |
| OpenCode **BLOCKED** | 无 task_id / operation_id。 | 依照验收范围跳过，未启动或修改原生环境。 |

复现优先级先看 Codex MCP 自动排队，再看 Devin 隔离窗口预检。前者在已确认同项目运行中且显式提供模型和 effort 时，仍未绑定可复用线程，显式原任务排队则可用。后者在项目归属已核实的空 Editor 窗口就产生原生探测异常，挡住后续 Devin 需审批回合的验证。Cursor 归档的能力限制及无效操作回执已单独记录。PWA 与 Fusion 的缺口需有独立签名测试浏览器后补验。

本次文档提交前的离线回归为 368 通过、0 失败，syntax、imports、page-exports、protocol、app-shell、arch 均通过。

#### v568 配对浏览器恢复后补测

两台浏览器均以独立新 profile 完成机主配对，签名连接、PWA 和 Service Worker 均为 v568，缓存与正式构建一致。lihe PID 2847256、NUC PID 625931 继续运行，NRestarts=0。本节更新上节受浏览器阻塞的用例。MCP 写操作均用稳定请求 ID。PWA 用例记录原生线程、request_id 和 operation_id。所有 UNKNOWN 只读回原请求。补测原始记录和旧记录同存于 lihe `~/atest/ra-v566-delivery/54a2cf4f-accept-receipts.json`，新增对象为 `browser_followup`。

| 项目 | 结果与原始证据 |
| --- | --- |
| PWA 冷重开 **PASS** | 四台应用用例确实离开当前文档至 `about:blank`，再进入同一测试 profile，签名连接、`viewSel`、原生线程和 `conversation=true` 均恢复。lihe Codex `01a23f69-d473-78a1-8b71-31aea75e76c2`、Cursor `70d414e9-07c8-4593-ad83-3316ac3f6575`、Devin `acp/devin-cli/flawless-cardigan`。NUC Claude `f86bfcec-642a-4639-a7e8-1925d630f4d0`，锚点任务 `2873ef8a-42c1-4dca-9487-5746d3afcddb`，操作 `4277be70-d5ef-4d7c-91c4-1cd5eb30a65b` 已完成。Claude 通用夹具无法发送给空线程，改用这条已经原生落盘的 QA 线程补证。 |
| 概览、通知、显式默认入口 **PASS** | lihe Codex 的同一隔离线程用于验证。离开聊天回概览后冷重开仍为 `conversation=false`。通过 CDP 只调整该测试 profile 的实际 `cr-start-view` 偏好，显式概览覆盖上次聊天，显式会话覆盖上次概览。用真实通知深链格式 `#win=...` 启动，优先打开原聊天。结束后恢复偏好。此项只验证深链入口，未发 Web Push。 |
| Codex 无独立 Git 根 PWA＋MCP 取消 **PASS** | PWA 先打开 Codex 后台线程 `01a23f69-d473-78a1-8b71-31aea75e76c2`，目录 `~/atest/v568-accept/codex/non-git-subproject`，Git 根在上层。锚点 `4e6e08c6-c231-4696-81f1-ad1a484dce86` / `8c4b8dd7-f345-4734-82aa-80acfbd02ee4`。运行任务 `493f2cc1-599a-4727-8864-19b063caf1b5` / `03951d05-bd5e-4f7e-8427-86ea347ee8fe`，取消操作 `9684e16c-b124-43df-ae8a-af4d26972108`。原任务 `{"state":"CANCELLED","note":"native_turn_interruption_confirmed","error":""}`。PWA 与 MCP 读到同一条原生用户消息，PWA 观察到 `running → stopped`，发出 0 条补发。截图 `cross-entry/cross-entry-cancelled.png`。 |
| Cursor 切回后原生提问卡 **FAIL** | 隔离 A 会话 `eae610be-596c-4dd6-bd0d-9cd1750630e0` 使用 Plan 发起 AskQuestion，PWA 已显示原生卡且读到原生问题身份。PWA 操作 `c90f5582-5b11-4e1b-a7d3-fbbf9be4c24f`，原生用户消息 `89dd8c4b-94ed-4e33-90ec-2e47aa30e7c4`。切到 B `047d3181-a7ce-444c-8545-72258dbb5ea5` 再返回已就绪的 A，20 秒未恢复原卡片。原文 `返回 A 后恢复原生问题超时（20000ms）`，截图 `questions.answer-cursor.png`。 |
| Cursor PWA 纯图片 **FAIL** | 会话 `5ad4a29d-ac0b-4d77-8d26-49b85097bc25`，PWA request_id `ff09cb3bdd421e873fe61733c123ddbd`，operation_id `7d5ace18-95ee-4e60-a025-2564e46ae2f0`。上传回读已显示图片缩略图，单次发送后提示「发送结果未确认：请先核对电脑端原对话，草稿已保留」。该 operation 的诊断读到候选原生消息 `d2d7811d-48dd-4579-b3b0-59db55381803`，`reason="native_candidate_attachment_mismatch"`、`image_mismatch_count=1`，最终 `readback_unconfirmed`。标准夹具按同一 operation 做原回执查询，未重发。截图 `composer.image-only-cursor.png`。前一轮原生 renderer 的纯图 PASS 仍有效，PWA 终态失败。 |
| lihe Codex 后台 Fusion **FAIL** | 工作台 `78a14a77-b1c1-4d73-93ab-27ef32908231`，后台主线程 `01a23f6d-4443-7322-b4ef-34bfef6c92b4`，PWA 发送操作 `6aa72592-6357-43fe-b83b-65d0cab62ef6`，原生 turn `01a23f6d-4fc6-7900-a9e8-24e5d27011cb`。原生已发现 `ra_fusion`、`ra_fusion_read`，只读查询成功。原生 `create_work` 调用 `call_926a0ee8710e4d4bb5cf06ff9f7fcd38` 发出后卡在原生 MCP 批准，PWA 原文 `Allow the ra-fusion MCP server to run tool "ra_fusion"?`。批准同一请求后成功登记工作 `6e6acfc0-a879-43ef-a0ae-1b5d2e0e4a01`（Fusion 命令 `7979cb15-88d3-4764-a179-bc6edc75a5af`）。继续处理了已核对的计划和派发审批。诊断含批准前置和 `approval_answered`。原生账本最后只有 `create_work, plan, plan` 三个写命令，子任务、派发登记和回调为零，未验收交付。自动用例收到 `Fusion 已创建子任务超时`，继续沿原工作台读取和批准已证明归属的原请求也未形成子任务。最后成功停止同一工作台。 |
| NUC Claude Fusion **FAIL** | 新工作台 `f99870f0-dc2b-44ae-ac5a-1f524caf8136`，绑定预留主线程 `1b591866-da59-4456-8c4f-95095a698565`。PWA 首屏 `ready=true`、`conversation=true`。首次发送 request_id `eae0feec-9f73-4cb3-ac6a-a69dc5aabfb0`、operation_id `203bab33-c0a7-450b-ab68-da6f0e2b6c88`，回执 `native-send-failed, unknown=false`，原文「Fusion 主会话的原生工具尚未就绪，请在当前轮次结束后重试」。当时 `busy=false`、无原生用户消息、正文草稿仍在，未触发子任务。工作台已由标准夹具清理。 |
| Devin 审批续写、停止、插话和草稿保留 **BLOCKED** | PWA 在独立 Git 项目成功新建 `acp/devin-cli/flawless-cardigan`，应用用了用户原有窗口 `2F5255AB…`。自动审批审查拦截了仅针对该新线程的 MCP 锚点发送，原因是窗口归属，未分配任务与操作 ID。未借该窗口绕过限制。随后在独立新 Git 项目启动本轮专窗 `1E8091320170A2D12C7C238021094B69`，项目归属已核对。空窗首次读取触发 `listedSessions` TypeError。挂载原生面板后原生建会话返回「当前 Devin 窗口没有就绪的原生连接」。点击原生 Local 选项后仍是无 ID 的 Cloud 草稿，无法取得可继续的本地会话。专窗关闭，原窗口保留。 |
| OpenCode **BLOCKED** | 沿用本轮范围，未触碰 OpenCode 环境。 |

附加截图与原始结果路径分别在 lihe `_shots/browser-tests/2026-12-04T04-56-16-698Z-linux-2943442/`、`/tmp/ra-v568-lihe-followup.OWXa9O/` 和 NUC `_shots/browser-tests/2026-12-04T05-00-41-868Z-linux-643647/`、`/tmp/ra-v568-nuc-followup.AyduX8/`。标准浏览器夹具清理了它创建的临时用例资源，包括 Cursor 提问的两个隔离会话。Cursor 日志给出原生清理成功。冷重开的 Cursor 和 Devin 线程只公开 rename/delete，保留。Codex 跨入口 QA 线程归档 `bd1ff2b6-5426-431b-bda8-9a6a427b95fd`，lihe 停止后的 Fusion 主线程归档 `4d42ab48-ad3b-4868-878f-479ebd287713`，NUC Claude 冷重开锚点归档 `f07de5b8-3882-466e-bfb2-b49205d20fe7`。本轮补测未改产品代码。离线回归 368 通过、0 失败，六项 check 全过。

两台测试 Chrome 均已关闭，lihe 独立 Devin 窗口也已关闭。最终两台五软件均 in_use=0、available=3、complete=true。前后旧 UNKNOWN 记录一致，没有新增任务 UNKNOWN。Cursor 纯图的待确认属于 PWA 操作。

#### v568 Devin 已授权线程补测

用户允许在现有 Devin 窗口 `devin:2F5255ABBFEDC89375226CB42E2F1FAA` 仅操作本轮新建的 `acp/devin-cli/flawless-cardigan`。核对线程为本地 `devin-cli/shared-acp`，原生会话目录为 `/home/lihe/atest/v568-accept/devin`。起始输入框为空、线程空闲、没有历史。以下原生补测使用独立标记和准确的会话、目录与轮次核对。未改产品源码、正式版本或原生权限设置。

| 项目 | 结果与原始证据 |
| --- | --- |
| MCP 任务锚点 **FAIL**，任务级审批续写 **BLOCKED** | 任务 `05155fc9-779c-4c0b-8e00-3bf202f40c48`，操作 `52b5d9c6-3d99-46a5-be67-31233904bb18`。回执 `{"state":"FAILED","error":"native_project_context_mismatch","native_message_id":"","dispatch_boundary":{"phase":"submit_preflight"}}`，无原生写入。只读探测确认 Editor 根仍是 `native-final-devin`，原生会话 cwd 则是独立 QA 项目。已部署 `prepareNativeView` 的桌面派发路径按 Editor 根检查并返回同一错误。未移动原窗口的项目，未取得可用于 `continue_task_id` 和 `approve_task` 的有效锚点。 |
| MCP 直发 **FAIL** | 对同一已授权空闲线程走 `send_message when=idle` 的独立样本，操作 `c7f62267-6bbd-4797-a541-0ae560876352`，回执 `{"state":"FAILED","error":"native_devin_submission_not_triggered"}`。原诊断记录 `branch="shared_acp"`、`composer_draft_ready`、`failure_reason="send_control_disabled"`，未记录 handler 调用或原生接受，历史无用户消息。随后只读采样看到草稿仍在，Send 的 `isInputEmpty=false`、`submitDisabled=false` 且按钮已启用。采样无法进一步区分拒绝瞬间是哪一项禁用标志。 |
| 草稿保护 **PASS** | 保留上例本轮写入的草稿，另发探针 `6b13c91d-3585-4e1f-b340-a63ae34e954f`，收到 `{"state":"FAILED","error":"native_window_busy_waiting_or_draft"}`。前后原草稿逐字相同，原生历史均为空。确认后只将本轮样本草稿替换为独立的原生审批测试文字。 |
| 原生单次审批 **PASS** | 在相同线程通过实际原生 Send 提交新的无副作用 `printf` 样本，原生用户消息 `acp0`、轮次 `01a23f7f-fa44-713e-ac30-5382586ec423`。MCP 只读原文显示 `waiting="[\"acp/devin-cli/flawless-cardigan\",\"22\"]"`。核对 `Exec(printf)` 及原生请求 `devin-permission:["acp/devin-cli/flawless-cardigan","devin-cli","devin-cli/22","22"]` 后，通过驱动原生回答入口只选 `Allow`，返回 `true`；原生助手消息 `acp4` 以 `RA_V568_DEVIN_NATIVE_PERMISSION_OK` 完成。该手动样本没有 MCP task_id 或 approve_task operation_id。 |
| MCP `when=now` 回执 **FAIL**，原生下一轮投递确认 | 在原生消息 `acp5` 对应的轮次 `01a23f81-1de6-70de-b214-5e1f20dce34a` 运行时，提交一次 `send_message when=now`，原操作 `65022433-52fc-4422-9e18-57b9d7bd4521`。收到 `state="UNKNOWN"`、`queued=true`、`reason="native_immediate_send_unconfirmed_still_queued"`。证据 `handler="onEnqueue"`、`native_queue_id="queued-01a23f8131da732a9cc69d883cda08fd"`。未重发；队列稍后为空，原生历史只有一条精确匹配的追加用户消息 `acp8`。驱动原生终态按 `acp8` 读回新轮次 `4b8a087d-2597-4d6d-a886-03e07dda1644` 和完成消息 `acp10`，输出 `RA_V568_DEVIN_NATIVE_STEER_OK`，因此实际为 `next_turn`。按原 operation_id 查询仍 UNKNOWN，按原队列 ID 的投递回读为 `null`。 |
| 原生驱动停止 **PASS**，任务终态投影缺证 | 独立原生样本 `acp11`，轮次 `01a23f82-9a09-73f9-9a71-094745f89c18`。使用生产驱动 `prepareDevinAcpCancel` 核对原消息、项目、活跃原生请求后停止一次。原生停止回执 `true`，约 143 ms；同回合 `cancelState` 读回 `{"active":false,"stopReason":"cancelled","request":null,"pending":[]}`。通用任务观察随后 `taskObservation=null`，`readDevinProgress` 返回 `devin_native_turn_unverifiable`。此路径没有 MCP 任务 ID，未验证 `cancel_task` 台账终态。 |

原生测试线程最终为空闲、无待处理请求，无本轮剩余运行。该会话原生只公开 rename/delete，保留历史。没有关闭用户窗口。lihe 五款软件均 `in_use=0, available=3, complete=true`，旧任务 UNKNOWN 为 10 条且来源无新增。此次 `when=now` 的 UNKNOWN 属于操作回执。lihe 服务 PID 2847256，NRestarts=0。原始回执追加到 `~/atest/ra-v566-delivery/54a2cf4f-accept-receipts.json` 的 `devin_authorized_followup`。离线回归 368 通过、0 失败，六项 check 全过。

### v568 复测缺陷修复（本地）

从原始回执和 v538 实现核对行为后分十个提交修复。双机线上仍运行 `54a2cf4f`（v568）。修复分支未上线。

| 项目 | 根因、处理与回归 | 本地提交 |
| --- | --- | --- |
| Codex 自动排队 | `e6330eed-c6de-47ab-a96e-f42051fa913b` 在项目已有活动回合时读不全模型，预检报 `no_reusable_session/tuple_unconfirmed`。从账本与原生观察确定同项目唯一在途线程，沿原任务 ID 入持久队列，空闲发送前重新核对模型和 effort；多个候选报 `ambiguous_reusable_session`。 | `08cd91e0` |
| Cursor 纯图片 | 操作 `7d5ace18-95ee-4e60-a025-2564e46ae2f0` 的候选 `d2d7811d-48dd-4579-b3b0-59db55381803` 报 `native_candidate_attachment_mismatch`，回执记录一次图片数量不匹配。改读确认用户消息的 `context.selectedImages[].path`。失败 bubble 实体已清理，夹具用同版本原生存储样本，顶层 `images: []`、`context.selectedImages` 有一张图。 | `e3521f95` |
| Cursor 提问恢复 | Plan 会话 `eae610be-596c-4dd6-bd0d-9cd1750630e0` 切到 B 再返回后丢卡。Cursor 3.24.9 会从当前 composer 的最新问答记录重建原生待办，实时待办表的 bubble 查找未覆盖此路径。恢复时沿原生后备查找，答复从同一 capability 发出。原 A/B 待办实体已清理，以同版本的原生 AskQuestion 结构和已安装实现构造夹具。 | `104ba4fc` |
| Codex Fusion | 工作台 `78a14a77-b1c1-4d73-93ab-27ef32908231` 两次派发原生工具回执分别是范围越界和 `task.scope 需要非空文字列表`，没有生成子任务 attempt。确认计划后返回允许的实际路径，帮助主控发出显式有效派发，并回归到子任务登记。v538 会话级配置只绑定 ra-fusion URL，未给写工具预授权。保留原生审批。 | `0483d805` |
| Claude Fusion | NUC 工作台 `f99870f0-dc2b-44ae-ac5a-1f524caf8136` 的预留线程在首个 SDK 查询前被要求验证工具目录。首轮真实查询携带该工作台 MCP 配置启动，已存在的线程继续验证原生工具。 | `f6538496` |
| Devin 空记录 | 补测新建在 `native_creation_window_missing_or_ambiguous` 前遇到空 transcript 和未初始化的会话列表。读取按空处理，测试覆盖两种原生记录。 | `321397bc` |
| Devin 项目作用域 | `05155fc9-779c-4c0b-8e00-3bf202f40c48` 的 editor 根与线程 cwd 不同。续写以线程原生 cwd 核对项目，保留项目、忙碌与草稿检查。 | `9aca9d47` |
| Devin 发送门禁 | `c7f62267-6bbd-4797-a541-0ae560876352` 已观测草稿，按钮短暂禁用，随后原生读回可用。只等待已确认草稿的发送控件就绪，只调用一次 handler，并保留原有草稿。 | `89a28066` |
| Devin 下一轮回执 | `65022433-52fc-4422-9e18-57b9d7bd4521` 的原生队列 `queued-01a23f8131da732a9cc69d883cda08fd` 实际投递到 `acp8`，回复 `acp10`。原队列 ID 与 ACP clientMessageId 并非同一个值。对账核对原队列、前一轮与唯一的新消息，读到同一新轮回复才记 `COMPLETED`。沿原操作 ID 只读对账，保留歧义场景的 UNKNOWN。 | `4cdefc3a` |
| Devin 取消终态 | `acp11` 的原生停止 ACK 后同轮 `active=false`、`stopReason=cancelled`，旧观察缺少 terminal。MCP 账本按同轮、原消息、取消原因与空 pending 即时确认 `CANCELLED`，夹具同时验证错轮不会使任务结束。 | `2cefa51f` |

产品提交 `2cefa51f`，运行时指纹 `ee57737c76dda7d1d583ce38f7eb0331cc61d7414d8830caa845e141cfcee34d`。每个产品提交前均跑全量回归与六项检查。最终离线回归 377 通过、0 失败，syntax、imports、page-exports、protocol、app-shell、arch 全过。下一轮实机复测沿用 v568 原始失败场景，Claude 只在 NUC 验收。

### v569 双机上线与复测

正式部署为 `43f43229`（v569），运行时指纹 `3d1e9151cbe88f95636c528f71b61fdfd05c74a6510f1d67feb450034a804568`。lihe `release-Msa2Ig/switch.log` 在 2026-12-04T06:26:46.547Z 确认保留，当前 PID 3214526。NUC `release-ZLqkrX/switch.log` 在 06:25:27.364Z 确认保留，当前 PID 681136。两台均读到 active、NRestarts=0。本轮只验收。测试项目为各自主机的 `~/atest/v569-accept/<app>`，PWA 使用已配对的独立 Chrome profile。两台均核对了运行中的 v569 页面、v569 Service Worker、缓存哈希和签名 HTTP 200。UNKNOWN 沿原 ID 对账。

原始回执保存到 lihe `~/atest/ra-v566-delivery/v569-accept-receipts.json`。截图与逐步浏览器回执在 lihe `/tmp/ra-v569-qaevidence/` 和 NUC `/tmp/ra-v569-nuc-evidence/`。只读本机实现、连接器、PWA 与原生存储证据分别标记。

| 用例 | 结果 | 任务、操作与证据 |
| --- | --- | --- |
| RA MCP 新只读动作直接调用 | BLOCKED | 两台 `describe` 返回新动作契约，直接动作仍被外层连接器拒绝，原文 `Value 'list_task_unknown_sources' not in allowed enum` / `Value 'read_task_diagnostics' not in allowed enum`。当前会话无连接器刷新入口。通过两台已部署的只读实现、以各自已配对设备核对任务和诊断。 |
| Codex MCP 自动路由排队 | PASS | 持有者 `dcecb9a8-cdba-424e-aec7-dfd61addf660` / `1a86e505-fa0f-4d78-8354-43c3046f53a1` 读到 RUNNING。不带续写 ID，以 `gpt-6.2-sol / low / when=queue` 提交 `da99fa7b-de32-48a1-a002-14b7ee86b7fe` / `5c9e498f-a597-44ca-9ef1-ecad28926715`，原文 `{"state":"QUEUED","note":"session_busy_or_waiting"}`。随后沿原 ID 到 `COMPLETED`。同线程 `01a23fc3-99d9-7482-a3f5-a33d96afb4e3` 的原生历史只有一条带队列标记的用户消息，出现在持有者完成回复之后。 |
| Cursor PWA 单图片 | FAIL | 操作 `e85420c7-bfdc-4fc2-99c3-7caa2932672c`，请求 `fa149656e5f6bc785fd05298952b62cd`，线程 `7cc1b807-1bfa-43bc-8bc0-4c122c407dbb`。原生 ACK 消息 `70b49b6b-eed7-4fb5-8668-6fdaca35fd8a`，原回执 `queued:false,text:""`，原生存储 `images.length=0,context.selectedImages.length=1`。PWA 完成检查原文「原生生成完成超时（165000ms）」，当时模型对纯图自行调用了搜索等工具，夹具发出停止。事后原生盘面为 completed，无法据此给本次正常终态判 PASS。 |
| Cursor Plan AskQuestion A→B→A | PASS | A `42ae42f4-c830-48c6-bfbe-8c85c92733d4`，B `245a993b-d501-4ab3-a217-7e3c99d4c544`。PWA 发送操作 `18846524-0798-4981-a3dc-a4a47e1bbfaf`，原生消息 `6137e918-7f58-4a40-9b29-54cf3e823b2d`。确认是同一个原生问题 ID，PWA 选择 `QA_ONE` 并提交成功，问题卡移除。 |
| lihe Codex 后台 Fusion | PASS | 工作台 `6a530819-375f-4c2e-8540-b729cea80208`，主线程 `01a23fcd-d61f-7c91-9f30-b51312e2626b`，发送操作 `cf002d15-7bc1-4fc1-bbeb-90550bcf628c`。按 6 条精确原生 MCP 请求逐个批准。工作项 `775824b7-5ab9-4d63-8f71-80e1e3623636`，子任务 `ra-v569-codex-fusion-child`，attempt `b5acb89b-2059-4d27-a2fe-3634eabfc757`。账本记录 `task_result` 已送达原主控轮，任务 `accepted`，结果 `RA_V569_CODEX_FUSION-CHILD`，工作交付 1/1，主控回 `RA_V569_CODEX_FUSION-CHILD-DONE`。 |
| NUC Claude Fusion | FAIL | 工作台 `d4e9a8d0-b813-41f5-a8de-ccd6fa39ba4f`，主线程 `c7983a49-eb99-463d-9041-43dab4dcf7e4`，操作 `7348bc0b-82f3-4c17-a5a8-2c585ff2b57b`，原生 ACK 消息 `ddaadedd-bdb2-49f2-9ee8-61f6ac6fe55d`。原生 SDK `failedMcpServers:[{"name":"ra-fusion","errorCode":"ECONNREFUSED"}]`，回环端口 37685。首次发送已过原门禁。任务和工作均为 0，没有派发、完成回调或主控验收。 |
| Devin 新建并发送 | FAIL | Restricted Mode 下 `d89f60de-cef9-4d5b-a860-ac9682a19dca` / `c5d741d4-e5f9-4f02-8ada-89d0b562db42` 返回 `FAILED/native_creation_window_missing_or_ambiguous`。只信任独立 QA 路径后，`d700cc2f-1ef8-479c-9035-61f9986c654f` / `47198ac2-4939-47c8-8f54-3446914df813` 已创建 `acp/devin-cli/obtainable-agenda`，但首次发送 `UNKNOWN/native_window_not_ready`，原 ID 对账无用户消息。独立现有会话锚点 `55da2b14-baaf-4ca3-9ce0-0f9820c1d88a` / `aad48a11-9cb9-407d-867a-52fa61933d86` 随后正常完成，证明同一线程就绪后可收发。 |
| Devin 不同 Editor 根续写 | FAIL | 新 Editor 根 `~/atest/v569-accept/devin/editor-carrier`，选中的 QA 线程原生 cwd 为 `~/atest/v569-accept/devin`。在该窗口按明确线程和原生 cwd 提交 `1573444b-8813-4c91-bce6-17e63ec5caa1` / `3998d4ef-f33b-4687-b360-1cfb5e145af0`，返回 `FAILED/native_window_not_ready`。 |
| Devin 需审批的续写 | FAIL | `8bb89853-9295-4d19-b740-6884626df7d6` / `fbc15262-68ab-424b-a799-27dce9bdea20` 返回 `FAILED/native_devin_submission_not_triggered`，`branch=shared_acp`、`draft_ready_at` 已记录、`failure_reason=send_control_disabled`。本次未到 WAITING。 |
| Devin 草稿保护 | PASS | 独立测试草稿存在时，续写 `1030bbcd-6109-4852-9962-f03703e42b8f` / `04d95e93-5540-4f7b-8334-66b86787731d` 明确拒绝 `native_window_busy_waiting_or_draft`。同窗口同线程的草稿逐字一致。之后仅清除本轮测试写入的这条草稿。 |
| Devin when=now 下一轮 | PASS，原持有任务另有失败 | 持有任务 `8061354b-285f-4b56-865e-7ada061170ae` / `55e4e6c9-26f2-4300-aad5-f51e64f11ecf` 正在运行时，操作 `57fce23f-f8d9-436d-9bb4-5596e4ea8dfa` 接受队列 `queued-01a23fcf06e4769cafe4824635670b06`。不重发，原操作变为 COMPLETED，`native_append.disposition="next_turn"`，结果 `acp8`，输出 `RA_V569_DEVIN_NEXT_TURN_OK`。前一持有任务后来为 UNKNOWN，原因 `native_occupancy_unverified`。 |
| Devin MCP 运行中取消 | FAIL | 独立 QA 线程 `acp/devin-cli/probable-lunch`，任务 `81e3afe6-1948-4612-a841-2a4c485410bd` / `283fba4e-83d9-4874-b5d6-6c52562c0ce7` 已读到 RUNNING。取消 `0f427e68-0807-482e-9a07-5cbf71fb6a17` 返回 `FAILED/operation_failed`。原任务继续 RUNNING 后自然 COMPLETED，没有 CANCELLED。 |
| NUC Claude 批准 60 秒前台 Bash 后取消 | PASS | 任务 `51bedda3-30a3-4ac1-9323-83640a328424` / `2a5a2bab-7de3-40ab-b1e9-faa8e7948876`。批准 `f1a0415f-dcea-4d66-807c-7c998677fd28` 返回 CONFIRMED、`canUseTool/outcome=answered`。取消 `d277ef73-f065-4106-964f-a7d168bc95a3` 返回 RUNNING、`cancel_requested=true`，随后原任务 CANCELLED，`native_turn_interruption_confirmed`，轨迹无 UNKNOWN。 |
| lihe Codex、Cursor 续写 | PASS | Codex `0253bcf7-eeb8-4327-8a12-a9908905da5c` / `f85cc570-e35a-4824-8d14-8b5e228d7a4e` 返回 `RA_V569_CODEX_CONTINUE_OK`。Cursor `687cad97-4faa-4a2c-8125-660f7c75e338` / `6cf0b998-3a13-4c0b-8ee9-109b1d266ee5` 在问答 A 线程返回 `RA_V569_CURSOR_CONTINUE_OK`。两项 COMPLETED。 |
| PWA 冷重开 | PASS | lihe Codex、Cursor、Devin 和 NUC Claude 均实际退出到 `about:blank` 后重新进入，回到相同线程的聊天正文。比较同一配对身份及原线程。 |
| Codex 无独立 Git 根跨入口取消 | PASS | PWA 打开 `01a23fc9-9913-76a1-9329-5dc2f68a1a78`，MCP 任务 `48ca3013-b489-4fe8-8f39-53e44ec4c1df` / `81ee7b4e-51c8-469f-9347-d5c5b8750d13` 发到 `codex/no-git-root`，Git 根在上一级。取消 `fb966f8b-e995-446f-b075-b73dc254bc72` 沿原任务到 CANCELLED。PWA 同线程观察到空闲→运行→空闲。 |
| OpenCode | BLOCKED | 按本轮范围保留原环境问题，不启动服务。 |
| 收尾容量及 UNKNOWN | 容量 PASS，UNKNOWN FAIL | 两台五个软件 `in_use=0,complete=true`，无 holder。NUC UNKNOWN 仍为 0。lihe 从 10 到 12，新增的两条均为 Devin，本轮新建发送未确认及插话前一持有任务失去终态证据。原 ID 保留。 |

两台测试浏览器标签关闭，lihe 两个专用 Devin 窗口和一个专用 Cursor 窗口关闭。Cursor 原生归档支持缺失，保留本轮隔离历史。NUC 三个 Claude QA 线程均归档，结束 QA 终端。lihe 的 Codex 队列、跨入口及 Fusion 主线程已归档。Fusion 工作台已停止且子 attempt 已结束，独立归档 Fusion 子线程返回 `session_not_found_or_ambiguous`，操作 `cdba35d0-8234-4754-9fa4-544a151390fe`。保留其原生证据。没有使用用户原 Devin 窗口。

文档提交前离线回归 377 通过、0 失败，syntax、imports、page-exports、protocol、app-shell、arch 全通过。

### v569 复测缺陷修复

修复在 `~/atest/ra-repair` 的 `repair/v566` 完成。原始证据为 `~/atest/ra-v566-delivery/v569-accept-receipts.json`。产品提交 `55aed419` 的工作树运行时指纹为 `e82ae6b83860ca8f41801e8dbbb009927caa67465433887dc7b896fd259bcf3e`，QA 指纹为 `504d2468593481c1eda79d1b5aa26195bfb1ebce13e47f7f479e6abbd2c41c5f`。v538 的原生工具和会话动作是行为基准。Claude 接入以 v566 以来已验证的 SDK 行为为基准。

| 项目 | 原始证据与根因 | 修复及新增回归 | 提交 |
| --- | --- | --- | --- |
| NUC Claude Fusion | 工作台 `d4e9a8d0-b813-41f5-a8de-ccd6fa39ba4f` 的首轮已有 ACK，SDK 对 `127.0.0.1:37685` 报 `failedMcpServers / ECONNREFUSED`。v569 由中继进程的 `FusionMcpServer.listen` 在绑定主控时启动回环监听，等 `server.listen` 成功才把 URL 交给 SDK，最后一个 lease 退出时关闭。原始采样只证明 CLI 所见回环不可达，缺少同一时刻的中继监听表和 CLI 网络命名空间记录。预留会话首轮在发现工具之前就放行用户消息，连接失败后仍会生成普通回复。 | 工作台工具改走 SDK 控制流。首轮与续轮都先校验同一查询的 SDK 工具目录，失败时在收到用户提示词前返回原因。回归覆盖隔离回环下的工具枚举和注入 `ECONNREFUSED` 后不提交提示词。修复工作树里的真实 SDK 0.3.334 与随包 CLI 也读到 `ra-fusion` 为 `connected`、来源为 `sdk`，并列出 `ra_fusion`、`ra_fusion_read`。该探针只初始化目录。 | `535c8ce3` |
| Devin 受限模式 | 原窗口探针报无就绪连接，新建任务 `d89f60de-cef9-4d5b-a860-ac9682a19dca` 返回 `native_creation_window_missing_or_ambiguous`。通用候选扫描丢弃了受限窗口，附着时的信任状态也被归到项目待定。 | 独立读取原生信任状态，创建和发送均可返回 `native_workspace_untrusted` 和信任目录提示。夹具证明创建及发送没有执行原生写入。 | `74be564f` |
| Devin 新建首发及不同 Editor 根的续写 | `d700cc2f-1ef8-479c-9035-61f9986c654f` 的 `submit_preflight` 已有原生会话 ID，历史无新用户消息。`1573444b-8813-4c91-bce6-17e63ec5caa1` 的独立窗口报告原生 cwd 正确。旧路径对当前视图要求模型控件，选择后只检查一次发送就绪。 | 对精确会话的原生 composer 做有界读回，继续以会话 cwd 校验项目。发送栅栏前的已知拒绝可记失败。夹具模拟选择后 composer 延迟挂载、无模型选择器，验证只打开一次，且未读取 Editor 根。 | `454f78f6` |
| Devin 需审批续写的发送控件 | `8bb89853-9295-4d19-b740-6884626df7d6` 的 shared ACP 草稿已确认，约两秒后报 `send_control_disabled`，无 handler 调用。历史回执合并了 React `submitDisabled`、DOM `disabled` 和 `aria-disabled`，无法区分现场具体标志。 | 记录 `disabled_by`，草稿确认后等待同一控件就绪，默认最多四秒，回执观察覆盖该等待。夹具让 `aria-disabled` 在 2.75 秒解除，并确认只调用一次原生 handler。 | `6c4e0284` |
| Devin 运行中取消 | `0f427e68-0807-482e-9a07-5cbf71fb6a17` 失败发生在 `cancel_preflight`，原生回读随后仍显示精确回合运行。能复现的源码冲突是窗口独占租约会被 PWA 普通读租约拒绝，历史回执未保留具体占用者。 | 取消沿账本持有同一会话写锁，用兼容的窗口租约保护精确原生停止。夹具持有 PWA 读租约，核对一次原生 stop 及原任务 `CANCELLED`。 | `1f1df3c7` |
| Devin 下一轮追加后的原任务 | `8061354b-285f-4b56-865e-7ada061170ae` 的原生用户消息 `acp3` 在下一轮晋升后退出最新用户投影。原追加操作已完成，原任务因缺少观察进入 `UNKNOWN/native_occupancy_unverified`。 | 用原消息和原 ACP 回合核对其自身完成证据，结果限制在独立后继轮之前。夹具在无原生完成证据时保留原任务状态，补齐证据后只接受原回复。 | `55aed419` |
| Cursor 归档能力 | v538 和 v569 原生菜单均只提供 rename/delete。MCP 过去会先查会话再尝试归档。 | 能力表声明 `archiveSession=false`，MCP 直接返回 `FAILED/native_session_archive_unsupported`。PWA 沿用原生动作列表。夹具验证窗口已关闭时也不会查询或执行归档。 | `cfc91288` |
| Cursor 纯图验收 | `e85420c7-bfdc-4fc2-99c3-7caa2932672c` 已 ACK 同一条无文字、单图片的原生消息。模型自行调用工具，165 秒后的验收停止发生在正常终态检查完成之前。现有回执不能确定 PWA 曾在正常完成后仍显示运行。 | 专用会话先固定模型只回复标记且不调用工具，第二次发送仍是纯图。夹具要求原消息包含一张图、对应回复出现在下一用户消息之前、PWA 空闲。同步修正浏览器验收入口的旧 Codex 模块路径，`--list` 可加载纯图用例。 | `90beaf51` |
| Fusion 子线程归档 | `cdba35d0-8234-4754-9fa4-544a151390fe` 走通用会话目录，目录主动排除 Fusion worker，原生线程仍由 attempt `b5acb89b-2059-4d27-a2fe-3634eabfc757` 绑定。 | 从已结束的 attempt 和唯一原生绑定定位子线程，校验窗口、项目和权限，再调用原生归档。夹具用空目录复现原入口，验证错误窗口和未授权调用被拒绝，重复查询同一归档结果无第二次原生写入。 | `2ea6ac22` |

全量离线回归 386 通过、0 失败，新增 9 条回归。syntax、imports、page-exports、protocol、app-shell、arch 六项全部通过。本文记录的是本地修复和验证，lihe 与 NUC 的正式中继仍按上节记录运行 v569。后续实机核验需覆盖 NUC Claude 首轮工具调用、Devin 真实控件与停止、Cursor 纯图正常完成。


### agy 接入

第一阶段从 `d900ac22` 开始，在 `repair/v566` 接入 Antigravity CLI。前端候选为 v570，运行时指纹 `3c875cdbf0a92007494b22bee33f9c59c047de906ca5f3f32c9c03f4afd2af93`，QA 指纹 `8e41f3942eb98e4d0358072230d6041b23d543bd9ce329064a189409e4229a27`。NUC 和 lihe 的正式版本沿用 v569。

| 能力 | 第一阶段结果 |
| --- | --- |
| 启动、握手和退出 | NUC 通过用户包装器实际读取 agy 1.5.23、ACP v1。stdin/stdout NDJSON、EOF 退出 0、SIGTERM 返回 −15。在部署环境白名单登记 `RA_AGY_BIN`。夹具验证继承环境和拒绝真实安装目标。 |
| 发现、新建、回读和关闭 | NUC 实测目录返回会话和项目，创建、文本回放、关闭通过。服务忽略目录过滤，驱动再次按规范化 cwd 过滤；打开时只加载精确会话 ID 的历史。两个测试会话已通过原生关闭。 |
| 发送、回执、队列和取消 | NUC 探针发送文本和图片。PWA、MCP、Fusion Worker 在夹具中共用 `session/prompt`，取消使用同一轮 `session/cancel` 加原请求返回的 `stopReason=cancelled`。RA 空闲队列保留原任务 ID，已到原生写入边界的条目断线后可按原 ID 核对。ACP 未提供同轮插话。 |
| 审批、设置与附件 | 夹具覆盖 PWA 审批卡、MCP WAITING/approve_task、只答原生 once 选项、模型/effort/模式读回、图片和项目 @ 文件编码。effort 在 NUC 读回 high→low→high。快速档、独立提问、改名或归档没有接入。 |
| 历史和 ID | NUC 的原生文本回放缺少消息 ID，已发送图片没有回放。兼容回执标记 `receipt_id_kind=acp_request`，历史显示键标记 `id_kind=ra_display`，原生结果 ID 缺失时保留空值。实际工具历史回放待验证。 |
| 账本、诊断、版本与 Fusion | 纳入容量、UNKNOWN 来源、任务诊断和启动核对。合成用例覆盖异常退出、重启队列恢复、迟到回执与 Fusion Worker；无法证明原生只读沙箱时拒绝只读 Worker。Fusion Main 的 MCP 注入未验证，能力关闭。 |

NUC 原始试验会话为 `889f0585-e133-4029-b8d1-df9f5da48b2a` 和 `c6eb2dcb-3c7d-4256-ac63-423df365c4ca`。探查和回读只涉及这两个隔离会话。握手、文本哈希和限制见 agy 接入调研（历史路径 `agy-integration.md`）。

arch 增加 agy 的发送、取消、审批、设置四项，实测各为 1。驱动外软件专属分支和入口直接原生导入仍分别为 5 和 42，agy 驱动内重复为 0。现有软件的 arch 上限沿用原基线。

全量离线回归 397 通过、0 失败，其中新增 11 条 agy 回归。syntax、imports、page-exports、protocol、app-shell、arch 全通过。另验 app-globals，通过。离线日志见修复工作树的 `_shots/agy-phase1-offline/`。

### RA MCP 事件 pull 投递

事件管理原先只允许登记 HTTPS webhook。已有保留队列能通过 MCP 拉取，但溢出条目只保存摘要，ACK 后也保留原拉取视图。新增通用 `delivery.mode=pull`，按原授权和过滤条件登记，匹配事件直接持久化为 `pull_pending`，溢出仍保留完整 ACK 证据。续期保留订阅 ID，ACK 释放占用并保留确认回执。pull 订阅的历史恢复限定在当前订阅。保留 webhook 的登记键、签名挑战、重试、回放和 Work 唤醒语义。

运行时指纹 `7149f940c9e4ded2e443955fb075436428bbe4e6e98b96bb841503c39eeba48a`。全量离线回归 404 通过、0 失败，含 7 条新增事件回归。syntax、imports、page-exports、protocol、app-shell、arch 全通过。修复工作树的 `_shots/ra-mcp-event-pull/receipts.json` 保存合成 JSON-RPC 原回执，`fixture.tap` 保存用例结果。合成链路为发现七种事件、登记六类任务事件、每类按 cursor 1、2 拉取并 ACK、旧 cursor 回拉为零、续期同 ID、退订后拒绝访问。纯 pull 场景出站请求数为零。另核对 `work.wakeup` 两种投递方式。客户端流程见 [通用 MCP 事件订阅](../integrations/ra-mcp.md#通用-mcp-事件订阅)。

#### NUC 补测与主控接入

NUC 包装器上的 agy 1.5.23 通过隔离实测。RA 侧在修复工作树运行隔离账本，仅把 ACP 帧转给 NUC。审批从 WAITING 到一次许可 CONFIRMED，再到 COMPLETED。取消按原任务从 RUNNING 到 CANCELLED，期间无 UNKNOWN。QUEUE 按原 ID 在同一会话晋升，完成后容量为 0。原生 history 回放了工具 ID、结果块和项目文件链接。图片模型输入有效，原生历史未回放图片或普通消息 ID。

- `038e3287` 适配原生 `rawInput.CommandLine` 并保留精确命令核对。
- `dc389a1d` 保留历史工具结果与 `resource_link`，报告原生图片回放边界。
- `42c983d0` 根据 NUC 验证过的 MCP 2026-07-28 目录和工具回执，接入 Fusion Main 的私有 stdio 通道。首轮须先确认工具目录。Fusion Main 在 NUC 的原生注入探针和离线 Provider 均通过，正式 PWA 与主控、Worker 闭环等待 Prompt 3。

全量回归 407 通过、0 失败，本轮新增 3 条 agy 回归。syntax、imports、page-exports、protocol、app-shell、arch 全通过。候选运行时指纹 `e32fe23209295112950fb71b98c25a8d7d585e96183ffd9a57bac46966cd6f7b`，QA 指纹 `8e41f3942eb98e4d0358072230d6041b23d543bd9ce329064a189409e4229a27`。原始回执在修复树 `_shots/agy-followup/`。八个本轮新建 NUC 会话及两个测试终端均已关闭，见 会话清单与证据（历史路径 `agy-integration.md#nuc-补测与接入结果`）。

### RA MCP 事件拉取长轮询

原来的 `events/pull` 每次只读取当前保留队列，空闲客户端需反复发起请求。新增可选整数 `wait_ms`，范围 0–25000 毫秒，省略或传 0 时立即返回。匹配事件持久化后唤醒同一订阅的所有等待请求，各自按原 cursor 读回。请求超时则返回空列表和当前 cursor。退订、订阅到期、请求取消和事件服务关闭会清理等待。等待独立于保留配额，ACK 证据、webhook 签名挑战、投递及重试沿用现有协议。

新增 10 条合成回归。JSON-RPC 验证覆盖登记、即时空回执、提前唤醒、ACK、超时、非法参数及退订释放。合成任务 `synthetic-long-poll-match` 使用 25 秒等待，约 51 毫秒返回，并收到 `delivery=handled`。后续 40 毫秒等待返回空列表、cursor 为 `1`。出站 webhook 请求为零。原始回执与日志位于修复工作树 `_shots/ra-mcp-event-pull-wait/`，客户端用法见 [通用 MCP 事件订阅](../integrations/ra-mcp.md#通用-mcp-事件订阅)。

全量离线回归 417 通过、0 失败，syntax、imports、page-exports、protocol、app-shell、arch 全通过。运行时指纹 `57c39ce80707e1662201849921f79b8b20db943d5c69a582ca702479afb16968`，QA 指纹 `927b67018bc145f58eabbdafe71c44490d63b6f08fe1cee9c1cb1eeba02260e0`。

### v570 上线与全量验收

本轮先检查 NUC，再准备 lihe 补丁。候选 v570 的脚本、样式和 Service Worker 已核对版本，新增 Antigravity 图标在 CSS、JS 和预缓存均使用 `?v=570`（`821204b0`）。OpenCode 按范围记 **BLOCKED**。只在 NUC 验收 Claude、agy，测试用各自主机的 `~/atest/v570-accept/<app>`。原始回执保存在 lihe `~/atest/ra-v566-delivery/v570-accept-receipts.json`。

| NUC 候选 | 结果 | 证据 |
| --- | --- | --- |
| `821204b0`，运行时指纹 `51d5826411a67a92d003bf65cc1e522df20f1b9542c3b2898b27ae4f9823ee9e` | 冒烟 PASS，Fusion 未完成，已回滚 | `release-K3EaXN/switch.log`。Claude 冒烟 `6ead4a64-d28f-49c4-a317-8fc5a5bc23d1` / `0ca5dacc-2334-4bb8-b9f8-e4d9d4afc656` 和 agy 冒烟 `ca7cbdff-afe4-4b5b-bc06-63a14987eaee` / `df6c4093-f6ac-46e4-b82f-c91db6a0d43a` 均 COMPLETED。Claude Fusion 工作台 `528df0e0-3e32-4673-90dc-ed3fc3b0c3cc`，操作 `16a5daac-4784-468d-869d-97baccbabb1b` 已 ACK。CLI 发现 SDK 内的 `ra-fusion` 工具，首个 `create_work` 等待一次性批准。验收脚本未答该请求。执行停止时，Claude 驱动要求额外传入与原生消息 ID 相同的 attemptId，拒绝了主控按已登记消息 ID 核对的请求。回滚于 09:29:12Z 确认，恢复 v569 与原服务环境。 |
| `71d0de3b`，运行时指纹 `74838a3997ef8466f86ff25862c78fd33761d977e8d643bc67f3900b6aba4f88` | 冒烟与停止 PASS，agy Fusion 派工前置 FAIL，已回滚 | `release-v4M4FL/switch.log`。Claude Fusion 工作台 `72cffa6c-e5ac-4e9f-8dd1-abfaa4b9dcfe`，操作 `87c931c9-b45c-41b9-9133-9818111fcc50`。批准精确的 `list_models` 和 `create_work` 后成功创建工作 `9feebf4a-1548-4e1f-90f6-5faaf76f59f9`，但 `list_models(app=agy)` 返回 `available:false`，未派子任务。实际服务环境中的包装器 `agy models` 退出 0，每行以一个 Tab 分隔 ID 和名称，旧驱动的两个空白要求将四行都丢弃。回滚于 09:44:16Z 确认。 |
| `5918ca89`，运行时指纹 `b57fcb69c1c6ae5943f108965284ff452458278e1d0fdbb5ec81dd47662af7f7` | 回归 419 通过、0 失败，六项 check 全过 | Claude 原消息 ID 回读和 agy 单 Tab 模型目录各新增一条能复现原缺陷的回归。两条先失败、修复后通过，日志在修复树 `_shots/v570-release/`。 |

前两轮 NUC 实机记录如下。正式服务由独立 systemd 用户单元启动，候选进程实测 `RA_AGY_BIN=/home/oem/.local/bin/agy`。候选回滚时恢复旧启动环境。

| 用例 | 结果 | 原始标识和关键回执 |
| --- | --- | --- |
| Claude 前台 60 秒工具与取消 | PASS | 任务 `f780a2c6-9a87-4679-a3c9-70ec2739b1ea` / `fa404785-6b9a-4906-8080-135b80eeefff`。批准 `830215d7-4c9c-4c7b-ab22-d3272a6221d2` 为 CONFIRMED。取消操作 `cc30711c-2555-462e-8069-5be3a1d2531f` 先保留 RUNNING，原生中断后任务为 `CANCELLED/native_turn_interruption_confirmed`。 |
| agy MCP 新建、续写、审批、排队、取消、历史 | PASS | 新建冒烟如上。续写 `2bea7045-c11a-4605-8374-fa69dab2eaa6` / `76ee05f2-ecd6-44cc-a03b-daec4772b537` 在同一原生会话完成。审批 `3477476e-ab41-4169-b816-d39fb232401a` 由 WAITING 经 `b2b927eb-82bb-46d0-b01f-2c1cb0701434` 一次确认后完成。持有任务 `70c2ff20-5692-48ce-93e2-e5ec541fd1f7` 的取消 `5dcb6682-4dff-40b4-9c0a-cc06e13454f0` 获原生确认。队列任务 `67bd65e8-fb8b-467e-b64b-21a1ca98fcdd` / `1e775bf2-87ea-4cf3-9535-9bdfc6748654` 在原会话完成。忙碌时 `when=now` 明确返回 `native_operation_unsupported`。历史读回原生 toolCallId。 |
| agy MCP 设置、终端会话、重启终态 | PASS | 模型写入并回读了唯一原生模型 `gemini-4-hydrogen`。effort 从 high 切到 low 并恢复，permission 从 default 切到 plan 并恢复。包装器终端会话 `7fa94e1c-70c5-4255-aff0-74f294a955b7` 在隔离项目内完成并原生关闭，RA 同项目列出并按 ID 回读历史。临时传入不存在的包装器返回 `agy_wrapper_unavailable`。二轮重启后按原 ID 读回首轮 agy 冒烟、排队、取消及审批的相同终态。 |
| 正式 MCP pull、长轮询和 ACK | PASS | 独立 QA 授权调用发现、登记、拉取、ACK、空拉取和退订。隔离任务 `62df74d1-cb3e-4df0-8309-3fde67a1c447` / `3cb48f14-0c1b-4a95-9874-d655977742eb` 的 `wait_ms=25000` 在约 4.45 秒返回 cursor 1，ACK 返回 `handled`，旧 cursor 重拉为空，退订后拒绝访问。该会话原生关闭，验收授权已撤销。该授权还在正式 MCP 端点直接调用了 `list_task_unknown_sources` 与 `read_task_diagnostics`，现有连接器的外层枚举仍旧。 |

第三轮 NUC 运行 `5918ca89`，确认窗口日志为 `~/.agent-remote/deploy/release-jySIhD/switch.log`。Claude `f18f0df7-bc67-403d-b4c3-ecdfd64901c8` / `0e414ae8-568d-4360-b369-f589ef8d95ab` 与 agy `066c9eb7-c184-46e7-81e4-b56b11f2d8e0` / `0a7c4f51-b123-4926-8c34-1fa007e4023c` 冒烟均 COMPLETED。签名浏览器核验 v570 页面及 Service Worker。本轮主要结果如下。

| 用例 | 结果 | 原始标识和关键回执 |
| --- | --- | --- |
| NUC Claude 主控与 agy 子任务 | PASS | 工作台 `fbd00614-2a56-4c8c-ae9c-c91fce87862c`，主线程 `46543387-6b0b-41bc-a07e-32e5da4a1cf1`，PWA 发送操作 `32a3c074-0290-44e1-9bb7-3748cad66793`。子任务 `child-marker` 的 attempt `90b6a09c-545e-4bb8-a4a4-619ed6a5aaff` 以 agy 执行并被接受，回调 `result:90b6a09c-545e-4bb8-a4a4-619ed6a5aaff` 到达原主控消息 `3bfa5dbc-193a-4588-b372-aff531f1b541`。工作交付 1/1，41.1 秒。工作台已停止，Claude 主线程归档，agy 子线程原生关闭。 |
| agy MCP 图片与项目文件 | PASS，图片历史为已知原生限制 | 图片操作 `8f3f7e30-d690-459f-93a2-53eec7133fe7` 已 ACK，原生输出 `red`，`native_image_history=unavailable`。文件操作 `e8096540-6bfb-49e5-9ef7-69370031a633` 已 ACK，输出 `RA_V570_AGY_FILE_62F3_OK`，历史带隔离项目资源 URI。该原生会话已关闭。 |
| agy PWA 新建、续写、历史、设置与一次审批 | PASS | 线程 `9981cccb-a0d6-4da4-9c23-9fbe1cd6f98b`，完整证据在 NUC `~/atest/v570-accept/evidence/agy-pwa-r3b/results.json`。PWA 原生历史回读模型标记；模型、effort、permission 按菜单读写并恢复。 |
| agy PWA 停止与排队晋升 | 停止 PASS，晋升 FAIL | 同线程原工具已停，原生回放工具 `call_3238406667984365163` 为 failed。PWA 已 ACK 队列 ID `a039f398d5718021b6519f15f5e69533`，原回合空闲后一直保留 QUEUED，原生历史无排队提示。中继启动入口取自仅含 UI 的注册表投影，漏掉了 agy 队列启动及授权生命周期，正式容量来源中也没有 `agy-acp-queue`。按原 ID 在配对 PWA 撤回该队列项，未重新发送。第三轮请求回滚。 |

第四轮 NUC 运行 `770d4ebf`，运行时指纹 `cf76d0fb96e232481b708e2238937fadd05f97a6abdbd5ae2a0ce7a32c046d3b`，确认窗口日志为 `~/.agent-remote/deploy/release-YwDT2M/switch.log`。中继改用完整驱动注册表生命周期，目标版本的容量预检出现 `agy-acp-queue`。全量回归 420 通过、0 失败，六项 check 全过。

| 用例 | 结果 | 原始标识和关键回执 |
| --- | --- | --- |
| agy PWA 队列、审批、停止、图片 | PASS | 在隔离线程 `9981cccb-a0d6-4da4-9c23-9fbe1cd6f98b` 真正批准原工具，原发送操作 `13be953f-2d88-4500-b2aa-4d73aa95cb5d`。PWA 明确按 queue 发起 `b5809c96-10af-45e4-ae0e-f1d5f01844b3`，队列 ID `6bb03f16c654792b634aeb6b672a4a46`。停止原回合后，在同一会话只出现一次排队用户消息和对应完成输出。PWA 红图发送及模型颜色确认通过，证据在 `~/atest/v570-accept/evidence/agy-pwa-r4/results.json`。 |
| agy PWA 项目文件与冷重开 | PASS | 选择原生菜单里的相对路径 `qaRef570.txt` 后，操作 `44a9c3d8-44b5-4518-a45f-27dcb948776c` 原生 ACK，回复文件标记。退出并重新打开仍回到原线程的聊天视图，证据在 `~/atest/v570-accept/evidence/agy-pwa-r4-file/results.json`。 |
| agy Fusion 主控 | FAIL，已请求回滚 | 工作台 `bb49823c-9cf3-4947-86ca-9aaf0df851b0`，线程 `f346c9db-1635-4aab-879c-b66a725b8897` 已创建。PWA 发送 `ad1b45c7-ce27-43b8-a007-2b0053ae9ff0` 返回 `sendFailed: native_session_claimed, unknown:false`。PWA 以普通会话身份进入驱动，缺少已绑定的 Fusion 原生工具通道，保护检查在提交前拒绝了首轮。工作台停止通过。 |

第四轮按明确回退请求于 10:39:24 UTC 返回 v569，服务活动且 `NRestarts=0`。回滚保留本轮任务审计，旧版容量将九条 agy 记录标为隔离项，`in_use=0`。第四轮三组浏览器回执已汇入交付 JSON。

第五轮候选 `22fbb5b9`，运行时指纹 `4a1f330a9025fb8be52301def7de383372479da29aa33c225b130d2023614a15`。agy PWA 使用工作台登记的同一原生会话及工具通道，重用主控工具就绪检查，并在实际写入前重新核对工作台绑定和可见会话。新增一条 ACP 协议回归覆盖原生权限请求与工具调用、通道未就绪及绑定不符。定向回归 17 项通过，全量重跑 421 项通过、0 失败，六项 check 全过。首次全量的两条 Codex 对账断言失败，保留原始 TAP，Codex 组单独复跑和随后全量各 25 项通过。

NUC 用校验过 SHA-256 的 Git bundle 加载同一提交，`release-ni67SG/switch.log` 记录账本三次 `IN_FLIGHT_COUNT 0`，10:55:22 UTC 进入确认窗口。进程 PID 779971，`NRestarts=0`，实测包装器环境 `RA_AGY_BIN=/home/oem/.local/bin/agy`。两软件冒烟通过，Claude PWA 页面和 Service Worker 均为 v570，冷重开返回原会话。

| 用例 | 结果 | 原始标识和关键回执 |
| --- | --- | --- |
| Claude 冒烟、PWA 冷重开 | PASS | 任务 `2d04f338-ca1f-4e6f-acb0-f9b77ddd0c11` / `ae9ff45f-49be-43e2-9393-ada6512f202b` 返回 `RA_V570_CLAUDE_REV5_SMOKE_OK`。浏览器重新打开签名页面后回到 `b7fd1735-e38b-4ff4-912d-cfc86ced0971` 聊天视图，归档操作 `236c2a22-af12-462d-a103-85f6ac3012b4` 已成功。 |
| agy 冒烟 | PASS | 任务 `6a5c58e1-7d4e-406c-a8b7-8c279c08bb37` / `7387007b-2a96-4ef2-9b60-ec9b688098b2` 返回 `RA_V570_AGY_REV5_SMOKE_OK`。原生线程 `56c1a14f-ca66-4fa0-b9d8-0bd342ee611f` 已关闭。 |
| agy 主控工具与 Claude 派发 | 首轮与派发 PASS，闭环 FAIL | 工作台 `8e9fd8d0-7e2d-43a8-aa44-417da386758a`，主线程 `9d548ce5-b5f7-4c37-8abd-0560b8ad97b7`。原生审批逐个放行该工作台的 `ra-fusion` 工具，创建、计划和派发均产生真实工具回执。Claude 子任务 `child-echo` 的 attempt `b1cf8bc2-ca56-41e4-9645-e9d710fd5550`，线程 `f5c3b60f-65a7-423f-b240-761e36616436`。原生历史为 `RA_V570_AGY_FUSION-CHILD`，按原绑定读取的 SDK 终态回执为 `completed`、`resultId=0d35a8b3-f45b-4254-86c9-7440cd343ee7`；Fusion 报 `原生已离开该轮次，结果待核对`，未生成结果回调。按原 ID 核对，未重发。工作台停止通过。 |
| 第五轮回退 | PASS | 回退操作 `e79c4985-9eb1-43be-945f-9c6b0ee8d571`。本轮确认窗口未写确认文件。日志 11:00:57 UTC 输出 `ROLLED_BACK 3d1e9151cbe88f95636c528f71b61fdfd05c74a6510f1d67feb450034a804568`，PID 782074，`NRestarts=0`。 |

原始证据在交付 JSON 的 `attempts.fifth`。GitHub HTTPS 的现有凭据在 lihe 默认钥匙环锁定时不可用，SSH 返回 `Permission denied (publickey)`。本轮先从已配对 NUC 通道递送同一 Git 对象，未绕过原生审批或更改账号设置。

第六轮候选 `473fba89`，运行时指纹 `bda7ca631deb82732ec50d39ebfd924adb8a0d0fe69c2cea6cce57491f4374bf`。Claude 驱动的 Fusion 观察同时看见 `current=false` 和仍报 RUNNING 的任务快照。精确结果帧已到，迭代器、历史和持久化仍在收尾时，快照延后公开终态。Fusion 只消费已由同一原生消息、attempt 和 generation 关联的成功或失败 SDK 帧，保持取消证据要求。新增测试明确阻住迭代器释放，旧版报 `ended=false`，修复后直接返回 `ended=true, completed=true` 和原生输出，并拒绝其他 generation。Claude 定向 39 项通过，全量 422 项通过、0 失败，六项 check 全过。

第六轮 NUC `release-QCOFvs/switch.log` 于 11:05:46 UTC 进入确认窗口，候选 PID 786589，`NRestarts=0`。本轮冒烟与 60 秒前台 Bash 取消通过，agy 主控的 Claude 子任务仍被提前判 UNKNOWN。按原 attempt 补查终态回执，没有重发。

| 用例 | 结果 | 原始标识和关键回执 |
| --- | --- | --- |
| Claude 与 agy 冒烟 | PASS | Claude `d3eb29bb-91f9-4fe0-929e-d0730354f035` / `329e9d66-81a5-425f-893c-22b848e25be8` 与 agy `186d1864-48ce-4ccb-9b2e-9b78daa0a3b2` / `b83fb556-e71a-412e-856f-3c8242a0bed7` 都返回指定标记，QA 线程已归档或关闭。 |
| Claude 审批及取消、重启后终态 | PASS | 任务 `11f4e255-1378-4955-854d-7de5f0479259` / `4616ae92-19e3-41b1-b5f2-b397f740904f` 进入 WAITING，一次审批 `bc274e2d-da37-4cad-887b-689163de1006` 确认，取消操作 `cba0b915-4a2d-4b3b-9438-3066df5f311e` 先返回 RUNNING，按原任务得到 `CANCELLED/native_turn_interruption_confirmed`。首轮 agy 排队、agy 取消和 Claude 取消按原 ID 回读为 COMPLETED、CANCELLED 和 CANCELLED。 |
| agy 主控至 Claude 子任务 | FAIL | 工作台 `9a17be4f-5c61-4700-ad12-562e0382338c`，原生主线程 `e3d77ccd-6c81-488d-bb6b-3b9377785517`，子任务 `child-reply` attempt `33c68f2c-79a3-4921-a4e3-71e95750785f`，线程 `13650565-4daf-49e1-94c5-828f0e2e0a5a`。Fusion 误判事件记录于 `1796382492170`，同一 attempt 的 SDK 精确回执 `completed`、`resultId=919264b0-6112-48ae-8ca0-e79df3c6cd2e` 的落盘时间为 `1796382493310`，晚约 1.14 秒。工作台停止通过。 |
| 第六轮回退 | PASS | 回退操作 `7bdf41e0-5d19-4ec6-a369-46a5417fd8c9`。11:11:55 UTC 日志确认回退至 v569 指纹 `3d1e9151cbe88f95636c528f71b61fdfd05c74a6510f1d67feb450034a804568`，PID 789308，`NRestarts=0`。未写确认文件。 |

原始回执归于 `attempts.sixth`。另一路离线重现证实原生用户消息可以在 SDK replay ACK 前进入历史，旧观察误报 `accepted=true, current=false, ended=false`。持有同设备、项目、原生线程、消息和 attempt 的 SDK query 时应继续观察，并拒绝把其他工作台的 query 算作当前。

## 后台统一

基线 `6cbe1bd4` 保存已有 v570 第六轮记录后工作树干净，回归 422 通过、0 失败，六项 check 全过。探查独立提交 `5b79a0c9`。按 后台统一实机探查（历史路径 `backend-unification-probe.md`） 的结论，只修改 Codex。

| 软件 | 可达性与决定 | 证据 |
| --- | --- | --- |
| Codex | 部分可达。本地目录与持久历史可共用，窗口持有的活回合继续按 CDP 管理 | 扩展写入，App Server 按原 ID 读回；反向从扩展重新打开并续写，持久消息一致。独立 App Server 返回 `-32600` 和 active writer，只有持有连接收到原生审批和提问。 |
| Devin | Local ACP 部分可达。CDP 保留，本轮 ACP 接入停止在登录门槛 | Desktop 注册 `devin-cli`；ACP v1 创建、cwd 过滤、改模式和退出后重载均通过。原生 prompt 返回 `-32000 Please log in to use Devin. Use /login to authenticate again.`。Desktop 互见和活回合待完成。 |
| Cursor | 本轮环境不可达，长期原生隔离边界待测，CDP 保留 | ACP v1 握手通过，`session/list` 与 `session/new` 均返回 `-32000 Authentication required`。没有创建测试会话。 |

- `2d9640fd`。本地 App Server 是目录与预览历史来源。按同一项目和原生 ID 合并窗口实时状态，保留远端编辑器视图。新增两条回归，覆盖目录去重、预览失败保持统一来源。
- `44c0574a`。窗口 writer 的活状态不受 App Server 冷读影响；MCP 的两种目录地址统一读取持久历史，前后保留窗口项目核对，旧概览地址可按原线程打开。新增两条回归，覆盖生命周期观察和两种 MCP 地址的消息 ID 一致性。
- `9ea99ffa`。原生拒绝恢复已被持有的线程时返回 `codex_backend_native_owner`，明确没有提交。失去同一代连接的 writer 后，应答原审批或提问返回 `native_approval_writer_unavailable`。声明 `sharedSessionDirectory=true` 与 `crossTransportActiveInteraction=false`，诊断记录实际写入路径。新增两条回归，覆盖拒绝取得 writer 和原审批失去 writer，保持重连后的旧请求失效语义。
- `b72b1cf1`。验收脚本记录两种传输的归属字段，新增一条回归确认保留路由证据且不复制历史正文。
- `c53e3ac1`。PWA 概览副标题显示 App Server 或 VS Code，原生会话身份保持稳定。新增一条 UI 回归，本地 PWA 缓存版本升至 v571。浏览器显示由离线夹具验证，候选运行时没有加载到正式服务。

修复后的驱动用两个独立 App Server 复测，会话 `01a24101-652e-7692-8d44-64af89548c51`、轮次 `01a24101-6541-7ff2-830e-af454a1f92d8`。按项目和 ID 列到同一线程，两种 MCP 地址读回两条相同原生消息，第二连接的 `thread/resume` 收到 `codex_backend_native_owner`、`outcomeUnknown=false`。窗口状态合并使用合成的 owner 观察；真实 VS Code 的活回合、审批和提问证据来自探查。回执为 `_shots/backend-probe/codex-candidate-native.json`，归档读回和关闭两个进程均通过。

探查另归档 Codex 线程 `01a240de-f4e9-7690-a77a-1dcb9423c36f`、`01a240e1-0138-7df2-b67b-4ba9fd67fa1e`、`01a240ec-8c01-72a1-b8d5-b98150ba8d7f`、`01a240ee-70e9-7550-bc61-1d5045240416`。Devin `busy-roast` 已原生关闭，本轮隔离 GUI 窗口全部退出。未改动正式中继。

最终全量回归 430 通过、0 失败。syntax、imports、page-exports、protocol、app-shell、arch 全过。arch 维持 5 处已审分支、42 处直接原生导入、24 项动作统计，未上调基线。


## Devin Local ACP 续测与后台接入

已登录的 CLI 3000.16.16 和 Desktop 3.16.16 的续测记录见 探查文档（历史路径 `backend-unification-probe.md#devin-desktop-31616-与已登录-cli-30001616`），提交 `3966f6ae`。结论为部分可达。共享目录、历史与原生消息身份已核验，活回合仅由持有连接交互。Desktop 的界面可见性仍待在隔离项目目视核对。

- `609f1a15` 新增受保护的 `RA_DEVIN_BIN` 启动、进程和原生锁管理、会话历史与工具 ID、迟到回执、取消及原生设置。新增六项原生协议回归。
- `fbe0884f` 复用持久空闲队列。Devin 使用独立存储，重启后仍按原请求 ID 查询；跨写入边界而失去确证时保留 UNKNOWN。既有 agy 行为由原有回归覆盖。
- `097512c7` 登记 `devin:acp`（`window_id=backend`），保留 CDP 编辑器路由。目录按原生 ID 和项目统一且显示当前归属。模型和模式读回原生。只在收到同一工具的原生更新后确认审批。扩展六项回归，包括两个入口、队列晋升与单写者。未指定后台的新建继续使用既有 Desktop 默认。后台暂未开放插话、结构化提问、附件、归档和独立 effort/fast。

候选中直接运行实际驱动和 MCP 适配器，使用独立 HOME。原生线程 `deserted-jump`、`copy-birch` 均验证新建、两轮回放和模式写回，原生模型切换证据来自第一阶段；第二次复测 `copy-birch` 的取消任务 ID 为 `10ac066d-f7d9-48e0-9276-c299e1affacd`，权限请求 `dc6bac15-9436-45b5-b1ef-e5061baf826e` 转为 confirmed，`session/cancel` 后原请求终态为 `cancelled`。回执 `_shots/backend-probe/devin-acp-316-candidate.json`。浏览器入口和队列晋升由离线夹具验证。

本轮原生测试会话 `bristle-relish`、`cherry-haircut`、`deserted-jump`、`copy-birch` 均已关闭。隔离 Desktop 窗口关闭，持久记录保留便于核对。两台正式环境保持 v570，未部署、重启或推送。最终全量回归 442 通过、0 失败，六项 check 全过，arch 基线未上调。

## Grok Build 原生探查与传输范式

从干净的 `a8ebf358` 开始。Grok CLI 2.0.9 通过 `grok agent stdio` 实测新建、续写、一次允许和拒绝、活回合取消、模型和模式切换。新连接重载读回文本、工具和图片。助手历史缺通用原生消息 ID，取消已确认原回合终态，工具进程退出未单独证实。

Grok CLI 与编辑器有两份存储。新版 Grok Build 3.32.25 的打包版拒绝现有 RA 窗口驱动依赖的 `--remote-debugging-port`，同一版本的普通启动已打开隔离窗口。双路并管在编辑器侧缺少可用接口，停在探查阶段。CLI 会话是否出现在普通编辑器界面仍待隔离项目目视核对。探查提交 `e0b83735`，见 原生回执与结论（历史路径 `backend-unification-probe.md#grok-build-33225-与-cli-209`）。

隔离会话 `2545e85a-671f-427b-8764-b9ead637ac41` 的全部 ACP 客户端均已原生关闭，持久记录保留用于目视核对。两个 QA 窗口单元均已退出。原始证据在 `_shots/backend-probe/`。本轮没有产品源码、接口、夹具、arch 基线或正式服务变更。

新增 [传输范式](transport-paradigm.md)，从接入指南链接。分别说明同库单路、同库独占活回合的双路和分库双路，区分六个软件的厂商声明、实测范围和 RA 当前接入状态。全量回归 442 通过、0 失败，六项 check 通过。

## agy 桌面探查与可选防护

NUC 上包装器启动的 CLI 1.5.23 完成隔离提示，ACP v1 返回 `stopReason=end_turn`。单条测试会话 `911636dd-8039-4811-8186-57e07b565d59` 可按原 ID 从 CLI 目录读回，原生关闭后包装器退出 0。App 2.38.0 的桌面防护入口可以通过 CDP pipe 枚举页面，独立 profile 内观察到输入框，但未拿到隔离项目归属或原生会话证据，列表、历史、续写、取消、审批及双向互见仍待验证。桌面接入停在探查阶段。已关闭隔离探针和测试终端。见 实机探查（历史路径 `backend-unification-probe.md#antigravity-app--agy`） 与 `_shots/backend-probe/agy-desktop-nuc.json`。

`2786f222` 修复未设置 `RA_AGY_BIN` 时仍强制包装器，以及探测固定报受保护的问题。显式覆盖独占启动选择并验证包装器，已知安装目标及指向它的别名会被拒绝。无覆盖时支持 PATH 和用户 bin 下普通可执行文件，MCP 能力报告 `protected: false`。新增两条回归先失败后通过，覆盖普通可执行文件真实握手与无 CLI／坏包装器的区分，并扩展包装器原回归。定向 19 通过、0 失败，全量 444 通过、0 失败，六项 check 全过。候选指纹 `c578bb92cc0fd72212857b0e9d95c918ba9912b5b2499decebd4215cd9c87484`。本轮未操作正式中继。

## Grok Build 编辑器攻关和最优性审查

本轮从 `232d981b` 开始。Grok Build 3.32.25 的窗口可正常创建和打开会话。厂商从 3.32 起有意禁止打包版调试启动参数，公开 SDK 和远程 worker 未给出按现有本地编辑器 ID 接管活回合的契约。双路接入继续暂停。本地 ACP 已有原生证据，可另行接入并声明编辑器会话不受管。详见 `6a86c9c6` 的 编辑器传输复核（历史路径 `backend-unification-probe.md#grok-build-编辑器传输复核`）。

普通编辑器新建 `984da2b7-5669-48d2-9623-e6fed8eeebf3`，搜索和重开可见，ACP 未列到。CLI 会话 `2545e85a-671f-427b-8764-b9ead637ac41` 可从 ACP 重载，普通编辑器按 ID 和合成标记搜索均无结果。编辑器 QA 已用原生操作归档，CLI 已原生关闭，QA 窗口已退出。

| 审查项 | 结论 |
| --- | --- |
| 死代码 | Grok 接入提交只涉及文档，未引入闲置实现。旧 `discoverCursorWindows` 仍由 `server/windows.mjs` 调用，兼容性探测也由页面注册表调用。3.32 的阻塞发生在连接前。旧传输对支持 CDP 的部署仍可达，保留。 |
| 重复实现 | 尚无 Grok ACP 适配器或第二套运行时。PWA 与 MCP 的发送最终走同一窗体 composer；既有方案中两侧插话的编排和原生创建分支仍有重叠。合并需要保持 generation、队列与原生回执约束，本轮只报告。见 驱动内部审计（历史路径 `driver-internal-audit.md#cursor`）。 |
| 过时声明 | 入门指引把重启后开启调试端口当作通用方式，`66c72bd1` 已限于支持 CDP 的旧版。范式和交接的目视待办用本轮结果替换。新版 Agents Window 自带 Archive，RA 的旧传输仍不宣称可用。启动器与故障提示行为留待另项评估。 |
| 结构 | 现有窗口发现和驱动契约已有清晰边界。只更改窗口标题识别无法绕过启动层阻塞。坐标操作只用于一次性目视对照，缺少按原生回合和请求 ID 的回执，不作为产品传输。未来 ACP 单路复用现有契约、队列和账本。 |

全量回归 444 通过、0 失败，六项 check 全过。未改产品源码，正式服务和 NUC 未操作。

## agy CLI 目视验收与最优性审查

从干净的 `ae5743f1` 开始。NUC 上通过原生包装器新建 `e24874b6-5a4c-4384-8891-d2d130a74876`。正式 v570 的专用配对 PWA 从 Antigravity 目录打开原会话、显示 CLI 首轮并在同一 ID 续写。发送操作 `7ed672d9-9f3a-4517-a0d9-9dd155d8c557` 回执和两轮历史由 PWA 及 MCP 按原 ID 核对。会话、PWA 标签、测试浏览器进程和终端已关闭。桌面当前不在 RA 目录内，双向 GUI 互见沿用未验证状态。见 目录与续写复验（历史路径 `backend-unification-probe.md#antigravity-cli-的-ra-目录与续写复验`）。

| 审查项 | 结论 |
| --- | --- |
| 死代码 | `refreshAgyOverview` 只有同模块的 `refresh`、`settle`、`prepareMcp` 三个回调引用。`04131d13` 去掉多余导出，保留函数及现有回调。其余已检查的导出由契约、注册表、工具通道或回归夹具调用。 |
| 重复实现 | PWA、MCP 与 Fusion 共用 agy 驱动和运行时，`session/prompt`、取消、原生权限回答和设置写回各用单一原生调用点。`agy acp` 和 `agy models` 复用同一启动器，服务于不同原生命令。 |
| 过时声明 | 纠正接入指南的包装器表述和外部契约的 PWA 待验描述。代码审查发现 UI 的未登录提示仍一律要求通过包装器登录，且 `AgyRuntime.probe()` 在认证失败后的短时缓存错误里可能省略 `protected`。这两项涉及界面或能力行为，本轮仅记录。 |
| 结构 | 注册表把同一 `agyDriver` 交给 MCP；PWA 的概览缓存只做展示，MCP 有独立的项目授权核对后才返回目录。注入 Fusion 工具、原生请求代际与持久队列各有独立生命周期。现有证据未发现需要再包一层或合并这些作用域的理由。 |
| 防护 | `2786f222` 的回归覆盖 PATH 命中和用户 bin 回退、普通可执行文件实际完成握手并报告 `protected=false`，以及显式包装器的相对路径、安装目标和别名、缺失、握手失败及不回退。测试使用合成程序与环境。NUC 正式回执为 `protected=true`，沿用原包装器。 |

本轮新增回归 0 条，定向 agy 19 通过，全量 444 通过、0 失败，六项 check 全过。候选指纹 `6f0f3ecfe1d84aadd905c631d792c06bcb7379903bf5a706426fe05c19fcc9d8`。没有部署、重启或推送。

## Devin Desktop 目视复验与最优性审查

目视复验只使用 `probe-L74RvN` 的 `bristle-relish`。ACP v1 以精确 cwd 查到该 ID。普通 Desktop 窗口按会话标题找到条目，两次打开分别由原生日志 `session_load_local` 操作 `15`、`25` 绑定至 `devin-acp_devin-cli_bristle-relish`，结果均为 `failed`，正文未显示。再次尝试前后没有别的 ACP 持有者证据。未在无法核对原会话绑定的输入框中发送。验证前后 ACP 仍列到同一 ID，回放 21 条文本事件及其 ID、哈希完全一致。原会话已重新关闭，两个隔离窗口已关闭，测试目录恢复原有受限模式。见 Devin 目视复验（历史路径 `backend-unification-probe.md#devin-desktop-会话列表与历史复验`）。

| 审查项 | 结论 |
| --- | --- |
| 死代码 | `readDevinNativePermission` 没有外部导入方。`bad56ceb` 收回导出，保留本文件对窗口提问及审批的实时重新核对。ACP 尚未替代窗口持有的实时操作，`task.mjs`、`task-native.mjs`、`ui.mjs` 和 `page/` 仍由 `devin:cdp` 使用。未发现因 ACP 接入而可整段移除的 CDP 功能。 |
| 重复实现 | ACP 的 PWA 与 MCP 都调用 `acp/driver.mjs` 和同一 `DevinAcpRuntime`，原生 `session/prompt`、取消、权限及设置写入各只有一个 ACP 调用点。CDP 下的 UI 与后台 daemon 有各自的窗口状态和 writer，目录可按 cwd 和原生 ID 合并。涉及跨传输交互的实现继续保留。 |
| 过时声明 | 更新交接、范式和外部契约，将 Desktop 列表互见标为已证实，历史和续写保留各自的实际结果。原生窗口加载失败不改变候选驱动的能力枚举。 |
| 结构 | PWA 接收会话视图，MCP 适配器保留任务和授权归属，两者用同一 ACP 运行时。发现和绑定层已有传输选择，Fusion 使用自己的窗口绑定。单独合并这些入口的状态会改变写者和待办归属，因此只记录审查结果。 |

范围为 Devin 驱动及 `3966f6ae..a8ebf358` 接入差异。新增回归 0 条，原有两组 Devin ACP 夹具保留。全量 444 通过、0 失败，六项 check 全过，arch 基线未上调。候选指纹 `5e5f40eb7bd3722475abc1d8d124cc2019ec639e5dd20205f27b5cf1a4f5ed5e`。正式环境未切换。

## Codex 目视复验与最优性审查

从干净的 `0a3d1127` 开始，审查范围为 Codex 驱动及 `2d9640fd^..c53e3ac1` 的后台统一改动。隔离窗口重开后可按标题打开后台创建的 `01a241e5-2791-7ae3-b3f8-9c215a1ce9e0`，原生侧栏显示同一提示与回复。编辑器新建的 `01a241e9-bb85-74f1-8f03-49f99eb424bb` 可按原 ID 列出，候选历史与完整 `thread/read` 的轮次、消息 ID 和哈希一致。编辑器运行时，候选后台拒绝第二写者 `codex_backend_native_owner`，原生 `turn/start` 拒绝请求，未产生额外回合。原回合完成后按原 ID 读回，两条线程均已归档，隔离窗口和后台进程已关闭。见 Codex 双向目视与单写者复验（历史路径 `backend-unification-probe.md#codex-双向目视与单写者复验`）。

| 审查项 | 结论 |
| --- | --- |
| 死代码 | `3c49600c` 将十个仅模块内部使用的账号、状态读取和账本核对函数收回为私有。窗口目录读取仍为 App Server 已列出会话补充实时状态，并保留远端编辑器的目录范围。窗口历史仍用于远端及原生回合交互，不删除。 |
| 重复实现 | 后台 `turn/start`、`turn/steer`、`thread/queue/add` 统一由 App Server 状态层发起。原生历史的分页读取和完整读回分别用于常规读取和兼容回退，均核对原 ID。窗口写操作必须由持有连接执行，保留现有路径。 |
| 过时声明 | 将交接中的旧测试数和目视证据更新为本轮结果。App Server 旁观连接的活动快照可能暂时给出 `notLoaded` 或 `interrupted`，完成时按原回合读回 `completed`。能力保持持久历史共享和实时交互按持有者路由。 |
| 结构 | `overview.mjs` 有两处写者路由处理。目录聚合维持 PWA 的稳定会话键，MCP 重定位按目标会话核对实际窗口连接。合并会触及授权范围和会话身份，本轮保留。 |

新增回归 0 条。本轮全量 444 通过、0 失败，六项 check 全过，arch 基线未上调。候选指纹 `c42dbc1dd322364b55e4fa5f3fa86296d681e3ecf2b8736ac5ba3b26a96d0eb5`。正式服务未切换，目视测试使用本地候选的后台实现和原生 VS Code 扩展。

## Grok ACP 后台接入

`daa5c753` 实现受管的 `grok agent stdio`，复用 ACP 帧客户端。候选保持首发前的空会话绑定，按原项目与会话加载持久历史。原生 `stopReason` 和 `promptId` 证明完成或取消，历史仅用来读回。数值审批 ID 与字符串 ID 分开编码，原生应答一直沿原 JSON-RPC ID。

`2f7db4fa` 在 `cursor` 下注册 `cursor:acp`，PWA、MCP 共用 Grok 驱动和持久空闲队列。跟踪任务按原 ID 晋升并对账。显式 `window_id=backend` 新建 Grok，旧调用继续按原 CDP 新建。PWA 会话目录标明传输，Grok Build 3.32 起的普通编辑器会话不受管，旧版兼容 CDP 保留现有路径。模型、effort、模式、一次性审批、精确取消、文本发送和文本、工具、图片历史已接入。后台的同轮插话、提问、归档、附件发送和 Fusion 执行未声明为可用。

隔离运行时实测会话 `0018090d-d922-4a8f-997f-980d47a53262` 完成两轮、模式确认和历史回放。最终 `session/close` 返回 `notResident`，前序读取后已释放。本轮未打开测试窗口。另见前序原生补探会话 `19945521-6cd7-4ce1-b912-2d22ee5d96cd` 的 `closed` 回执。见 原生证据与接入（历史路径 `backend-unification-probe.md#grok-acp-接入与候选复测`）。

新增 Grok 回归 14 条和服务启动配置回归 1 条。全量 459 通过、0 失败，六项 check 全过，arch 基线未上调。候选指纹 `e76715e4f1484f44c56187da8492cccb35a0adf101f630233968b62a3074831e`。正式环境未切换。

## Cursor CDP 创建与插话共享边界

两个创建入口共用原生 composer 创建、工作区落盘和原生目录刷新。后台创建拿到原生 ID 后先记入原请求，再等待落盘。落盘失败时原请求保留 `created_context_pending` 和原生 ID，再次查询同一请求不会创建第二条。PWA 项目创建在刷新完成后才打开 composer。新增夹具分别校验两个顺序与同一后台请求的失败重试。

插话继续共用 `finishCursorSteer` 和精确队列提升。PWA 外层核对当前选择、输入和附件回执，MCP 外层核对授权、原请求及目标窗口代际。两侧必须在同一个原生提升前完成各自的检查。合并外层会改变核对对象及授权时机，因此保留。

## 通用性审计收尾

从 Grok 已接入的 `deb9bdcc` 开始。四项修正分开提交，代码只在本地候选工作树验证。

| 项目 | 结果 |
| --- | --- |
| 机器目录默认值 | `f76fdbef` 合并补丁和检出模式的服务模板，Node 与工作树来自本机输入。relay 和 OpenCode 生成单元经离线 `systemd-analyze verify` 通过。留存清点要求显式 `--shots`。 |
| 启动路径与环境 | `45e1b99f` 在原生启动前拒绝相对路径、目录及不可执行文件。Codex 自动发现覆盖 PATH、用户 bin 和扩展随附二进制。服务与现有自启动路径保留驱动已支持的启动变量，包括 `RA_DEVIN_BIN`。 |
| Cursor 创建与插话 | `5510d694` 共用创建、工作区持久化与刷新，保留 MCP 先记 ID、PWA 刷新后打开，以及插话外层的选择与授权检查。 |
| 发现与日志 | Codex 在同一 App Server 连接上连续超时只告警一次，读回成功或连接更新后重新开始计数。agy 在认证失败的短时缓存内保留原保护标记，纯目录读取降级为空，显式路由仍返回认证错误。 |

离线夹具对下列不可用状态分别重复探测四次。Codex 无可执行程序时为 0 条日志，账号读取连续超时时每次故障 1 条。Claude SDK 缺失或 CLI 未登录、旧 Cursor 和 Devin 窗口无目录、Devin ACP 不可执行或已收到原生认证拒绝、OpenCode 健康检查失败、agy 缺失或未登录均为 0 条。Grok 的降级复测保留给对应接入验收，在本轮日志判断范围之外。

新增回归 15 条，全量 474 通过、0 失败，六项 check 全过，arch 基线未上调。候选指纹 `7c1fca992072a24043ab8a1d0559f4c5e20540c708e0e98c6653082dab3b9426`。正式服务未操作。

## Grok ACP 与通用性增量审计

起点 `d3ce38ec`。核对 Grok 接入 `daa5c753..deb9bdcc`、最终审计修正和 Devin 原生加载跟进。以下验证均为离线，Grok 与 Devin 的原生限制沿用此前隔离实测。

| 项目 | 结论 |
| --- | --- |
| 写死路径、部署与留存 | PASS。驱动及默认配置未发现开发机专属路径、用户或地址。relay、OpenCode 生成单元通过离线 `systemd-analyze verify`。留存入口要求显式 `--shots`，夹具检查缺值拒绝。 |
| 启动方式及白名单 | 已修正 `cf91aeac`。Grok、Devin 显式 ACP 路径复用可执行校验。Devin 启动拒绝仍报告保护标记。服务环境的九个 `*_BIN` 键与读取处一致，POSIX 窗口启动器也读取 `CURSOR_BIN` 和 `DEVIN_BIN`。原有 agy 普通发现、指定包装器、拒绝真实程序及失败不绕过夹具通过。 |
| 发现和降级 | 已修正 `8650ad3f`、`b90230f0`。Grok 缺 CLI、登录失效分别报告原因，四次重复探测和目录读取只连接一次，零日志。旧 CDP 无可用窗口时可单独显示 `native_window_not_ready`，可用 Grok ACP 仍报告自身动作。 |
| 目录、死代码和重复实现 | PASS。Grok 在统一目录保留 `cursor:acp` 与项目归属。PWA 和 MCP 共用 ACP 帧、窗口视图、持久队列与同一原生发送。Grok 的 `promptId`、模式通知及数值审批 ID 和 Devin 不同，因此保留各自的收据解析。旧 CDP 仍有兼容窗口调用方。共享 composer 保留 MCP 先记录 ID、PWA 刷新后打开与各自的授权边界。 |
| 能力和文档 | 已修正 `149419b3`。Grok 新版编辑器会话不受管。Devin 能力区分共享目录和两个历史交接方向，保留原生 `-32015` 持有证据。范式、接入、外部接口和 MCP 文档与回执对齐。 |

新增四条回归。全量 **478 通过、0 失败**。syntax、imports、page-exports、protocol、app-shell、arch 全过，arch 基线未调整。候选指纹 `e1812b71a7fbdbd13bf92ccc4e09e30e73423b75dcd4537c985efc4ceef213be`。本轮离线审计通过，候选可以进入另行授权的部署验收。

## v571 发布第一阶段

### 版本冻结

从正式 v570（`473fba89`）到 v571 候选（`e72e4450493d9a9d9860a3401d74d4338420012a`）。前端版本字段已经随 `c53e3ac1` 推进至 v571。本次核对 `APP_VERSION`、Service Worker 缓存名、`js/core.js?v=571` 和 `js/overview.js?v=571` 在 HTML 和预缓存清单中的版本，沿用该冻结版本。全量回归 478 通过、0 失败，六项 check 全过。

产品指纹 `e1812b71a7fbdbd13bf92ccc4e09e30e73423b75dcd4537c985efc4ceef213be`。NUC 用 SHA-256 校验过的增量 Git bundle 收到该对象。部署顺序为 NUC 先验收，lihe 交由 Muse 切换。

### NUC 检出与 lihe 切换检查点

NUC 的独立部署单元三次预检均读到在途任务为 0。前两次候选通过六项 check 和进程稳定检查，冒烟工具分别在 OAuth 请求的 Host 校验（HTTP 421）和 token 表单编码（HTTP 401）阶段失败。两轮均未派发任务，分别在 `release-67ksDs` 和 `release-yzkCvu` 记录自动回滚至原指纹。修正验收工具后，在 v570 先验证 OAuth 配对、表单换取 token 和认证后的 `events/list`，随后用同一候选再次切换。

NUC 在 `2026-12-04T18:24:38.013Z` 写入并核对 `CONFIRMED`。切换日志为 `/home/oem/.agent-remote/deploy/release-XCehiS/switch.log`。当前 PID `877647`、`active`、`NRestarts=0`，检出 `e72e4450`。v571 的 core、overview 和 Service Worker 由正式 HTTP 逐字节对照通过。现有 `RA_AGY_BIN=/home/oem/.local/bin/agy` 原样生效，能力报告 `protected=true`、CLI 1.5.23、ACP v1。未设置覆盖的普通启动由 478 项离线回归中的合成可执行文件夹具确认。

| NUC 用例 | 结果 | 回执 |
| --- | --- | --- |
| Claude 基本回合 | PASS | 任务 `7a1017f5-074a-460e-853c-eed832b1301c`、操作 `cb938fc1-901c-4096-86ce-67da7caf0ea6`。原任务 `ACKNOWLEDGED → COMPLETED`，输出 `RA_V571_NUC_CLAUDE_OK`。原生线程 `17782c11-2d3f-433c-9497-b84b56546b09` 已归档，操作 `481911bd-e651-4480-ad80-59a66d1ad93f`。 |
| agy 基本回合 | PASS | 任务 `6ba0299f-9ddd-45e5-bb80-6a99b88ea471`、操作 `3d659614-40bd-4267-8e9f-91f4712659a6`。原任务 `ACKNOWLEDGED → COMPLETED`，输出 `RA_V571_NUC_AGY_PULL_OK`。原生线程 `65b8fe28-7b6e-4463-957e-f7994a8bfa7f` 已关闭，操作 `ad8ff63d-7a51-483b-b4f1-e75c93f02f6c`。 |
| MCP events pull 闭环 | PASS | `events/list` 声明 pull。以同一 agy 任务订阅结束事件，`wait_ms=25000` 在 3195 ms 返回，cursor 为 `1`。校验原任务、线程和消息后 ACK 为 `handled=true`。ACK 后 cursor 不变且队列为空，退订后状态查询返回 `-32024`。 |
| 收尾 | PASS | 六软件容量 `in_use=0`、`complete=true`，测试身份的 UNKNOWN 来源为 0。临时事件订阅及配对测试身份已清理。 |

lihe 正式 3939 当前仍为 v570，PID `51157`、`active`、`NRestarts=0`。Muse 的补丁部署单为 `/home/lihe/atest/ra-v566-delivery/v571-lihe-deploy.json`，确认窗为 1800 秒。切换从指纹 `bda7ca631deb82732ec50d39ebfd924adb8a0d0fe69c2cea6cce57491f4374bf` 到 `e1812b71a7fbdbd13bf92ccc4e09e30e73423b75dcd4537c985efc4ceef213be`。部署者需重查在途账本，本轮取样仍有 1 条 RUNNING。此时尚未安排 lihe 的切换或重启。

| 补丁文件 | SHA-256 |
| --- | --- |
| `v570-to-v571.patch` | `2faae252c0399bce23d5c63998b048b54dd41a2532d31838c0f8c7c9f4d89ba7` |
| `v571-to-v570-rollback.patch` | `e40c1dd9a758d2d68928da888979bc8cddd0dfaf0cd156c621f2efaaf349488b` |

补丁排除 Markdown。正式源树的正向应用与回滚反向应用预检均通过，候选源树通过反向对照。原始回执为 `/home/lihe/atest/ra-v566-delivery/v571-accept-receipts.json`。最终分支推送留给 lihe 冒烟和最终验证后的续做任务。
### lihe 上线与最终验收

lihe 由 Muse 通过补丁模式切到 `e72e4450`（v571）。`~/.agent-remote/deploy/release-4OSzbk/switch.log` 在 2026-12-04T18:34:33.316Z 记录 `CONFIRMED` 和产品指纹 `e1812b71a7fbdbd13bf92ccc4e09e30e73423b75dcd4537c985efc4ceef213be`。复核服务 active、PID `458637`、`NRestarts=0`。正式 HTTP 核对 HTML 中的 `js/core.js?v=571`、`js/overview.js?v=571`，并逐字节核对两项脚本和 Service Worker。测试使用 `~/atest/ra-repair/_shots/v571-lihe-final/project`。

| 项目 | 结论 | 回执 |
| --- | --- | --- |
| Codex App Server 基本回合 | PASS | 任务 `bdc036f6-c960-4316-a206-a4a84cc78426`，操作 `09123af0-44cf-4307-b372-41e26399b89f`，线程 `01a2425f-1f94-7ad2-9c71-02d5d2a766f4`。输出 `RA_V571_LIHE_CODEX_OK`，目录归属 `codex:app-server`。归档操作 `bd9a71f7-acba-4af1-9c9b-d3b2160e2b8d` 成功。 |
| Devin ACP 基本回合 | PASS | 任务 `a0422147-e401-49ef-a446-4c4a5f6f02eb`，操作 `6c21e53e-22ed-455c-871f-07de80f86291`，线程 `acp/devin-cli/shaded-humor`。原任务完成，输出 `RA_V571_LIHE_DEVIN_OK`。MCP 的关闭操作 `67d268dd-30c0-4b09-a6aa-86f96dabfba1` 返回 `native_operation_unsupported`。随后按原生短 ID 调用 `session/close` 返回 `{}`，回读为 `held=false, state=idle`。 |
| Grok ACP 基本回合 | PASS | 任务 `6bc187a5-607c-4821-b5ff-211f99998b86`，操作 `7c0a90f1-02e3-452f-b4ee-ecd9ac6e2a6e`，线程 `acp/grok/b8e26462-5580-4126-9f71-ee1f931b727c`。输出 `RA_V571_LIHE_GROK_OK`，目录归属 `cursor:acp`。关闭操作 `8676da2a-f9ca-4b63-b598-12938b6182c4` 返回 `SUCCEEDED` 和 `{closed:true,persisted:true}`，据原始回执更正夹具对关闭字段的判定。 |
| 统一会话目录 | FAIL | 隔离项目用 `app=devin,window_id=backend` 新建和发送后，原生 ACP v1 的有范围及全局列表均列到 `shaded-humor` 并给出正确 cwd。RA 全局列表与 `list_sessions(app=devin)` 均遗漏该会话。源码中 `server/overview.mjs` 只对声明 `ui.overviewOrder` 的软件调用目录收集器，Devin 定义缺少该字段，导致 `devinOverview.collect` 未参与统一目录。 |
| Events pull | PASS | 用同一个 Codex 任务建立隔离订阅。长轮询在 5266 ms 取得事件 `evt_7bffbf966100a1659d1162ac956faf97406877246abfb39ffbeda7dc84619612`，cursor 为 `1`。校验原生消息和回合后 ACK 为 handled，ACK 后拉取为空，退订后状态查询返回 `-32024`。测试订阅与临时身份已清理。 |
| 容量与 UNKNOWN | 容量 BLOCKED，UNKNOWN PASS | 三项冒烟均已完成，测试会话均已归档或关闭。六软件容量读回均为 complete，除执行本轮验收的 Codex 任务 `89e9b16a-656b-47fa-b6df-0281e476b888` 仍占 1 个名额以外，其余均为 0。全局 UNKNOWN 原有 20 条，验收后仍为同一组 20 条。 |
| 发布门禁 | BLOCKED | 统一目录验收失败，推送未执行。只读查询 `origin/repair/v566` 返回 `770d4ebf3a971ccc2ef574519788a4340ac0cc1f`。 |

离线全量回归 478 通过、0 失败，六项 check 全过。原始回执及补查追加到 `~/atest/ra-v566-delivery/v571-accept-receipts.json`。两台正式服务的 v571 确认记录保留。

### Devin ACP 统一目录遗漏修复

Devin 增加 `ui.overviewOrder: 5`，复用统一概览的现有收集机制，保留其他软件的目录顺序。Codex、Cursor、Claude、OpenCode、agy 已有对应声明。Fusion 工作台从独立分支生成，且没有对应的原生会话收集器。

新增一条离线回归，使用隔离 HOME 中的 Devin ACP 模拟客户端。测试创建并原生关闭模拟会话，验证持久会话仍经 MCP `list_sessions` 和共享概览呈现，项目和原 ID 正确，归属为 `window_id=backend`、`transport=devin:acp`。修复前 MCP 返回空列表，新增断言复现了 lihe 的遗漏。测试结束时关闭模拟连接。实机复验留待部署阶段。

候选运行时指纹 `cd6069ff68ab9fd7ce41d80dd6973aab7ba445668f2d637b77899b1619e6235a`。

全量回归 479 通过、0 失败。syntax、imports、page-exports、protocol、app-shell、arch 六项全过。

## v572 上线第一阶段

版本提交 `4b36c9e8`。同步 `APP_VERSION`、Service Worker 缓存名和 HTML/预缓存的 `js/core.js?v=572`。本轮沿用未改动的 `js/overview.js?v=571`。全量回归 479 通过、0 失败，syntax、imports、page-exports、protocol、app-shell、arch 六项全过。

NUC 以检出模式从 v571 更新至 v572。候选 Git bundle 已校验 SHA-256，切换前及重启前的账本检查均为 `IN_FLIGHT_COUNT 0`。正式 HTTP 提供的 HTML、core、overview 和 Service Worker 与候选逐字节一致。原有 agy 包装器生效，CLI 1.5.23、ACP v1、`protected=true`。

| NUC 冒烟 | 结果 | 回执 |
| --- | --- | --- |
| Claude 基本回合 | PASS | 任务 `cea5e14e-e8ed-4c3c-a51b-1bfb58c32ecf`，操作 `b54ab0af-cdbd-486b-9c6b-999becefcf5d`，原回合 `COMPLETED`，输出 `RA_V572_NUC_CLAUDE_OK`。线程 `6566a365-71a2-4748-b345-97fcefa3ad1d` 已归档，操作 `f3fc5766-b549-48bb-88eb-06dccc625467`。 |
| agy 基本回合 | PASS | 任务 `42bc53b5-bcee-4e63-b799-831a63bbbebc`，操作 `15a7d482-5753-415c-9f68-7beebb32041a`，原回合 `COMPLETED`，输出 `RA_V572_NUC_AGY_PULL_OK`。线程 `45727f39-d389-43bf-8513-9d1a11e63bd3` 已关闭，操作 `832a77c0-df73-4777-9980-23ee50f51948`。 |
| events pull | PASS | 复用上行 agy 任务及操作。订阅后 `wait_ms=25000` 在 3489 ms 返回事件 `evt_3452e0c3b8678baa83d27adbe8ad2cb4ba70b481d171665a5f51048467e06301`。核对任务、线程和原生回合后 ACK 为 `handled=true`，cursor `1` 后拉取为空，退订后状态返回 `-32024`。 |

NUC 六软件容量均为 0，隔离身份的 UNKNOWN 来源为 0，临时订阅和配对身份已清理。2026-12-04T19:10:06.140Z 切换日志记录 `CONFIRMED`，指纹 `b4425f0fd35597eea877b8c8fc2e1bf563d5cd2299a854df83cb4456564f01ae`。复核服务 `active`，PID `888353`，`NRestarts=0`。远端切换日志为 `/home/oem/.agent-remote/deploy/release-1FvOUB/switch.log`。

lihe 正式服务仍为 v571，PID `458637`，`NRestarts=0`。部署单 `/home/lihe/atest/ra-v566-delivery/v572-lihe-deploy.json`，确认窗 1800 秒，起始指纹 `e1812b71a7fbdbd13bf92ccc4e09e30e73423b75dcd4537c985efc4ceef213be`，目标指纹同 NUC。补丁排除 Markdown。正式源树的正向补丁和回滚补丁反向检查均通过，候选源树验证对应逆操作通过。两份补丁的 SHA-256 已复核。

| 补丁 | SHA-256 |
| --- | --- |
| `v571-to-v572.patch` | `dd913cb1bae5e76555c4114afb2b62ab07391dc11e9640b60f8e2ad6a66ef0d5` |
| `v572-to-v571-rollback.patch` | `86a2487bca1cc9fdcbd19b57620da5f42f6efdc01651c7170b838889d3fb8596` |

lihe 预检账本有 1 条 RUNNING。本阶段仅准备部署单。Muse 切换前重查账本，切换后核对 Devin ACP 在统一目录可见且归属为 `devin:acp`。最终验收通过后再推送 `repair/v566`。原始回执为 `/home/lihe/atest/ra-v566-delivery/v572-accept-receipts.json`。

### lihe v572 上线与复验

Muse 使用补丁部署单切换 lihe。日志 `/home/lihe/.agent-remote/deploy/release-zGF0OZ/switch.log` 在 2026-12-04T19:20:43.939Z 记录 `CONFIRMED`，指纹 `b4425f0fd35597eea877b8c8fc2e1bf563d5cd2299a854df83cb4456564f01ae`。复验服务为 `active`，PID `496236`，`NRestarts=0`。正式 HTTP 的 HTML、`js/core.js?v=572`、`js/overview.js?v=571` 和 Service Worker 与冻结候选逐字节一致，`APP_VERSION` 与缓存名均为 v572。

隔离项目为 `/home/lihe/atest/ra-repair/_shots/v572-lihe-final/project`。

| 项目 | 结果 | 原始回执 |
| --- | --- | --- |
| Devin ACP 基本回合和统一目录 | PASS | 任务 `aefa82c7-6978-4bb7-bad2-5eddd7308696`，操作 `d7ce618a-728b-40ff-a3e9-9e2a327bf349`，`COMPLETED` 和输出 `RA_V572_LIHE_DEVIN_OK`。`list_sessions(app=devin)` 和未过滤的统一目录均列出 `acp/devin-cli/four-party`，项目一致，归属 `window_id=backend`、`transport=devin:acp`。Devin CLI 3000.16.16 的 ACP `session/list` 按项目返回原生 ID `four-party`。对同一原生 ID 执行 `session/close` 返回 `{}`，回读 `held=false,state=idle`。 |
| Codex App Server 基本回合 | PASS | 任务 `b9bb870a-d458-4552-a994-3809574c4e76`，操作 `d7f935da-12ee-43c5-9614-f8b9a48705d6`，`COMPLETED` 和输出 `RA_V572_LIHE_CODEX_OK`。归属 `codex:app-server`。线程 `01a24283-5835-7a73-83a3-2a5c6d07631d` 已归档，操作 `f3a2a07c-174f-4215-b34c-0a124e22604c`。 |
| Grok ACP 基本回合 | PASS | 任务 `ae74001c-0644-4f31-9b1a-40c6a77884e3`，操作 `033c6f8f-f601-49cc-88a7-a6e691195f3f`，`COMPLETED` 和输出 `RA_V572_LIHE_GROK_OK`。归属 `cursor:acp`。线程 `acp/grok/a0ef46ff-2840-4f29-9e5d-bddf6bf63bcf` 的关闭操作 `5b948171-1e29-4d37-b24c-3aca13b66437` 返回 `SUCCEEDED`、`{closed:true,persisted:true}`。由原回执修正验收脚本对 `result.ok` 的误判。 |
| Events pull 闭环 | PASS | Codex 同一冒烟任务及操作。发现、订阅、长轮询、ACK、退订均通过。长轮询耗时 4451 ms，事件 `evt_1aa398b9013bd08959947025475ae8e1d8a43a5c2bc7af0444e52eef2a397b0c` 的 cursor 为 `1`。核验原生消息及回合后 ACK 为 handled，确认后拉取为空，退订后状态返回 `-32024`。 |
| UNKNOWN 与测试清理 | PASS | 账本前后均为原有 20 条 UNKNOWN，无新增 ID。三条测试会话均原生关闭或归档。已退订隔离订阅，冒烟配对身份已撤销。 |
| 六软件零占用与推送 | 待发布门禁 | 最近一次六软件读回均为 `complete=true`。仅本轮验收协调任务 `537ccbce-e87c-47df-9686-e34d988a761b` 占用 1 个 Codex 名额。独立用户单元等待原任务结束，重新核对全部占用为 0 且无新增 UNKNOWN 后才尝试推送 `refs/heads/repair/v566`，并读回远端 HEAD。门禁启动前远端 HEAD 为 `770d4ebf3a971ccc2ef574519788a4340ac0cc1f`。 |

原始回执及发布门禁最终结果写入 `/home/lihe/atest/ra-v566-delivery/v572-accept-receipts.json`。

本阶段离线全量回归 479 通过、0 失败，六项 check 全过。

## agy 桌面双路接入

离线候选保留默认创建路由 `agy:acp`，新增 `agy:desktop`。PWA 在统一目录保留独立的 Desktop 和 ACP 项目入口，MCP 用 `window_id=desktop` 和项目路径选择桌面。首次发送后从原生项目和路由读回会话 ID，沿原任务 ID 持久化提交边界与绑定。两种入口使用同一驱动发送、观察、审批、取消及设置。桌面写入检查当前项目、会话、既有草稿、原生控件和最近的用户回合，持有活回合期间限制后续写入。控制回执标明 DOM 观察来源。

受保护方式保留 `RA_AGY_BIN`，桌面支持显式 `RA_AGY_DESKTOP_BIN` 或可核验的成对包装器。两个变量都未设置时，桌面从 PATH 与 `~/.local/bin` 发现并报告 `protected=false`。两配置均使用本地 pipe owner，控制器断开后可重接；包装器失败直接报告原因。接口详见 agy 接入调研（历史路径 `agy-integration.md#桌面传输`）。

NUC Antigravity 2.38.0 / CDP 1.3 的受保护候选驱动在隔离会话 `1154068f-f552-4126-9c95-a15ad3f6274b` 完成新建、续写、目录、文本历史、权限档读写。从原生审批卡答复一次许可后，项目内前台工具 PID `940602` 被原生停止，随后归档该会话。保留桌面运行，探针和 RA 测试终端已关闭。回执、文件哈希和具体证据见 候选驱动复验（历史路径 `backend-unification-probe.md#antigravity-桌面候选驱动复验`）。

新增 10 条回归覆盖双配置与断线重接、明确降级、目录及分库归属、首次发送建账、PWA/MCP 入口、准确控制、防重发与草稿保护。全量回归 489 通过，0 失败。syntax、imports、page-exports、protocol、app-shell、arch 全过，arch 基线未调整。实机用隔离候选的共享驱动验证，PWA/MCP 的入口级回执由离线回归覆盖。纯 CDP 文件夹选择、桌面模型写入、独立 effort、完整工具或附件历史仍未核实。

## v573 上线第一阶段

版本提交 `89eac2f075209a05091ad5174e5a96f200925c08`。`APP_VERSION`、Service Worker 缓存名、HTML 与预缓存中的 `js/core.js?v=573` 已同步。其余前端资源未修改。全量回归 489 通过、0 失败，syntax、imports、page-exports、protocol、app-shell、arch 六项全过。

NUC 经检出模式部署，bundle SHA-256 为 `ea184d4e363c87fcdf2835bcd80e3d7644cc49a6002c9c0eec98c6a9c853d907`。独立切换操作 `0c83bb2c-b76a-4c69-8907-99499a47a2a0`，账本三次检查均为 0。候选 HTTP 的 HTML、core、overview 与 Service Worker 同候选源码逐字节一致。原 `RA_AGY_BIN` 生效，桌面通过新服务的显式包装器和私有 socket 配置关联既有 owner。候选 PID `949510`，`NRestarts=0`。

| NUC 验收 | 结果 | 证据 |
| --- | --- | --- |
| Claude 基本回合 | PASS | 任务 `898c24d4-c3e1-48d1-8125-270c0c4d544d`、操作 `4b565c7b-8b31-5fdf-92c5-ec51c4b0cf59`，`COMPLETED`，输出 `RA_V573_NUC_CLAUDE_OK`。原生线程归档操作 `299ed7d6-96a5-4f27-a6d5-50aa643fbd7d` 为 `SUCCEEDED`。 |
| agy ACP 基本回合 | PASS | 任务 `82a95a84-0bee-4c80-80c4-048e9640082a`、操作 `73710412-e848-5eee-8be7-02c7d2c9371c`，`COMPLETED/end_turn`，输出 `RA_V573_NUC_AGY_PULL_OK`。原生关闭操作 `75e5f3ee-20c9-4f19-8db4-1b10da28a9b7` 为 `SUCCEEDED`。 |
| events pull | PASS | 使用同一 ACP 任务与操作，隔离订阅发现、拉取、ACK 与退订闭环通过。长轮询 3157 ms 返回事件 `evt_9ab23d80f807507d9214edd65d7f7093f914dd901d36d74bc99052a3d1c6a58b`，ACK 为 `handled=true`，ACK 后重拉为空，退订后状态返回 `-32024`。 |
| agy Desktop 基本回合 | FAIL | 任务 `65b36f9f-945b-4aa6-84ab-829fd130d399`、操作 `49dbb469-ef0d-511d-9416-aaf487a88d3b`，原生会话 `14112ba3-dcb0-4880-a6c5-ceb809b0f9a8`。提交 `ACKNOWLEDGED`，五次读回仍为 `ACKNOWLEDGED/binding_mismatch`。回滚后从该原生 ID 核对隔离目录和空闲状态，并确认原回复标记匹配。 |
| RA 统一目录的桌面归属 | BLOCKED | 与桌面发送相同的 task 和 operation。正式验收流程因缺少任务终态而在目录步骤前停止。原生桌面目录按同一 ID 和项目命中，正式 RA 统一目录的归属仍待复验。 |

用同一组绑定字段离线复现，`tools.mjs` 的提交请求未带 `project_scope`，桌面驱动用保存在发送回合里的绑定返回进度。账本读回时要求与已有 `project_scope` 完全一致，`sameBinding` 拒绝观察结果。合成回合只补齐该字段后，原进度接口返回 `confirmedCompletion=true`。另外，桌面 `manage_session` 的地址校验与驱动要求冲突。同传窗口与路径返回 `invalid_project_path`，省略路径会被驱动判为 `native_project_context_mismatch`。

NUC 切换日志在 `/home/oem/.agent-remote/deploy/release-FR2y0W/switch.log`。2026-12-05T01:13:39.057Z 记录 `ROLLED_BACK b4425f0fd35597eea877b8c8fc2e1bf563d5cd2299a854df83cb4456564f01ae`。回滚后 HTTP 为 v572，服务 active，PID `950632`，`NRestarts=0`。桌面 owner 保留原 PID `937352`。桌面归档由独立隔离探针沿原 ID 补做，操作 `a2af95d3-05ad-48a5-ab30-737d9e4a14e5` 确认归档和目录移除。临时订阅、配对身份和探查终端已清理。桌面任务在回滚后为 `UNKNOWN/native_occupancy_unverified`，六软件占用均为 0。原始脚本把 ACP 的 PASS 写进旧的 `agy` 字段，原始回执保留该输出，汇总以原任务终态为准。

lihe 从 v572 到 v573 的补丁以冻结候选生成并排除 Markdown。正式树正向及回滚补丁反向 `git apply --check` 通过，候选树的回滚及正向补丁反向检查也通过。预检时 lihe 仍有 1 个 Codex 名额占用。部署单为 `/home/lihe/atest/ra-v566-delivery/v573-lihe-deploy.json`，确认窗口 1800 秒。起始指纹 `b4425f0fd35597eea877b8c8fc2e1bf563d5cd2299a854df83cb4456564f01ae`，目标指纹 `5333be651d2c40808c8d87bceec465033d5ef0f743671c9290de41aa0f489fc0`。

| 补丁 | SHA-256 |
| --- | --- |
| `v572-to-v573.patch` | `eb95a3ad30288b2dfa7107bf084a9862d16c268f5ec924f9b077461e86d51d18` |
| `v573-to-v572-rollback.patch` | `0b0d3c13b6701811757d7448e4ba13a6de0fb5b0d74c1138bff53f5ccece7c99` |

lihe 正式 3939 仍为 v572。待修复 NUC 核心项并复验后重新冻结部署单。汇总回执为 `/home/lihe/atest/ra-v566-delivery/v573-accept-receipts.json`，原始冒烟回执为同目录 `v573-nuc-smoke-raw.json`。

### v573 agy 桌面回执与归档修复

复现沿用 NUC 原任务 `65b36f9f-945b-4aa6-84ab-829fd130d399` 的观察链。旧代码的公开 `submit_task → get_task` 在原生回合结束后仍返回 `ACKNOWLEDGED/binding_mismatch`。任务提交现在使用已持久化的 `project_scope` 构造派发绑定，子目录保留各自的 `project_path`。原任务、消息、轮次和结果的证据仍由账本现有规则核对。

桌面传输声明会话地址必须同时携带窗口和项目。MCP `describe` 和参数校验使用该声明。归档同时核对 `window_id=desktop`、`project_path` 与原生 `thread_id`。Fusion 归档查询同时匹配调用方提供的窗口和项目，避免同 ID、同项目的其他传输抢占操作。ACP 及其他软件的已有地址继续使用原契约。

新增 5 条回归。受保护包装器与普通 PATH 配置各覆盖两条公开入口用例，分别核对原任务终态入账和归档。另有一条验证 `describe` 和既有软件地址。用旧代码复现 5 条失败，修复后均通过。全量 494 条通过、0 失败，syntax、imports、page-exports、protocol、app-shell、arch 全过。

本地发布材料 `_shots/v573-release/mcp-smoke.mjs` 在 ACP 冒烟开始和成功时均更新 `agy_acp`，脚本语法和状态键一致性检查通过。原始冒烟回执仍保留。修复后的运行时指纹为 `8e0c03dbbf66fa65d19678e28f34291a0ded7902b8b3f8e0594de74013ec380f`。NUC 和 lihe 仍为 v572，待重新冻结 v573 并实机复验。既有部署单对应第一次 v573 候选。

### v573 修复后的第二轮上线第一阶段

候选 `be5b9dd75540ebe231a292202863ee0b1c811769` 保持 v573。前端与版本提交 `89eac2f0` 一致，`APP_VERSION`、Service Worker 缓存名及 HTML 和预缓存的 `js/core.js?v=573` 均通过核对。候选离线回归 494 通过、0 失败。NUC 切换单元的六项 check 全过，HTML、core、overview 与 Service Worker 的正式 HTTP 读回和候选文件逐字节一致。

NUC 通过检出模式切换。无在途任务，切换日志三次记录 `IN_FLIGHT_COUNT 0`。切换操作 `7197461e-0c4a-4552-8a4f-97fe49722707`，传输 bundle SHA-256 为 `edfefe11158f1141c18cfe6e4608f205355fa7ec3b492b35fd33f25761601ee9`。原 `RA_AGY_BIN` 继续生效，CLI 1.5.23 / ACP v1 报告 `protected=true`。桌面 2.38.0 通过原来的防护 owner 运行，日志和复核均显示 owner PID `937352`。

| NUC 验收 | 结果 | 证据 |
| --- | --- | --- |
| Claude 基本回合 | PASS | 任务 `3426a0e2-e540-4b8b-bbcf-178cbe036fee`、操作 `6c70f17a-111d-59dd-8414-168729e519fe`，`COMPLETED`，输出 `RA_V573_R2_NUC_CLAUDE_OK`。归档操作 `87d2df49-b602-4010-a246-15e0309d0511` 为 `SUCCEEDED`。 |
| agy ACP 基本回合 | PASS | 任务 `39e5be1e-b7ad-4090-821c-f6ccd1a1227b`、操作 `077d9432-1992-5d3a-a766-a51448874705`，`COMPLETED`，输出 `RA_V573_R2_NUC_AGY_PULL_OK`。关闭操作 `1fa6a336-cb26-4b10-8da1-2aa1b08653b6` 为 `SUCCEEDED`。 |
| agy 桌面基本回合 | PASS | 任务 `1cb9212c-a8e1-4a5e-8978-e9190a0b137d`、操作 `d2423296-5efb-5e08-94bd-36b59bf5d8fd`，原会话 `9c920685-51f0-4c2f-80f5-cf4a8df5dd05`，由 `ACKNOWLEDGED` 读回 `COMPLETED`。项目和 `project_scope` 均与隔离目录一致，原生消息及轮次观察 ID 一致，结果 `desktop-result-f033382575f7125d275ec99cc91741cf`，输出 `RA_V573_R2_NUC_AGY_DESKTOP_OK`。 |
| 统一目录及桌面归档 | PASS | `list_sessions(app=agy)` 和全软件 `list_sessions` 均按同一项目和原生会话 ID 命中，返回 `window_id=desktop`、`transport=agy:desktop`。公开 MCP 归档操作 `10fbb819-adcf-4210-9aac-5ea29f7c410b` 返回 `SUCCEEDED`、`archived=true` 与原生会话 ID，归档后目录不再列出该会话。 |
| events pull | PASS | 使用同一 ACP 任务及操作。长轮询 3262 ms 返回事件 `evt_e2def166ad983d67bf8a08e20fcf44ac662af8c8d1d6fcc024252c08e6564ba8`。ACK 为 `handled=true`，重拉为空，退订后返回 `-32024`。 |

NUC 日志 `/home/oem/.agent-remote/deploy/release-YlaVxd/switch.log` 在 2026-12-05T01:40:11.796Z 记录 `CONFIRMED 8e0c03dbbf66fa65d19678e28f34291a0ded7902b8b3f8e0594de74013ec380f`。确认后服务 active、PID `959002`、`NRestarts=0`、HTTP v573。六软件占用均为 0，隔离身份的 UNKNOWN 为 0。三条测试会话均已归档或关闭，测试订阅已退订，隔离身份已撤销，最终核对终端关闭操作 `1ed7883a-ce49-4a2c-b94f-df590b5444ee` 返回 `closed=true`。桌面继续运行。

lihe 新部署单为 `/home/lihe/atest/ra-v566-delivery/v573-r2-lihe-deploy.json`，确认窗口 1800 秒。基线为 v572 `b4425f0fd35597eea877b8c8fc2e1bf563d5cd2299a854df83cb4456564f01ae`，目标为 v573 `8e0c03dbbf66fa65d19678e28f34291a0ded7902b8b3f8e0594de74013ec380f`。正反补丁排除 Markdown，在正式树及候选树均完成正反方向适用性核对。

| 补丁 | SHA-256 |
| --- | --- |
| `v572-to-v573-r2.patch` | `9819e6eb1a9613b4a880f342e12c556f60482ac52a0dc268f44a18fda6552fdc` |
| `v573-r2-to-v572-rollback.patch` | `d0c7006514362aee0d09cf118505ab7c175e12248273b2672dcc9429ec0c523e` |

lihe 本阶段保持 v572。预检时 lihe 有 1 个 Codex 名额占用。Muse 切换前按新部署单重查指纹与在途账本，lihe 复验后由续做任务推送。回执追加到 `/home/lihe/atest/ra-v566-delivery/v573-accept-receipts.json`，旧结果保留在 `first_attempt`，第二轮原始回执为同目录的 `v573-r2-nuc-smoke-raw.json`。


### v573 agy 桌面四项补测预检

NUC 正式中继持有 Antigravity Desktop 2.38.0 的唯一 CDP 写连接。新探针收到 `agy_desktop_writer_claimed`，新隔离项目的正式 RA 预检返回 `agy_desktop_project_not_bound`，无原生会话创建。纯 CDP 选目录、模型读写、独立 effort、工具和图片历史均暂记 BLOCKED。保留既有能力边界。无新增回归，全量 494 通过、0 失败，六项 check 全过。四项记录及操作 ID（历史路径 `backend-unification-probe.md#antigravity-v573-桌面四项补测预检`）

### v573 agy 桌面释放写连接复验

NUC 在三次账本空闲的维护窗口短暂停启同一 v573。受保护桌面进程保持运行，探针取得 CDP 写连接。定位 New Project 后确认系统目录选择器是新隔离项目的前置条件。四项仍记 BLOCKED，保留既有能力边界。最终中继 PID `977052`，`active`，`NRestarts=0`。恢复后 Claude 和 agy ACP 冒烟完成并收尾，agy Desktop 预检因隔离目录未绑定而阻塞。全量 494 通过、0 失败，六项 check 全过，新增回归 0 条。证据及冒烟任务（历史路径 `backend-unification-probe.md#antigravity-v573-桌面释放写连接复验`）

### v573 agy 桌面绑定后复验

原生项目路径确认是本轮已有的 `project`。纯 CDP 选目录仍 BLOCKED，系统选择器绑定后 Local cwd 验证通过。模型写入与独立 effort BLOCKED。64×40 图片与文本按原生 ID 重开一致，工具输出缺少可核对的结果块，完整历史 FAIL，保留现有降级。NUC 最终恢复 v573，Claude、agy ACP 和 agy Desktop 的正式冒烟均为 COMPLETED。测试会话已收尾，六软件占用为 0。无源码变更，无新增回归，全量 494 通过、0 失败，六项 check 全过。原生证据（历史路径 `backend-unification-probe.md#antigravity-v573-桌面绑定后复验`）

### Antigravity RA-MCP、Hub 与手机 PWA 联调

基线为 `repair/v566` 的 `9218e800`。本地 PWA 缓存版本推进到 v580。候选工作树运行时指纹为 `e8a650b8d8a86a26a971e4e7fa6f3a38ddadf82536df508f46cee8d678eeefca`。

- 桌面 `send_message` 原先要求直接操作具备账本任务 ID，并且未向直接发送的提交边界提供可核对的消息标识。现按原操作 ID 锚定桌面观察回执。只有同一项目、会话和发送的用户消息得到原生确认后，`operation_status` 才把 UNKNOWN 读回 ACKNOWLEDGED。提交后的 CDP 回执丢失仍继续观察原操作。
- 公共 MCP 回执按传输的寻址声明保留 `project_path`。ACP 历史明确返回 `agy:acp`，桌面历史返回 `agy:desktop`。ACP 目录不可用时仍可读取受管桌面目录。已核对 `list_agents`、两传输 compatibility、APP 容量及 UNKNOWN 统计。普通 ACP 回放缺稳定历史 ID，桌面回放仍限可见文本。
- ACP 原生声明支持 `session/close` 时，`list_session_actions` 给出 `close`。Desktop 用原生归档收尾。其 `close`、直接队列和提问返回 `native_operation_unsupported`。两传输的直接发送在确认原生活动后计占用，回合结束释放。Hub 的路由与适配器夹具覆盖了 ACP 首发、续写、队列读/撤、权限、取消、设置、close，以及桌面延期回执、审批、取消、权限档与归档。第二台合成电脑无法查到第一台电脑的操作。
- 手机「项目与会话」中的 Antigravity 在收到目录或运行状态后刷新。已有后台入口和已绑定桌面项目可分别打开。桌面入口带完整项目范围，切换时对照中继返回的项目路径。网格保留 128px 最小列宽、就绪排序和状态点。原占位字母标识替换为 Google 官方透明全彩 SVG，概览和网格仅渲染一枚图标，标题头像、侧栏和管理列表复用同一资源。[Google Antigravity Press Assets](https://antigravity.google/press)
- `app/js/sheets.js` 移除未探测到状态时的「请先打开此 Agent」和管理页常驻的「已运行，请开启调试端口」「未启动」。切换页的「没有找到窗口」改为「暂无可用 Agent」。「启动未打开的 Agent」只列出已安装、确可启动且当前不可用的软件。`app/js/gate.js` 的常规状态屏蔽「Devin 窗口未打开」等缺窗提示、`CDP 不可用` 和 `window-unavailable`。实际启动失败、版本诊断、未登录、连接失败、项目未绑定及原生审批保留。

lihe 本机的 PATH、`~/.local/bin/agy`、`RA_AGY_BIN` 与 `~/.local/opt/agy` 均无可用 CLI 启动目标，驱动返回 `agy_cli_unavailable`。桌面包装脚本仍在，脚本查找的四个应用目标均不存在，本机也没有桌面进程和受管 socket，驱动返回 `agy_desktop_window_not_open`。启用 CLI 后在电脑端完成登录。防护机器将 `RA_AGY_BIN` 指向可执行包装脚本的绝对路径。桌面需安装并通过受管入口启动，登录后绑定本地项目。[官方 CLI 安装与登录](https://antigravity.google/docs/cli-getting-started?hl=en)

NUC 通过 `~/.local/bin/agy` 启动 ACP 1.5.23。在 `~/atest/agy-accept/mcp-hub-qa-mOEPCLd4/` 的临时副本与数据目录，通过独立回环 MCP HTTP `127.0.0.1:35283` 测试。能力探测仅限 agy，`protected=true`，ACP 协议版本为 1。所有真实回合只使用会话 `a0305c19-3f50-489b-bde5-bd8e19637a0d`。

| NUC 项目 | 结果 | 原生及账本回执 |
| --- | --- | --- |
| 首轮、目录、历史和设置读取 | PASS | 任务 `23d5b477-c20a-42ac-b4af-d4bea3abafef`，操作 `877958f9-0bd6-461e-8d37-231e298e19c6`。COMPLETED，输出 `RA_AGY_MCP_NUC_OK`。目录返回 `agy:acp`，历史读回两条消息，权限档为 `default`。 |
| 运行中取消 | PASS | 任务 `c2459a27-f186-482e-88db-b0a2e580fe43`；发送操作 `98195729-23bd-4d66-8d6f-7c3c279c98fe`。取消操作 `de00cfa8-f246-482a-8178-bfc89d0026cf` 先为 RUNNING，按原任务 ID 读回 CANCELLED。 |
| 同会话持久排队 | PASS | 任务 `a305d34a-278b-420c-825d-ce2561db77f8`，操作 `857dc930-9f47-495a-8723-f6df3eea7b67`。从 QUEUED 在原会话晋升为 COMPLETED，历史中只有一次 `RA_AGY_MCP_NUC_QUEUE_OK`。 |
| 收尾 | PASS | `in_use=0`，本轮 UNKNOWN 为 0。关闭会话操作 `56043f62-0686-4d83-9ffb-8ad7b0489837` 为 SUCCEEDED。临时 HTTP 实例退出 0，测试终端关闭操作 `95749008-0a57-4126-98c4-cd2477746321` 返回 `closed=true`。 |
| NUC Desktop 实机写入 | BLOCKED | 现有受管桌面 socket 已有活动连接。隔离实例没有独立、已登录的桌面 owner，故返回 `agy_desktop_window_not_open`。双路寻址、桌面审批与取消均有离线夹具证据。 |

NUC 原始回执为 `~/atest/agy-accept/mcp-hub-qa-mOEPCLd4/receipts-r2.log`，本地副本 `_shots/agy-mcp-hub-qa/nuc-acp-receipts.log`。SHA-256 为 `5e5d4d51d0ab4e422bd508206bf687e6e3301979a1e7c013a98d5a7431697e3b`。Hub 多电脑路由、ACP 一次审批与原生设置写入在隔离夹具验证。正式服务未切换或重启。

回归新增 3 条，并扩展 1 条公开 ACP 回归。全量回归 497 通过、0 失败，退出码 0。`npm run check` 和六项 check 均通过。arch 为 5 条已审查分支、42 个入口直接导入、24 项动作计数，基线保持原值。

## 后台会话重构第三阶段

从 `refactor/backend-session-stage1` 的 `cf669b23` 继续，候选前端升至 v581。运行时指纹 `f06d7f9d41b3e54b676ce8f07add896e81a7a87188a4a9c84b1b4f87a6209da9`。

- Cursor 在同一个软件 ID 下以传输区分 Grok ACP 和旧版 Cursor 桌面。两路的项目目录键、状态缓存和恢复选择各自维护。旧的共享状态缓存仍留在存储中，新视图按传输重新收集证据。PWA 选择器显示两个原生入口，已知桌面项目没有窗口时走项目启动流程。同一会话 ID 与不匹配的传输地址组合直接拒绝。
- Fusion 的六条执行传输分别为 `codex:app-server`、`claude:agent-sdk`、`opencode:api`、`devin:acp`、`agy:acp`、`cursor:acp`。OpenCode 沿用仅 Worker 的角色。非本机项目由目标机上的 Remote Agent 执行，既有显式 RA Peer Worker 路由继续独立工作。旧窗口 Binding 原样保存在账本中，启用、读取和控制时明确要求新建后台工作台。
- Grok 主控在新建和加载原生会话时带本工作台的 HTTP MCP 配置。工具 HTTP 请求与原生 ACP 回合、工具 ID 和参数核对后才交给 Fusion。Grok 的正常完成、取消、失败和断连按原轮次结算。已登记轮次丢失且原生会话可以重新加载时记录 `grok_acp_native_turn_lost`。尚未确认的请求保留原提交证据，等待对账。Fusion 主控和 Worker 从 Cursor 普通态势中排除，排除键包含归属传输。
- Grok 仍需实机核对 MCP 工具更新中的原生身份字段和 Fusion 工作台完整闭环。只有 CLI 声明 HTTP MCP 时才允许主控准备。Grok 的原生归档和可验证的只读 Worker 沙箱目前没有接入依据。
- 移除 Window Fusion 的 CDP 提供器、窗口租约与绑定迁移、工具注入、信任按钮和专用夹具。Cursor、Devin、Codex 普通桌面会话继续使用其有调用方的 CDP、审批和回执辅助函数。

离线回归 509 通过、0 失败。新增四个回归用例，替换一个旧窗口创建用例，移除两个旧窗口 Fusion 用例。全量静态检查、六项指定检查与 `app-globals` 全部通过。arch 为 5 处已审查分支、38 处直接原生导入、24 个动作指标，基线文件没有变化。

### 第三阶段文件清单

| 文件 | 改动 |
| --- | --- |
| `app/index.html` | 更新三个本轮脚本的资源版本。 |
| `app/js/core.js` | 前端版本升至 v581。 |
| `app/js/fusion.js` | 删除窗口工作区信任入口。 |
| `app/js/sheets.js` | 分别展示、选择 Cursor 桌面和 Grok ACP。 |
| `app/sw.js` | 同步缓存和预缓存清单。 |
| `docs/refactor/native-call-matrix.md` | 更新 Fusion 调用链和桌面入口边界。 |
| `docs/refactor/native-driver-progress.md` | 记录范围、原生边界与回归结果。 |
| `lib/session-library.mjs` | 状态缓存增加可选的传输维度。 |
| `scripts/browser-tests/blocks/fusion-extra.mjs` | 去掉窗口信任夹具分支。 |
| `scripts/browser-tests/blocks/fusion.mjs` | 去掉窗口信任操作。 |
| `server/agent/projects.mjs` | 给桌面项目明确传入目标软件，连接关闭的项目窗口。 |
| `server/agent/session-actions.mjs` | 会话批量操作按传输核对 Fusion 占用。 |
| `server/agents/definitions.mjs` | 声明 Cursor 传输身份和六条后台 Fusion 路由。 |
| `server/agents/registry.mjs` | 注册 Grok ACP Fusion 提供器。 |
| `server/drivers/codex/fusion/app-server.mjs` | 统一公开传输标识。 |
| `server/drivers/codex/overview.mjs` | 使用统一排除键。 |
| `server/drivers/codex/window/page/session-actions.js` | 删除失去调用方的窗口绑定。 |
| `server/drivers/cursor/acp/driver.mjs` | 传递会话级 MCP 配置。 |
| `server/drivers/cursor/acp/fusion.mjs` | 新增原生 Fusion 生命周期。 |
| `server/drivers/cursor/acp/overview.mjs` | 按传输显示目录并排除 Fusion 主控和子任务。 |
| `server/drivers/cursor/acp/state.mjs` | 保存原生终态证据，核对加载和发送的 MCP 配置。 |
| `server/drivers/cursor/acp/task.mjs` | 拒绝跨传输的任务地址组合。 |
| `server/drivers/cursor/acp/ui.mjs` | PWA 主控发送使用已绑定的 ACP 工具通道。 |
| `server/drivers/cursor/fusion.mjs` | 删除 CDP Fusion 提供器。 |
| `server/drivers/cursor/index.mjs` | 导出后台 Fusion 提供器。 |
| `server/drivers/cursor/overview.mjs` | 标注桌面归属并过滤来自 ACP 的 ID。 |
| `server/drivers/cursor/page/fusion-tools.js` | 删除窗口 MCP 注入。 |
| `server/drivers/cursor/page/session-actions.js` | 删除旧窗口 Fusion 创建、解绑和项目定位分支。 |
| `server/drivers/cursor/ui.mjs` | 限定两路附着、恢复、发现和桌面打开行为。 |
| `server/drivers/devin/fusion-acp.mjs` | 复用 ACP 原生工具核对。 |
| `server/drivers/opencode/fusion.mjs` | 统一公开传输标识。 |
| `server/drivers/shared/acp-fusion-tools.mjs` | 新增 ACP 原生工具身份和参数核对。 |
| `server/drivers/shared/acp-window-ui.mjs` | 支持主控 HTTP MCP，按项目隔离活回合。 |
| `server/drivers/shared/desktop-window-provider.mjs` | 删除窗口 Fusion 基类。 |
| `server/drivers/shared/page/fusion-tools.js` | 删除窗口通用工具分派。 |
| `server/drivers/shared/page/session-actions.js` | 删除窗口工具、绑定和发送错误兼容分支。 |
| `server/fusion/agent.mjs` | 删除 CDP 运行、监听、建绑、模型目录和清理分支。 |
| `server/fusion/controller.mjs` | 接受已结束的精确原生轮次，保留取消证据。 |
| `server/fusion/owner.mjs` | 移除窗口信任与准备流程。 |
| `server/fusion/presenter.mjs` | 只输出当前已登记的后台访问目标。 |
| `server/fusion/provider-contract.mjs` | 校验后台提供器、角色和本机项目。 |
| `server/fusion/providers/window.mjs` | 删除旧窗口运行契约。 |
| `server/fusion/runner.mjs` | 收口模型候选与窗口遗留释放。 |
| `server/fusion/state.mjs` | 删除窗口兼容迁移，按传输核对占用。 |
| `server/latency.mjs` | 跳过后台条目的渲染器延迟探测。 |
| `server/overview.mjs` | 隔离项目目录、选择和状态回填。 |
| `server/page/build.mjs` | 停止加载已删除的窗口工具片段。 |
| `server/project-windows.mjs` | 以传输感知的会话键收集 Fusion 排除项。 |
| `server/routes.mjs` | 显式传输附着跳过通用启动发现。 |
| `server/session.mjs` | 移除普通窗口对 Fusion 主会话的旧同步。 |
| `server/session/navigation.mjs` | 显式后台早路由及关闭项目窗口的桌面重开。 |
| `server/session/selection-recovery.mjs` | 只恢复与目标传输匹配的选择。 |
| `server/windows.mjs` | 分别发现、列出后台和桌面入口。 |
| `test/regression/backend-binding.test.mjs` | 核对旧 Codex 窗口绑定明确拒绝。 |
| `test/regression/cursor-page.test.mjs` | 覆盖旧 Fusion 入口无写入，保留普通桌面创建回归。 |
| `test/regression/desktop-drivers.test.mjs` | 核对桌面驱动与后台 Fusion 注册。 |
| `test/regression/devin-acp-stage2.test.mjs` | 核对旧 Devin 窗口绑定明确拒绝。 |
| `test/regression/fixtures/grok-acp.mjs` | 补充合成原生 MCP、取消和错误回执。 |
| `test/regression/fusion-provider.test.mjs` | 核对后台注册与远程项目限制。 |
| `test/regression/grok-acp-entries.test.mjs` | 覆盖传输地址、目录、选择器和关闭窗口导航。 |
| `test/regression/grok-acp.test.mjs` | 覆盖原生回合终态和 MCP 工具回调。 |
| `test/regression/native-window-entries.test.mjs` | 删除已下线的窗口 Fusion 夹具。 |

## 后端架构重构阶段 4 · 本地窗口与 Codex App Server

Codex 的会话目录、历史和回合控制统一走 App Server。已打开的 VS Code 只保留可选的最近会话列表刷新。Remote-SSH 工作区不再作为本机代理项目，显式旧请求会引导到目标机器的 Remote Agent。已移除旧 IDE 终端注入和残留的 Window Fusion 分支。

候选前端同步到 v582。源码指纹、保留边界和逐文件清单见 [阶段 4 记录](../repair/backend-session-stage4.md)。


## 后端重构阶段 5 · 终审

本轮基于 `82073010`，在 `refactor/backend-session-stage1` 的隔离工作树完成。正式工作区的 v591 待合入时对齐。候选 `APP_VERSION`、Service Worker 的 `CACHE` 和首页自有资源查询串统一为 v583。xterm 使用其独立包版本 6.0.0。离线检查验证 83 项预缓存资源的存在、版本、重复和引用关系，并初始化页面帮助函数包。注入导出从 131 项收至 117 项，保留旧版 Cursor 和 Devin 桌面仍使用的普通会话操作和原生删除读回。

Antigravity 的 PWA 项目地址、MCP 无窗口地址、Fusion 地址统一指向 ACP 身份。Desktop 身份独立。即使两个原生存储返回相同 ID，态势目录和状态、会话库收藏、PWA 排序缓存与 Fusion 排除项仍分轨。旧版未记录归属的 Antigravity 收藏保存在原始记录中，可在正确传输重新收藏。MCP 的合法地址校验保持原契约。

Fusion 的后台传输分别为 Codex App Server、Claude SDK、OpenCode API、Devin ACP、Grok ACP、Antigravity ACP。OpenCode 只提供 Worker。移除旧 Codex 桌面创建探测与无人调用的 Window Fusion 清理入口。已有窗口 Fusion 地址和非本地远程路径仍会收到明确拒绝。旧版 Cursor CDP 与 Devin CDP 的原生审批回执仍由各自传输读取。

运行时指纹 `c5c02794f51452e38221cb6d596a036125ce5f200e4897d97a6c47ce4ae8acd6`，检查脚本指纹 `da97646edcfc3964cd785c4815b4283d30fd43a4bfd8dec3327642502002ac77`。

全量离线回归 493 通过、0 失败、2 个既有跳过。新增 Fusion 六条后台注册与拒绝用例、Antigravity PWA 分轨缓存用例，扩展同 ID 后端目录和会话库回归。`npm run check` 和显式六项检查加 `app-globals` 全通过。架构基线保持原值。配对浏览器只枚举用例，实机留待候选合入后验收。

### 合入并手动重启后的冒烟清单

1. PWA 清缓存重开。核对首页、脚本和 Service Worker 的版本一致，登录入口与旧设备配对可用。
2. Codex 没开 VS Code 时新建、续写、读取历史和处理审批，再用已打开的侧边栏确认同一原生线程可见。
3. Devin 默认 ACP 新建与续写。桌面已持有的隔离会话只走已确认的桌面归属，释放后按同 ID 读历史。
4. Grok CLI 走 ACP。兼容旧版 Cursor 在项目窗口未打开时可按项目唤起 CDP，目录按来源标注，两路不可串用。
5. Antigravity 在 ACP 和已绑定的 Desktop 各新建一轮，分别核对历史、停止、权限和会话库归属。
6. Claude SDK 权限允许一次后取消。OpenCode 在原生服务可用时走 API 验证基本回合和终止。
7. Fusion 用已可用的后台主控派发一个隔离子任务，核对回调和收尾。非本地项目应提示切换到目标机器的 Remote Agent。
8. RA 独立终端、项目内文件读写和改动列表均可用。清理测试会话并核对任务占用归零。

### 阶段 5 文件清单

| 路径 | 修改 |
| --- | --- |
| `AGENTS.md` | 同步后台主路径和双轨规则。 |
| `HANDOFF.md` | 登记阶段 5 候选并区分历史部署证据。 |
| `README.en.md` | 同步英文安装、原理与全后台 Fusion 说明。 |
| `README.md` | 同步安装、原理与全后台 Fusion 说明。 |
| `app/app.css` | 同步 Antigravity 图标资源版本。 |
| `app/approve.html` | 同步审批入口的依赖版本。 |
| `app/i18n.js` | 移除旧 IDE 终端文案。 |
| `app/index.html` | 同步首页静态资源查询串。 |
| `app/js/core.js` | v583，隔离 Antigravity 会话目录缓存。 |
| `app/js/files.js` | 移除旧远程窗口项目标签。 |
| `app/js/fusion.js` | 移除工作台内旧远程窗口字段展示。 |
| `app/js/history.js` | 移除下线的 Codex 窗口登录状态。 |
| `app/js/local-voice.js` | 同步语音 worklet 资源版本。 |
| `app/js/notify.js` | 同步 Push Worker 注册版本。 |
| `app/js/sheets.js` | 按传输核对收藏、会话变更与排序缓存，清除 Codex 桌面 Retry 文案。 |
| `app/push-sw.js` | 同步共享规则依赖。 |
| `app/sw.js` | 同步 CACHE、SHELL 与预缓存资源版本。 |
| `docs/refactor/adding-an-app.md` | 更新 Codex、Devin、Grok、Antigravity 样例。 |
| `docs/refactor/native-call-matrix.md` | 更新 PWA、MCP、Fusion 的实际调用关系。 |
| `docs/refactor/native-driver-progress.md` | 本节记录候选、逐文件清单及冒烟范围。 |
| `docs/refactor/transport-paradigm.md` | 更新各软件传输和 Fusion 项目范围。 |
| `lib/files.mjs` | 移除无调用的工作区标题查找。 |
| `lib/session-library.mjs` | 按归属核对收藏、原生状态和会话变更。 |
| `scripts/check.mjs` | 实际初始化注入包并校验完整预缓存清单。 |
| `scripts/page-exports.json` | 登记删除废弃导出后的 117 个帮助函数。 |
| `server/agent/chat.mjs` | 传递会话地址以记录项目使用状态。 |
| `server/agents/definitions.mjs` | 统一会话身份和 Fusion 注册校验。 |
| `server/agents/registry.mjs` | 移除无调用的代理 ID 导出。 |
| `server/drivers/agy/overview.mjs` | 分轨收录、筛选并按身份应用 Fusion 排除项。 |
| `server/drivers/codex/ui/account-usage.mjs` | 去除无人使用的桌面额度兜底比较。 |
| `server/drivers/compatibility.mjs` | 移除已下线的 Codex CDP 聊天能力条目。 |
| `server/drivers/cursor/page/session-actions.js` | 明确旧版 Cursor 仍使用的会话设置方法。 |
| `server/drivers/cursor/page/turn-receipt.js` | 调整会话设置引用。 |
| `server/drivers/cursor/task-native.mjs` | 使用通用桌面原生交互状态名称。 |
| `server/drivers/devin/page/agents.js` | 移除无调用的旧历史加载与滚动操作。 |
| `server/drivers/devin/page/chat-devin-transcript.js` | 移除无调用的 DOM 命令卡片展开辅助。 |
| `server/drivers/devin/page/devin.js` | 移除无调用的 DOM 思考块展开和提取辅助。 |
| `server/drivers/devin/page/session-actions.js` | 保留 Devin 普通删除的原生读回。 |
| `server/drivers/devin/page/settings.js` | 移除冗余的旧页面设置包装。 |
| `server/drivers/devin/task-native.mjs` | 使用通用桌面原生交互状态名称。 |
| `server/drivers/shared/page/session-actions.js` | 移除 Window Fusion 清理入口及无引用的 DOM 操作。 |
| `server/drivers/shared/window-session.mjs` | 移除未注册的 Codex 窗口创建分支。 |
| `server/fusion/agent.mjs` | 按绑定地址投影会话变更与归档。 |
| `server/operations.mjs` | 移除无人使用的旧桌面状态广播包装。 |
| `server/overview-actions.mjs` | 向收藏记录传递核对过的会话地址。 |
| `server/overview.mjs` | 统一概览的传输身份与状态缓存。 |
| `server/page/exports.js` | 移除无消费者的注入层导出。 |
| `server/platform/windows/codex.mjs` | 删除无人引用的 Windows Codex 配置模块。 |
| `server/project-windows.mjs` | 返回按传输隔离的会话库元数据。 |
| `server/routes.mjs` | 收藏操作接收会话窗口地址。 |
| `test/regression/agy-desktop.test.mjs` | 覆盖同原生 ID 的会话目录、收藏、状态及 Fusion 排除隔离。 |
| `test/regression/agy-pwa.test.mjs` | 覆盖 PWA 会话库按传输缓存及动态资源版本。 |
| `test/regression/devin-compact.test.mjs` | 同步原生桌面交互状态方法名。 |
| `test/regression/fusion-provider.test.mjs` | 断言六个 Fusion 后台路由与无效注册拒绝。 |
| `test/regression/multi-fixture.test.mjs` | 使合成 Agent 的 Fusion 和任务声明使用同一后台传输。 |
