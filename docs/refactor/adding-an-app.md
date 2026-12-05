# 新增软件接入指南

## 声明能力和地址

在 `server/agents/definitions.mjs` 登记稳定的软件 ID、显示名称、界面类型、支持的动作和原生传输。多传输的软件还要声明创建默认路由、窗口地址及会话归属。Fusion 单独声明 Main 和 Worker 可用的路由。能力声明描述实现支持，运行时探测确认当前窗口、模型、权限和原生连接的可用性。

在 `server/agents/registry.mjs` 绑定驱动及其 UI、任务和 Fusion 面。四类入口使用注册表和能力声明选取操作。peer 原生任务按已发布的签名协议开放。

## 实现驱动契约

将原生 HTTP/SSE、SDK、App Server、CDP 和软件专属注入代码放在 `server/drivers/<app>/`。支持多个原生传输时，在同一个软件驱动内部选择传输。公共的原生交互辅助、回执和 CDP 注入片段放在 `server/drivers/shared/`。页面注入由 `server/page/build.mjs` 组合，现有导出和消息协议受 `page-exports` 和 `protocol` 检查保护。

使用 `server/drivers/contract.mjs` 的 `defineDriver` 校验各分组。任务入口沿用 `TaskAdapterError`、`evidence` 和 `taskBinding`。

| 分组 | 实现 |
| --- | --- |
| `runtime` | `probe`、`discover` |
| `session` | `listSessions`、`readSession`、`readHistory`、`createSession`、`manageSession` |
| `submission` | `send` 按 `start`、`steer`、`queue` 选择原生操作。声明原生队列时实现 `readQueue` 和 `queueAction` |
| `control` | `cancel`、`approve`、`answerQuestion`，核对绑定及原生请求或轮次 |
| `settings` | `readSettings`、`updateSettings`，读回原生取值及生效状态 |
| `files` | 声明能力时提供 `fileMentions`、`uploadAttachment` |
| `events` | `subscribe`，传递与原生会话关联的状态、完成、审批及提问 |
| 可选 `ui`、`ledger` | 输入框、菜单、历史渲染等交互，以及 MCP 任务对账需要的原生账本钩子 |

每个软件的发送、取消、审批和设置各保留一个驱动入口，供 PWA、MCP、Fusion 和已支持的 peer 操作共用。软件专属能力应返回可供上层使用的数据。无原生接口的动作在能力中标明不支持。

## 回执和兼容行为

提交返回 `{ outcome, binding, ids, proof, reason }`。将原生请求、用户消息、轮次或队列 ID 放在 `ids` 中，`proof` 说明结果依据。已证实提交使用 `submitted`，证实未写入使用 `not_submitted`，不确定使用 `unknown`。请求重试或恢复沿原始 ID 对账。收到明确原生失败时保留原生错误，证据不足时保留 UNKNOWN。

复用项目归属、权限、审批初始化、调度容量、回执分类与 UNKNOWN 等公共策略。新建会话读回原生审批和模型设置。驱动能力不足时，按现有策略沿用原生默认，并记录 `native_default` 或 `model_unconfirmed`。能力确认、归属冲突和写入冲突分别提供准确证据。

既有软件以 v538 行为和 v566 已验证修复为基准。迁移保留既有回归断言。确需改变外部行为时，按 v538 优先核对差异，单独提交并记录依据。

## 多传输的目录与写者

按 [传输范式](transport-paradigm.md) 先做探查，再选择单路互通或双路并管。先用隔离会话通过原生接口验证目录、持久历史和活回合，分别核对两侧的原生会话、消息与轮次 ID。Codex 本地目录和持久历史由 App Server 提供，窗口按同一项目和线程提供实时状态。PWA 和 MCP 的目录统一呈现会话，保留传输标记与路由依据。活动审批和提问只能由持有原生 writer 的连接处理；后台无 writer 时按原生拒绝或只读观察。声明持久目录共享和跨传输活回合交互两项能力，分别写明证据。见 [后台统一实机探查](backend-unification-probe.md)。

Antigravity 按范式 B 在同一目录呈现 `agy:acp` 与 `agy:desktop`。后台仍是默认创建路由。桌面路由用 `desktop` 作为窗口地址，首次发送后才出现原生会话 ID。此类传输在地址声明中用 `materializeOnSend`，先持久化原任务派发边界，再绑定已读回的原生会话 ID。PWA 和 MCP 复用同一发送、控制和状态观察。渲染器只有可核验的 DOM 证据时，要明确标注显示键与观察回执的来源。见 [Antigravity 桌面接入](agy-integration.md#桌面传输)。

## 验证

- 在 `test/regression/` 覆盖驱动契约、各入口的发送、取消、审批及设置，并验证请求重放、切换会话和回执对账。
- 在隔离项目验证受支持的入口和传输，核对原生会话、项目、请求、轮次与最终状态。
- 运行 `npm run test:regression` 和 `node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch`。用 `node scripts/arch-metrics.mjs --json` 查看分支和导入坐标。入口软件分支若属于现有协议的固定身份边界，按具体源码位置登记理由并审查。


## ACP 软件示例

Antigravity CLI 通过 `server/drivers/agy/` 的单一 stdio 连接工作。可用绝对路径环境变量指定受保护包装器，未配置时由 PATH 或用户 bin 发现普通 CLI。握手后由驱动管理会话与进程。PWA、MCP、Fusion 主控及 Worker 共用发送及停止。授权不跨设备和项目，自动路由只读目录元数据，显式打开线程才加载历史。软件声明的能力、实测证据与协议缺口分别记入 [接入调研](agy-integration.md)。

ACP 字符串请求 ID 可核对发送与取消，但原生历史消息 ID 需要独立证据。使用兼容回执字段时保留 ID 类型，UI 的本地历史显示键也要标明来源。没有原生插话时，可复用 RA 持久空闲队列。恢复时只晋升尚未提交的队列意图，已跨写入边界且缺回执的条目沿原 ID 核对。

通过会话级 MCP 注入工具时，先实测该软件的 MCP 协议版本与目录请求。agy 1.5.23 在首轮前执行现代 `server/discover` 和 `tools/list`。主控收到目录就绪证据后才可以提交，并用同一轮的原生工具 ID 核对调用及结果。


Devin Local 提供同库多连接的实例。ACP 的 `session/list` 可以观察外部持有状态，`session/load` 会取得原生写权限，并可能返回 `-32015`。按原生 ID 和精确 cwd 合并目录，显式后台地址与编辑器地址共用会话锁。短时历史或设置操作后调用 `session/close` 释放占用。实时消息和回放使用厂商提供的 client message ID 与 event ID，终态以原请求的 `stopReason` 为证据。见 [Devin 续测](backend-unification-probe.md#devin-desktop-31616-与已登录-cli-30001616)。

Grok CLI 是范式 B 只有后台可接入的实例。新版编辑器缺少现有 CDP 传输，后台保留独立原生 ID，在 RA 项目目录中标明 `cursor:acp`。先以原生握手和项目过滤确认传输，再按回执处理原生差异。空会话首发前可能未出现在列表，运行时需要维持原连接的会话绑定。审批用经过账本格式校验的稳定显示 ID，实际回答继续使用原生 JSON-RPC ID 和选项。可复用 `AcpStdioClient`、`createAcpWindowUi` 和 `createPersistentPromptQueue`。对原生会话互见分别核对目录、历史和活回合。Devin 的原生关闭回执和目录 `held=false` 不能证明 Desktop 可以接手，应以目标传输的原生结果确认。见 [Grok 接入与候选复测](backend-unification-probe.md#grok-acp-接入与候选复测)和 [Devin 关闭前后对照](backend-unification-probe.md#devin-desktop-加载失败的关闭前后对照)。
