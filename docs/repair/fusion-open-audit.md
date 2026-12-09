# Fusion v611 开放式协作审计

lihe 3939 由 ra-kernel.service 管理。核对时 Node PID 1405，NRestarts=0，实际冻结目录为 /home/lihe/atest/ra-agent-workspace/v611/cut-occupancy-pools/source，Git d5b270ebedf5cd64f4773f1baf42c94f1b9fe917，产品指纹 839543954b0c79ea5b61da7054937b58fae9a7bcbf2e14481438153ec3205fc4。候选 worktree 从该提交创建。

| 归类 | 观察 | 最小改动 |
| --- | --- | --- |
| 提示词偏置 | control 的双轨主控说明、Worker 首轮及续接说明、contract 的工具描述、runner 的首轮/唤醒/工具回执都含执行顺序或交付指令 | 仅给协作能力、输入、证据引用和权限。保持旧动作及字段。 |
| 提示词偏置 | Controller 将说明和 schema 交给 Provider。Codex 通过 MCP profile，Claude 通过 SDK MCP，Cursor/Devin 通过 ACP bridge，AGY 通过原生 MCP。OpenCode Fusion 仅为 Worker，远端 Worker 另走 remote-peer。Worker 正文来自 fusionTaskInput；Codex Peer 另附目标路径、写幂等和对账说明。 | 清理共用注入源，并保留各 Provider 的原生调用身份校验与授权说明。 |
| 实现缺陷 | projectScoped 短只读任务默认 inline，其余默认批量屏障。活跃主控无法新开原生轮次，分支回执又返回空 events。收到结果但未立即验收，会触发 reviewBlock。 | 默认逐事件，保留显式 batch/inline。活跃轮次走现有工具回执或待接收队列。事件去重与结果验收独立。传统模式保留原有状态机。 |
| 实现缺陷 | fusionDeliveryIssue 把所有 pending review 作为交付门槛，required:false 的已结束探索也会阻塞。 | projectScoped 保留必需成果与在途/UNKNOWN 安全门槛。 |
| 实现缺陷 | continue_task 对 projectScoped 已结束待核对结果要求事先做 rework 判断。dispatch 已支持增量派发和按原 Worker ID 复用，仍需真实原生验证。 | 允许追加轮次，保留历史待核对结果、原生会话身份和 UNKNOWN 防重。 |
| 功能缺失 | Fusion 没有运行中对等消息。Worker 只有 Codex Peer 通道，且其工具原先仍暴露普通远端原生派发入口。 | 复用 Fusion events 持久化与 Native MCP 绑定，新增单一协作工具。强制同工作项、同 run、可信原生轮次身份。收敛 Peer 派发入口。 |
| 原生软件限制 | 通用发送/插话能力声明不能证明绑定的 Fusion 原生轮次支持安全插话。Worker MCP 基线只有 Codex Peer 已接入。 | 默认 inbox，显式表达可用和已证实的投递状态。Provider 能力逐项验收。 |
| 必要权限约束 | 原生调用凭据、配对与读写范围、主控与 Worker 分权、席位与 session 互斥、原 ID 对账、用户停止与原生确认继续适用。 | 所有写入复用统一 Rust workbench-v2 存储与现有提交机制。 |

readFusion/waitForWork 是外部工作状态等待，按终态、用户输入、阻塞和 UNKNOWN 返回；主控原生唤醒由 runner 处理。隔离对照固定相同 Codex main/worker 型号、effort、独立临时 Git 项目、两项并行 worker、最终独立核对。速度口径记录提交到最终交付、主控原生轮次、MCP 工具调用、外部状态等待次数，避免把模型耗时直接归为协调开销。复用基线 harness /home/lihe/atest/ra-core-unify/_shots/fusion-fast-20261209/live.py，补一项长短不对称对照。packing_001/002 用作已知现象，角色没有变化不能单独证明根因。

## 审计边界

- `control.mjs` 和 `contract.mjs` 覆盖两套主控工具、工作项和模型发现、授权错误、Worker 初始及增量输入。传统模式保留显式确认、验收和 `finish` 状态机。
- `runner.mjs`、`controller.mjs` 和 `agent.mjs` 覆盖工具回执、原生身份绑定、事件预留、批次判定、模型轮次互斥、恢复和取消。已经在某一轮的输入中预留的事件不再插入同轮。收到普通日志不会创建唤醒任务。
- `mcp-host.mjs` 的 `readFusion` / `waitForWork` 提供外部观察，约定的长等待用于交付、用户互动、阻塞或 UNKNOWN。项目内协作仍由原生事件与 inbox 推动。
- `peer-tools.mjs` 与 Provider 路由覆盖授权目标、相对路径、原操作回执、原生工具目录、跨机文件及终端范围。跨机 Agent 管理入口从 Worker 目录移出。各 Provider 的原生能力和实测范围在验收报告列明。
