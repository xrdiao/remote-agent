# Remote Agent 当前交接

## 开发候选

工作树 `/home/lihe/atest/ra-core-unify`，分支 `refactor/slim-architecture`，本轮基线 `18a9123c`，候选运行时指纹 `718863dd906bcb75de6a6732b11b43294a472848914c216ed2ab97b9bbed85ce`。Fusion 主 Agent 用一次 `dispatch` 并行派工，一次 `deliver` 持久化实际核对与交付。短只读派工和续做允许在当前轮次接收结果。外部 Agent 直接按 `next_call` 等结果或处理待办。PWA 展示同一工作流。使用说明见 [Fusion Agent](docs/integrations/fusion-agent.md) 和 [RA MCP](docs/integrations/ra-mcp.md)。

### lihe 隔离验收

同题输入为两个文件，两个真实 Codex Worker 并行只读，主控核对独立文件回读，合计 124。下表计时为 MCP 入账至持久交付，调用数包含发现及最终详情证据读取。

| 样本 | 主控 / Worker | 耗时 | 外部 MCP | 主控 Fusion 读 / 写 | 派工工具结果 |
| --- | --- | ---: | ---: | ---: | ---: |
| 基线 `18a9123c` | medium / low | 31.67 s | 5 | 0 / 2 | 2,246 B |
| 候选两次 | medium / low | 29.88、32.67 s | 各 4 | 各 0 / 2 | 1,373、1,290 B |
| 候选低成本样本 | low / low | 26.43 s | 4 | 0 / 2 | 1,314 B |

同一 alpha Worker 在原线程续做，仍交付合计 124。一次短续做由两个主控轮次减至一个，耗时从 32.27 s 到 28.41 s。基础同题的 medium 样本有波动，回执体积和调用轮次为直接可核实的改进。

复验覆盖真实原生审批、同键重放、过期选项、缺失文件、用户答复、`UNKNOWN` 沿原 Attempt 恢复，以及普通 RA MCP 和签名 PWA 在原生线程读回结果。签名工作流从规划读到交付。Headless Chrome 在隔离本机地址仍停在 `about:blank`，浏览器渲染留待可用环境复验。

Peer 本轮仍限定 lihe 的两个隔离 Relay。OpenCode 1.18.34 原生读取目标文件后，源主控用独立签名回读核对并持久交付 86，耗时 98.02 s。另一次回执缺失保留为 `UNKNOWN`。成功样本的额外 OpenCode 历史直读超时，保留源中继原始交付、目标执行日志和对应原生 ID。

离线回归 643 项、Rust 契约 162 项，`npm run check` 全通过。旧 `page-exports` 已随编辑器 CDP 路由退役，当前检查执行 `app-globals`、应用壳、驱动和架构门禁。原始证据、过程日志和源码指纹位于 `_shots/fusion-contract-20261209/`。

## 正式状态

| 主机 | 产品提交 | 运行状态 |
| --- | --- | --- |
| lihe | `ea77471a` | PWA v610，Node / Rust 370011 / 370030，`NRestarts=0` |
| NUC / sysu | `6c91396f` | 上轮记录为 PWA v605 |
| Windows DXR | `35d742e4` | 上轮正式记录，另有离线 MCP x64 制品 |

本轮仅操作 lihe 候选与隔离环境。lihe 正式运行目录为 `/home/lihe/atest/ra-agent-workspace/fusion-agent-cut-lihe-op-20261209/source`。切版回执、冻结指纹、线上冒烟及回退资料位于其父目录。NUC 与 sysu 上轮资料位于各自的 `~/atest/ra-agent-workspace/mcp-contract-6c91396f/`。上一版交接中的详细切换、回退及双内核归档索引见 Git 提交 `18a9123c` 的 `HANDOFF.md`。
