# Fusion 通用异构协作候选

2026-12-12，lihe `/home/lihe/atest/ra-dev`，分支 `dev`，基线 `9e624dd40055`。本轮增量叠加 [Native-First 第一阶段](fusion-native-first-phase-1.md)。候选运行源码指纹为 `a49aa262a9e41f839476feba98411c57f8714c0fa36ce0db3538ab28c822e78d`。完整指纹和测试原始记录位于 [本轮证据](../../_shots/fusion-general-20261212/)。

## 用户选择与协作契约

- `fusion_submit.app` 选择主控。指定 `run_id` 或 `work_id` 时继承已绑定的主控。项目级请求优先复用同主体、同项目且匹配显式设置的会话，`session_policy=new` 新建。当前候选在省略 `app` 时优先使用匹配的已绑定主控，其次应用 `preferred_app` 并从就绪且设置匹配的主控选择。同等候选按项目稳定择一。后续试验见 [通信审查复验](agent-mailbox.md)。
- `batch.tasks[].execution` 可逐项选择本机 Worker 软件、模型和强度。控制面读取所选驱动的模型目录，省略执行参数时继承已选 Worker 或主控。远端 Worker 继续使用目标原生目录和已有 Hub 授权。
- 挂载协作工具的 Worker 使用统一的 `read`、`send` 和 `ack`。进展、求助和建议标为 `info`、`help`、`proposal`。主控与 Worker 共用工作项消息、稳定请求键和尝试身份。回执区分显式工具确认、原生插话和续接输入获原生受理。
- 普通 Hub 任务可读任务状态和结果，后续轮次按原会话身份接收 inbox。其公开任务适配器未提供每次尝试的工具挂载或双向运行中通道，MCP 与 PWA 显示 `hub_task` 和 `next_turn_inbox`。本机 Worker 的协作模式随实际挂载更新，环境未观察的历史能力标记为待核对。
- MCP 与 PWA 共用角色、任务状态及协作投影。PWA 从本机缓存投影主控轮次的原生子 Agent，MCP 还能按驱动接口回读历史。原生子 Agent 归属于原生轮次。现有 Worker 数量、席位和任务身份继续由 Fusion Task 决定。工具回执用 `nativeReceipt`，旧 `codexReceipt` 由同一读取函数解析，厂商转录证据由驱动提取。

## 角色与能力证据

| 执行器和传输 | 主控与本机 Worker | 原生子 Agent | 证据 |
| --- | --- | --- | --- |
| Codex App Server | 主控及 Worker。原生 MCP 提供运行中协作，精确原生轮次支持插话。 | V1 与 V2 按绑定轮次观察。 | 本轮两个真实 Hub 回环工作项都完成，Worker 实际发现队友并发出进展。V2 真机数据沿用第一阶段。 |
| Claude Agent SDK | 主控及 Worker。运行中协作使用 Agent SDK 的 MCP。 | 用父轮次的 Agent 工具调用与 SDK 的任务 ID、run ID 配对，投影启动和终态。同进程缓存可查。 | 已安装 SDK 类型与定向夹具通过。隔离环境的 CLI 与 SDK 组合未通过原生可用性检查，未跑真实推理。 |
| AGY / Antigravity ACP | 主控及 Worker。Worker 在声明会话加载能力的兼容 ACP 上复用会话级 MCP，使用同一工具语义。 | Fusion 尚无可确认的原生子 Agent 观察接口。 | 主控和 Worker 的会话级 MCP 夹具通过。lihe 目录未报告可用 AGY 服务。 |
| Grok Build ACP，内部 app ID 为 `cursor` | 主控及 Worker。已持久化 Worker 可挂载 HTTP MCP，原生 provisional 首轮仍使用续接收件箱。 | Fusion 尚无可确认的原生子 Agent 观察接口。 | 历史主控证据见 [分布式验收](fusion-distributed.md)。本轮实际尝试在读取 Worker 模型目录时返回 `grok_acp_authentication_required`。 |
| Devin ACP | 主控及 Worker。使用会话级 stdio MCP。 | Fusion 尚无可确认的原生子 Agent 观察接口。 | 历史主控证据见 [分布式验收](fusion-distributed.md)。本轮真实 Codex/Devin 同批登记并启动不同执行路径，Devin 原生轮次报告 `devin_acp_authentication_required`。 |
| OpenCode HTTP API | 本机 Worker，可通过既有普通任务适配器作为 Hub Worker。当前 HTTP 路由缺少绑定到确切轮次的 Fusion 主控工具通道，Worker 显示续接收件箱。 | 原生工具记录可带子会话 ID。当前 Fusion Worker 仍执行已登记的任务范围。 | 现有驱动接口审查，lihe 未报告可用 OpenCode 服务。OpenCode 的独立 ACP 进程可在会话操作传 MCP 配置，同一进程同目录会话可共享这些配置。接主控需验证独立进程的配置边界、工具调用归属和续接回执。见 [OpenCode ACP 契约](https://opencode.ai/docs/cli/acp/)。 |
| 跨 Relay 普通 Hub Task Adapter | Fusion Worker。状态、输出、续接 inbox。 | 依赖目标原生应用，普通任务接口无 Fusion 原生子 Agent 投影。 | 本轮在 lihe 同一物理机使用两个隔离的签名 Relay，真实 Codex 完成了原会话续接。 |

## 回归与实测

- Fusion 定向 53 通过，AGY MCP 定向 2 通过。覆盖显式主控与唯一候选、混合批次模型目录、回执读法、Worker 能力及原生子 Agent 投影和 PWA 渲染。语法、导入、协议、应用壳、全局符号、架构检查与 `git diff --check` 通过。日志为 `regression-fusion.log`、`regression-agy.log`、`check-final.log`。
- 隔离双 Relay 普通文件用例 `3edab3bb-34a0-406a-8d32-ad3648f645da` 交付 46。真实本机 Worker 读到 17，发现 Hub 队友、读 inbox 并向主控主动发出进展，由原生插话回执确认。目标普通任务 `841dad0a-2206-408a-8a81-ba823803a7d9` 返回 29。见 `hub-batch.jsonl`。
- 续接用例 `60021621-bee1-4634-9370-2c6c298c1352` 验证主控发给 Hub Worker 的 `NEXT_TURN_29` 在同一原生会话 `01a2699f-281e-7870-bfcd-7479643178e7` 的第二轮收到。目标任务 `f8276901-2c79-4d32-af3e-4adc26d1c3cc` 回报标记和 29，回执来源 `native_submission`。状态读回及 PWA 投影中的 Worker 状态与能力逐次比对一致，主控交付 46。见 `hub-continuation.jsonl`。
- Grok 和 Devin 实测的阻塞记录分别在 `live-batch-grok.jsonl` 和 `live-batch.jsonl`。Codex 验收会话已归档，四个测试项目的原生未归档会话计数均为零。见 `native-cleanup.jsonl`。

下一步是在已有认证的独立测试环境完成 Grok、Devin、Claude、AGY 和 OpenCode 的真实协作复验，随后做获授权的双物理机和浏览器实机验收。本 Work 的目标授权只有 lihe，NUC 只读状态沿用既有证据，本轮未调用。PWA 已做投影和渲染回归，发版冻结时同步资源版本。候选尚未发布。
