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
