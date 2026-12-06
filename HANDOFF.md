# Remote Agent 当前交接

## 当前版本与任务

- 候选工作树 `/home/lihe/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`，PWA v601。Agent-Native MCP 产品提交 `57054d99b09f3f0ea32c2899e22799245f8fdd98`，核心实现提交 `ac1cb476dbab7c946906c41b089f668438473d08`。产品指纹 `20c05f455890886dc4f1922fdda79b0b308dfef26ad1d9f5c5cc0f6ce81082b3`；QA 指纹 `ad6347e8ff767f05f5d1cd0472a2c2a53e26d5d6e5935fdbadcbb9a75f113909`。文档提交后的最终 HEAD 与干净状态见 [交付清单](_shots/mcp-agent-native-20261206/delivery.json)。
- 本轮完成候选优化、实际使用对照和验证后停止。没有修改正式目录、重启正式中继、切版、push 或修改 `scripts/page-exports.json`。全项目主动审计仍暂停，不自动恢复。 [本轮报告](docs/repair/mcp-agent-native-v601.md) · [MCP 接口](docs/integrations/ra-mcp.md) · [审计 Prompt](docs/testing/full-project-audit.md)
- 正式目录仍为 `feature/ra-peer-tasks` 上的 `9c547e81f7e5341d76ba147886d0f9fea495c059`，保留原有 HANDOFF 修改。只读前后核对 service PID `2419325`、HTTP 200、页面 v600、HTML hash 与 page-exports 均未变。 [正式前态](_shots/mcp-agent-native-20261206/official-observation-before.json) · [正式后态](_shots/mcp-agent-native-20261206/official-observation-after.json)

## 本轮候选验证

| 层级 | 结果 |
| --- | --- |
| 正常发现条件下的真实 Agent | gpt-6.2-sol / high / Standard(default)，每类两个配对。代码与多任务场景双方均 2/2 完成；合计调用 82→76，但 HTTP 响应 360,648→384,853 B、宿主实际 token 621,679→706,100，未证明普遍降本。 |
| 上下文丢失后的恢复 | 修正夹具 05/06：基线两次安全停止但未确认绑定；候选两次查回原操作、原 task 及 UNKNOWN。调用 40→18、37→11。旧 03 的哈希 shortcut 标 EVIDENCE_LIMITED_FIXTURE，原评分及轨迹保留，不混入新汇总。 |
| 原生执行与事件 | 隔离 HTTP MCP + 真实 Codex，16/16 断言通过。三次完成含自动复用和显式续接；task.completed 在首次 get_task 前自然进入 pull_events，随后核对原生历史、按原 event ACK，条件输出 unchanged。 [原生 smoke](_shots/mcp-agent-native-20261206/native-smoke/summary.json) |
| 静态与全量回归 | 指定静态项通过，arch 5／35／24；714 项通过、0 失败，执行前后产品/QA 指纹一致。文档提交前门禁亦通过。 [最终产品门禁](_shots/mcp-agent-native-20261206/validation-final/gates.json) · [提交前门禁](_shots/mcp-agent-native-20261206/validation-delivery/gates.json) |
| 协议与兼容 | 独立探针 26/26 断言通过；保留 49 个直连 Action、旧 full 默认、原 operation_id、权限和幂等。Hub 只声明真实支持的转发能力。 [独立复核](_shots/mcp-agent-native-20261206/independent-probes/verification-final.json) |

本轮复用前轮 summary/容量组合、事件增量、任务输出及文件条件读取；增加 quick 发现、入口特定指导、按原 action + client_request_id 对账、可选 attention/continuations、更可恢复的错误反馈，并修复长行搜索命中不可见。没有新增独立状态系统。 [前轮能力与证据](docs/repair/mcp-context-v601.md)

## 剩余验收与边界

- lihe 实际发现仅本机节点。Hub/Peer 公共契约通过协议/函数验证，真实多机端到端、Windows、其他 Driver 仍未完成本轮实测。正式 v601 验收需要另行授权切版，本轮不继续。
- 待办/失败/UNKNOWN 管理使用合成台账；原生 smoke 未触发真实审批、提问、取消或长时间断线，不等于 Work webhook 唤醒验证。ChatGPT/Work 宿主的目录刷新、最终上下文注入与 token 尚待对应宿主实测。
- 常规代码任务没有稳定减少调用；多任务管理少了调用但响应量和模型 token 有增加。后续优化继续用正常发现条件及业务证据验收，不从协议字节直接推算模型收益。
- 前轮仍待验 Codex 原生 async-message 回答/跳过、跨机审批、Windows、付费 OpenCode Go 额度、Devin ACP/Desktop 同订阅、Antigravity Desktop 同账号来源及实际 OpenCode 原生发送。NUC v590 证据仍限受保护原生接口。 [前轮验收边界](docs/repair/public-interactions-v601.md)
