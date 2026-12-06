# v601 公共交互与账号额度修复

范围为 lihe 候选 `fix/optimization-batch1`，基线 `3cbdb2bd`。正式中继 HTTP 为 v600，前后 PID 都为 `2419325`。本轮使用隔离 Relay、配对和原生测试项目。

## 修复与调用方

| 范围 | 根因与修复 |
| --- | --- |
| Fusion 主子任务 | 受保护的 Codex 和 Relay 位于不同网络命名空间，原 HTTP loopback 在 MCP 初始化握手时失效。Linux 候选通过固定 stdio 入口连接当前 Binding 的私有 Unix socket，复用 Relay MCP 处理。App Server resume 注入会话配置，按 `threadId` 和 `serverName` 读回分页清单、启动状态与脱敏失败原因，校验本通道工具清单。失败时释放本次绑定。原生工具调用和回传继续核对 thread、turn、call ID。 |
| 问题卡 | 多套渲染依赖 ID 前缀、按钮位置和软件名。PWA、Composer、Fusion 主卡和详情共用字段、动作角色、草稿、校验和提交。Codex、Devin Desktop、ACP、Cursor、Claude 与 OpenCode 的投影保留原生值、索引、自定义权限、必填与枚举约束。旧消息转换集中处理。镜像保持各自的 radio 分组与同步焦点，Enter 尊重 IME composition。 |
| Codex 答案和跳过 | Fusion 原先把异步消息送进 RPC 回应表，PWA 固定请求空闲发送。两入口现在共用 Driver 操作。RPC 保持原生确认，async 消息按最新轮次 steer 或 start。只有精确拒绝且核实原轮结束、原题仍有效，才用同一 ID 转为空闲发送。原 ID 的迟到回执或原生消息用于核对 UNKNOWN。跳过按 thread、turn、item 写入现有原子目录，重复操作幂等。 |
| 配额 | Reader、控件和缓存原先分别解释数值及有效期。Driver 采集进入公共账号/provider/订阅额度契约，PWA、Overview 与 Fusion 复用组件和缓存策略。保留真实零、未取得、过期、不可用与失败状态。Fusion 按 Binding 展示，已验证同账号可共享查询。上下文 token、费用和账号额度分开。 |
| 历史 | ACP 与 Antigravity Desktop 的独立分页路径缺少完成回执，前端还用消息 ID 猜测剩余历史。新路径同时返回 requestId、selection、thread、游标、到头及失败状态，旧入口继续读兼容投影。 |
| 队列和设置 | 共享 ACP 按原生/RA 队列声明读取、原地编辑、清空及空闲后调度能力，清空只涉及等待项。PWA 和 MCP 采用对应动作与回执。Devin 展示原生 effort，Devin/Grok 对设置写入准确报告需空闲，确认以原生读回为准。 |
| Devin、ACP 审批与诊断 | 已确认 Devin CLI 3000.16.16 不提供归档。PWA、MCP、Overview 和 Fusion 根据 transport 能力处理，Fusion 释放会话并保留历史。Devin 保留数字/字符串 RPC ID，先到的权限事件为对应轮次建立受理证据。登录恢复和单会话 close 错误沿共享客户端隔离。管理、设置及队列接入 operation 诊断，保留 transport、原生方法、版本、RPC code 和确认阶段。 |

## Fusion 原生闭环

本轮主会话 `01a24a52-29ba-76c2-9316-b88b1a23c7fb` 使用真实账号，通过受保护的 Codex CLI 启动候选调用链。设置读回为 `gpt-6.2-sol / low`。原生工具发现探针另外复现了 v600 HTTP 握手失败，并验证 resume 后私有 stdio 的 `mcpServerStatus/list` 和有效工具调用。 [工具发现](../../_shots/public-contracts-v601/codex-tool-probe.json)

| 阶段 | 证据 |
| --- | --- |
| 主轮次启动 | `01a24a52-3a71-7b62-95b8-753d8805f7e8`，原生 `turn/start` 及对应真实用户消息。 |
| 工具调用与派发 | 主会话读到 `ra_fusion_read` 和 `ra_fusion`。原生询问逐条按用户授权确认，`dispatch` 创建一个只读 Codex Worker。 |
| Worker 终态 | 轮次 `01a24a54-2ded-7e50-bf2a-647598973ab9` 原生 `completed`，返回测试标记。 |
| 结果回传 | 主轮次原生历史的 `read_task` 工具项 `exec-3a106119-4b6c-4dc7-b49d-ea3cc1426bfe` 包含 Worker 测试标记。Worker 已先完成，`wait` 正确提示待验收，随后主 Agent 读取结果并验收。 |
| 主任务完成与清理 | `review`、`finish` 和主轮次均获原生确认，工作项 `completed`、Worker `accepted`，工作台等待新事件。闭环测试的两条会话及本轮早期探针创建的正式账号测试会话均已归档。 |

[原生阶段记录](../../_shots/public-contracts-v601/fusion-native.jsonl)

## 额度来源与实测边界

| 软件 | 来源、范围与证据 |
| --- | --- |
| Codex | 原生 `account/read` 与 `account/rateLimits/read`，保留账号归属核对。lihe 候选 Driver 真实读回了该账号上报的每周窗口。 [额度回执](../../_shots/public-contracts-v601/codex-quota.json) |
| Claude | SDK 主动 `get_usage`，使用 `skipBehaviors:true`，匹配账号的原生事件可补窗口。主动查询按 0–100，事件按比例适配，保留精确值、空重置、额外用量、模型窗口。_CLAUDE../../_shots/public-contracts-v601 |
| Antigravity | 受保护的 CLI `agy --print /usage` 读取原生窗口。保留 0、disabled、缺失组与过期。_AGY../../_shots/public-contracts-v601 |
| Devin | CLI `auth status` 与 Desktop 的账号、团队和订阅核对，匹配时使用原生 Desktop 额度。_DEVIN../../_shots/public-contracts-v601 |
| Cursor/Grok | ACP 端分别调用原生 Grok `whoami` 与 `usage --json`，核对账号；Desktop 保留自身原生来源。_GROK../../_shots/public-contracts-v601 |
| OpenCode | 只对实际选择的 Go provider 开放额度，支持本机原生 Go 凭据与已有显式密钥配置。_OPENCODE../../_shots/public-contracts-v601 |

## 验证与待项

- 静态检查通过，arch 为 **5／35／24**。隔离全量回归 703 项通过、0 项失败，沿用 2 项跳过。 [静态](../../_shots/public-contracts-v601/check.log) · [回归](../../_shots/public-contracts-v601/regression.log)
- 独立签名配对 Chrome 使用 v601 资源，完成作用域设置、Fusion 双镜像、草稿与焦点、Enter/IME、UNKNOWN 和三个入口的额度显示、旧回包、账号切换与过期。MCP HTTP 下的 Devin 问答夹具覆盖 WAITING、UNCONFIRMED、CONFIRMED 和 COMPLETED。 [浏览器与 MCP 夹具](../../_shots/public-contracts-v601/browser.tap)
- 候选真实账号问答中，Codex 原生 MCP elicitation 已在 Fusion 主会话逐条确认。Codex async-message 各竞态、断线迟到 ACK 与持久化跳过覆盖到 Driver 夹具，候选真实浏览器中的原生 async-message 仍需可重复生成该请求的测试会话。
- 正式 v601 页面联动验收等待另行授权切版。NUC v590 原生探针仅说明该机 CLI/SDK 的返回，Windows 私有工具通道、跨机真实审批及各软件的剩余原生 PWA/MCP 管理入口仍待对应环境验证。

产品指纹 `6f0cc1a59ac0a274694aab6d350cf49730e8220c843cf8db0f0197069385c0e8`，QA 指纹 `ad6347e8ff767f05f5d1cd0472a2c2a53e26d5d6e5935fdbadcbb9a75f113909`。
