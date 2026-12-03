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
