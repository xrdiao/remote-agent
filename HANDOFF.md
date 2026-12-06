# Remote Agent 当前交接

## 优化第二批候选 v598

- 候选在 `~/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`，承接第一批 `b21a68e3`。正式目录继续停在 `feature/ra-peer-tasks` 的 `b6a0e6e7`。本轮未加载正式中继。第三批待独立派发。
- `55d15fa2` 统一 Devin、Cursor/Grok 与 Antigravity ACP 的任务候选选择。Devin 和 Grok 的自动新建与复用均走后台，显式旧版桌面寻址仍受支持。任务回执给出选中的传输和路由原因。能力查询默认摘要、可按软件展开详情和附带会话。MCP 同时返回结构化对象与兼容 JSON 文本，短命令和原回执读回均报告命令退出状态与截断。
- `d7f804aa` 让 PWA、MCP 与 Fusion 复用能力解析。PWA 入口使用 Agent 公开声明，Composer 共用动作描述。PWA 和 Fusion 的问答审批共享表单与请求状态。界面更新或切换时按原生请求、会话和执行身份保留草稿。提交中、已提交、失败和结果待核对分别处理，ACP 问题由原生后续证据确认。Peer 答案保留原有数组契约。
- 兼容调用方式。需要旧全量能力字段的 MCP 调用改为 `{view:"detail",include_sessions:true}`。列表可用现有分页 `list_sessions`。旧 `window_id=backend` 仍可用，省略时可以自动复用。显式桌面继续要求实际窗口 ID。没有可验证的既有模型或 effort 时回执保留无法确认的依据。
- 产品指纹 `ac2a8123cc037de9deee82f5ca4a3b5078b96ca4512a1f51070ddf8755b8d95f`。全量隔离回归 656 通过、0 失败、2 条沿用既有跳过。冻结检查全过，arch 为 5／37／24。前端 APP_VERSION、SW 和查询串均为 v598。见 [全量回归](_shots/optimization-batch2/regression-final.log)、[静态检查](_shots/optimization-batch2/check.log)、[冻结指纹](_shots/optimization-batch2/freeze.json)。
- 候选中继的实际 OAuth MCP 入口在桌面关闭时验证了 Devin 和 Grok 新建与复用。Grok 两次任务使用同一原生会话。Devin 回执沿原 ID 从 WAITING、UNCONFIRMED、CONFIRMED 到 COMPLETED。配对 Chrome 验证同一问题刷新保留草稿、新请求不会继承旧草稿。共享协议夹具核对 PWA、MCP、Fusion 的原生请求、会话和轮次 ID；OpenCode 明确未确认时回执保留待核对。隔离进程和测试 HOME 已清理。见 [实际入口回执](_shots/optimization-batch2/live.tap) 与 [同一请求回归](_shots/optimization-batch2/native-question-cards.tap)。
- 同条件 HTTP 样本中，v597 默认能力回执 44,168 字节，v598 默认摘要 4,628 字节，减少 89.5%。单软件 detail 可按需读取。见 [响应体积对照](_shots/optimization-batch2/capability-volume.jsonl)。
- 原生端使用协议夹具。真实账号、跨机器远端审批和生产 Fusion 全链路未实测。第一批文件保存、文本搜索及原生应答证据沿用。

## 优化第一批候选 v597

- 开发树位于 `~/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`。实际基线是正式目录分支 `feature/ra-peer-tasks` 的 `b6a0e6e7`，源版本 v596，开始时工作树干净。上一轮三批成果已包含在基线。
- `92f84662` 统一 Devin 与 Grok 的软件、传输、会话能力聚合。Devin 桌面关闭时，在线 ACP 的动作与会话仍可见。
- `166bdc79` 让 Devin、Grok、Antigravity 的 ACP 提问从 PWA 与 MCP 共用表单解析和原生应答，并通过原回合证据确认提交。
- `cb465609` 让 `grep_files` 按预算搜索较大 UTF-8 文件，并声明部分结果、跳过原因与预算。
- `c4f58412` 让 PWA 和 MCP 共用保存版本检查和原子写入。PWA 预览带 SHA-256，旧版本保存冲突时保留草稿。前端资源已同步到 v597。
- 当前产品指纹为 `277f4d3d1dd98f259e3508c77c89b511b978c3bc1e5c07c9b60c30da9b500840`。全量离线回归 640 通过、0 失败、2 条环境条件跳过。冻结检查全部通过，arch 指标维持 5／37／24。
- 隔离候选的实际 MCP 入口已验证无桌面时的 Devin ACP 目录、一轮 ACP 提问回执闭环，以及 300,000 字节之后的文本命中。实际配对 Chrome 已验证 MCP 改写后旧保存返回冲突，草稿保留，原文件仍为 MCP 新版本。证据见 [原始回执](_shots/optimization-batch1/live.tap)、[冲突截图](_shots/optimization-batch1/file-conflict.png)、[全量回归](_shots/optimization-batch1/regression.log) 和 [冻结指纹](_shots/optimization-batch1/freeze.json)。
- ACP 原生端使用协议夹具。真实账号下的 Devin、Grok、Antigravity 提问与 Windows 安全文件助手未实测。该轮正式加载未执行。

## 历史部署证据（2026-12-05）

| 位置 | 内容 | 产品指纹 |
| --- | --- | --- |
| lihe 3939（历史） | v573 第二轮已由 Muse 于 2026-12-05T01:50:05Z 确认 | `8e0c03db…` |
| NUC 3939 | v573 `be5b9dd7`，检出模式，2026-12-05T01:40:11.796Z 已确认 | `8e0c03db…` |
| `repair/v566`，`~/atest/ra-repair`（历史） | v573 第二轮候选 `be5b9dd7` | `8e0c03dbbf66fa65d19678e28f34291a0ded7902b8b3f8e0594de74013ec380f` |
| `baseline/v538`，`~/atest/ra-v538` | lihe 正式 v538 功能基准 | `b8f30d26…` |
| rong | 是否运行 3939 未核实 | — |

两机早期部署和原生回执见[驱动进度](docs/refactor/native-driver-progress.md)。本轮从执行环境只读检查 lihe 的回环地址时，3939 连接被拒绝，无法确认线上运行版本。

## 当前验证和限制

- Codex 历史双向复验证实后台线程与 VS Code 线程同 ID 互见，活回合由原连接持有。当前候选以 App Server 处理对话与设置。见[目视复验](docs/refactor/backend-unification-probe.md#codex-双向目视与单写者复验)。
- Devin Local CLI 3000.16.16 与 Desktop 的原生目录互见。Desktop 写入的会话可由 ACP 在释放后回放。ACP 创建的会话在原生关闭后，Desktop 仍可能因 `-32015` 加载失败。见[关闭前后对照](docs/refactor/backend-unification-probe.md#devin-desktop-加载失败的关闭前后对照)。
- Grok CLI 2.0.9 使用 `cursor:acp`。候选默认选后台，兼容 `window_id=backend`。Grok Build 3.32 起的普通编辑器会话不受管，`cursor:cdp` 仍可用于兼容旧版。见[ACP 接入与复测](docs/refactor/backend-unification-probe.md#grok-acp-接入与候选复测)。
- Fusion 沿本轮前决策延期。曾观测到 SDK 精确完成回执到达时，Fusion 先把 Claude 子任务标为 UNKNOWN；agy 主控工具注入及实际派发已有分项证据。详见 [第五、六轮](docs/refactor/native-driver-progress.md)。
- OpenCode 上次验收因服务环境 BLOCKED，本轮未复测。
- NUC v573 的 agy ACP 和桌面基本回合均已验收。桌面任务终态、目录归属与公开 MCP 归档均通过。CLI 和 Desktop 分库。系统文件夹选择、桌面模型写入与独立 effort 保留能力边界。见 [v573 第二轮上线第一阶段](docs/refactor/native-driver-progress.md#v573-修复后的第二轮上线第一阶段)。

历史：[v566 修复与上线记录](docs/repair/v566-review.md) · [驱动整理进度](docs/refactor/native-driver-progress.md) · [本轮修复前交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [Native Backend 之前](docs/history/HANDOFF-before-native-backend-20261202.md) · [长期规则](AGENTS.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
