# 新增软件接入指南

## 声明能力和地址

建立 `server/drivers/<app>/`，保持目录和 `manifest.json` 的 `id` 一致。清单是名称、排序、PWA 能力、窗口地址、原生传输、默认任务路由、席位及 Fusion 路由的声明入口。运行时探测负责确认真实窗口、模型和连接状态。

同目录的 `binding.mjs` 默认导出装配函数，使用传入的清单并返回 `driver`、`implementation`、`task`、`overview` 以及适用的 `fusion`、`fusionQuota`、`lifecycle`。生命周期可声明 `start`、`authorizeQueue`、`watch`、`ready`、`close`。支持桌面的驱动可声明 `discoverDesktop`、`windowPolicy`、`windowSource`。通过既有契约实现签名 Peer worker 的驱动声明 `peerNative`。

注册表自动发现目录。省略配置时启用全部已安装驱动，`RA_DRIVERS=opencode` 只启用该驱动，`RA_DRIVERS=` 或配置 `enabled_drivers: []` 禁用全部执行驱动。逗号分隔环境变量优先于配置。重启后服务端、Rust 席位和同源 PWA 使用同一启用集合。停用曾使用的驱动时，其已安装清单仍提供历史显示元数据，历史任务与原回执保留。

新增和移除目录后执行 `node scripts/generate-agent-catalog.mjs`，同步静态发布所需的目录、图标和样式。独立启动验证使用隔离 HOME、端口和浏览器配置。测试时可直接移出单个驱动目录，或者设置 `RA_DRIVERS=` 检查无执行驱动的页面与宿主。

## 注入、桌面平台和 PWA

- 驱动清单的 `page.fragments` 声明注入片段和在共享闭包中的顺序。`page-bindings.mjs` 提供需要序列化到闭包的纯函数。可选 `focusPrelude` 在聚焦原生输入框前运行。共用页面助手保留既有版本的导出名，有原生依赖的助手按启用的渲染器能力工作。
- `platform` 声明可执行入口、环境变量、用户数据目录和项目识别信息。桌面任务、原生图片及手机动态工具分别通过绑定的 `desktopTask`、`chatImages` 和 `phoneConversation` 提供。绑定和任务路由继续使用原有项目及会话校验。
- PWA 通过目录读取 `composer`、`chat`、`menu`、`queue`、`window`、`context`、`usage` 等 UI 元数据。品牌文件、样式片段放在驱动的 `appearance/` 下。清单声明 `ui.icons`、`ui.assets` 及 `ui.translations`。同源 Relay 提供当前目录和样式，静态发布使用生成文件。
- `driver boundary` 检查通用 Relay、共享驱动、库、PWA 和 Rust。禁止宿主直接导入软件目录和按驱动 ID 分支。PWA 生成文件由目录与资源一致性门禁核对。现存例外是已发布的签名 Fusion Peer Worker 软件身份校验。`arch-metrics.mjs --json` 的 `driverBoundaryViolations` 可报告迁移前后的命中。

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

按[传输范式](transport-paradigm.md)先以隔离会话验证目录、持久历史和活回合，再决定传输。Codex 对话与设置由 App Server 提供，CDP 只保留可选侧边栏刷新。Devin 用共享目录，默认 ACP，桌面持有时按原生证据保留桌面路由。Grok 与 Antigravity 各自按 `(app, transport)` 隔离存储、运行态和会话库。活动审批和提问由持有原生回合的连接处理。

Antigravity 按范式 B 在同一目录呈现 `agy:acp` 与 `agy:desktop`。后台仍是默认创建路由。桌面路由用 `desktop` 作为窗口地址，首次发送后才出现原生会话 ID。此类传输在地址声明中用 `materializeOnSend`，先持久化原任务派发边界，再绑定已读回的原生会话 ID。PWA 和 MCP 复用同一发送、控制和状态观察。渲染器只有可核验的 DOM 证据时，要明确标注显示键与观察回执的来源。

## 验证

- 在 `test/regression/` 覆盖驱动契约、各入口的发送、取消、审批及设置，并验证请求重放、切换会话和回执对账。
- 在隔离项目验证受支持的入口和传输，核对原生会话、项目、请求、轮次与最终状态。
- 运行 `npm run test:regression`、`npm run test:contract` 和 `npm run check`。用 `node scripts/arch-metrics.mjs --json` 查看分支和导入坐标。入口软件分支若属于现有协议的固定身份边界，按具体源码位置登记理由并审查。


## ACP 软件示例

Antigravity CLI 通过 `server/drivers/agy/` 的单一 stdio 连接工作。可用绝对路径环境变量指定受保护包装器，未配置时由 PATH 或用户 bin 发现普通 CLI。握手后由驱动管理会话与进程。PWA、MCP、Fusion 主控及 Worker 共用发送及停止。授权不跨设备和项目，自动路由只读目录元数据，显式打开线程才加载历史。软件能力以该驱动清单和当前原生探测为准。

ACP 字符串请求 ID 可核对发送与取消，但原生历史消息 ID 需要独立证据。使用兼容回执字段时保留 ID 类型，UI 的本地历史显示键也要标明来源。没有原生插话时，可复用 RA 持久空闲队列。恢复时只晋升尚未提交的队列意图，已跨写入边界且缺回执的条目沿原 ID 核对。

通过会话级 MCP 注入工具时，先实测该软件的 MCP 协议版本与目录请求。agy 1.5.23 在首轮前执行现代 `server/discover` 和 `tools/list`。主控收到目录就绪证据后才可以提交，并用同一轮的原生工具 ID 核对调用及结果。


Devin Local 提供同库多连接的实例。ACP 的 `session/list` 可以观察外部持有状态，`session/load` 会取得原生写权限，并可能返回 `-32015`。按原生 ID 和精确 cwd 合并目录，显式后台地址与编辑器地址共用会话锁。短时历史或设置操作后调用 `session/close` 释放占用。实时消息和回放使用厂商提供的 client message ID 与 event ID，终态以原请求的 `stopReason` 为证据。

Grok CLI 是范式 B 后台侧已接入的实例。新版 Grok Build 编辑器缺少现有 CDP 传输，`cursor:cdp` 仍服务支持调试端口的旧版 Cursor。后台原生 ID 在目录中标明 `cursor:acp` 归属。空会话首发前可能未入目录，需保留原连接绑定。审批用稳定显示 ID，实际回答保留原生 JSON-RPC ID 和选项。可复用 `AcpStdioClient`、`createAcpWindowUi` 和 `createPersistentPromptQueue`。
