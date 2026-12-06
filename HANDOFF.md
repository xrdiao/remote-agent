# Remote Agent 当前交接

## 当前版本

- 候选工作树 `~/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`，PWA v601。MCP 效率修复源码 `b34f36eff4f744df3e729a4835685984f32cdb7a`，产品指纹 `b132653e5009767947b7f25c9149f722ccb9aba00f14c5e1839d6ad59f5c9fcd`，QA 指纹 `ad6347e8ff767f05f5d1cd0472a2c2a53e26d5d6e5935fdbadcbb9a75f113909`。 [修复与量化](docs/repair/mcp-context-v601.md) · [冻结记录](_shots/mcp-context-v601/candidate.json)
- 已有全项目主动审计 Prompt 及文档入口随 `b3e02877` 合入。 [审计 Prompt](docs/testing/full-project-audit.md)
- 正式目录 Git 仍为 `feature/ra-peer-tasks` 上的 `9c547e81`，保留原有 `HANDOFF.md` 修改。正式服务最后一次页面核验为 v600，见前轮记录。本轮只使用候选隔离中继。 [正式版本读回历史](_shots/public-contracts-v601/official.json)

## 候选验证

| 层级 | 结果 |
| --- | --- |
| MCP 效率 | 真实 `/mcp` 回环 Streamable HTTP 基线对照。恢复 48 项任务及容量由 2 次调用、1,684,272 B 降至 1 次、23,532 B。相同任务正文连读 5 次由 164,308 B 降至 3,802 B。六类事件由 6 次调用合并为 1 次。 [基线](_shots/mcp-context-v601/baseline.json) · [候选](_shots/mcp-context-v601/optimized.json) |
| MCP SDK | 隔离测试 OAuth 和协议客户端核对回包兼容、重连、原证据 ACK 及未处理事件重放。新工具访问控制、状态页游标失效、快照与文件条件读取和保留边界经过离线回归。 [定向事件回归](_shots/mcp-context-v601/mcp-event-pull.tap) · [接口指南](docs/integrations/ra-mcp.md) |
| 静态与全量回归 | 指定静态项通过，arch 5／35／24。706 项通过、0 失败、2 项既有跳过。 [静态](_shots/mcp-context-v601/check.log) · [回归](_shots/mcp-context-v601/regression.log) |
| 前轮 v601 页面和原生证据 | 签名配对 Chrome 验证问答、草稿、焦点、IME、镜像及额度显示。lihe Codex 原生 Fusion 闭环和原生额度已通过前轮验证。 [公共契约报告](docs/repair/public-interactions-v601.md) · [原生 Fusion](_shots/public-contracts-v601/fusion-native.jsonl) |

## 剩余验收

- 托管 MCP 客户端的真实模型上下文注入量与工具目录刷新行为需要在对应宿主实测。正式中继的 v601 验收需要另行授权切版，本轮候选 HTTP 证据对应隔离台账和配对。
- 前轮仍待定向实测 Codex 原生 async-message 回答与跳过、跨机审批、Windows、实际付费 OpenCode Go 额度、Devin ACP 与 Desktop 同订阅、Antigravity Desktop 同账号来源，以及可用 OpenCode 原生服务上的发送。NUC v590 证据限于受保护的原生接口。 [上一轮验收边界](docs/repair/public-interactions-v601.md)
