# Fusion Native-First 第一阶段

2026-12-12，lihe dev，基线 `9e624dd40055`。运行源码指纹 `75f5a9a37fdb9e64416f2f7669014fe49e8c67333c3fb06cc5672f06b72916d7`，含本轮开始时已有的 dev 候选。完整指纹和原始证据在 [_shots/native-first-20261212](../../_shots/native-first-20261212/)。

## 候选改动

- Codex Fusion provider 在主线程已加载时通过 `experimentalFeature/list` 读回有效配置。`native_collaboration` 报告可用模式、禁用或未知。主 Agent 可按需直接执行、用会话提供的原生协作、派发 Fusion Worker，或组合方式。
- `fusion_status` 的 `native_agents` 按绑定线程、原生轮次和关联工作项返回原生子线程及活动。V2 使用 `subAgentActivity`，兼容已有 V1 `collabAgentToolCall` 的原生状态。仅有启动证据时保留 `unknown`，原生 `completed` 表示所观察的执行完成。共享轮次保留多个工作项 ID。
- 状态调用使用现有 Codex 转录缓存，普通读取可通过已连接后端回读原生历史。条件等待返回缓存证据，继续使用既有等待预算。子 Agent 观察没有持久化写入、占位或评审副作用。第一阶段的展示入口是 MCP `fusion_status`。

## 真实证据

- lihe `0.173.0-alpha.4.1` 的原 smoke 回执 `0377a2d2-eaf8-4e13-8b22-d2ab80176621` 为 COMPLETED。App Server 直接读到父轮次 `01a2695a-1a3b-70c1-a1a5-8ca241f6fa39` 中两组 `subAgentActivity` 的启动和完成。两个子线程的 `parentThreadId` 和各自的 `rootTurnId` 均与父线程及原轮次对应。`wait_agent` 的同轮 `collabAgentToolCall` 接收者列表为空。rong `0.171.0-alpha.13.2` 的 V2 启用状态沿用用户提供的记录，本轮实测在 lihe。见 `smoke-task-receipt.json`、`native-app-server-read.json`。
- 隔离主控用真实 Codex 原生协作完成两个子 Agent 任务，再由一个普通 Fusion Worker 通过单机双 Relay 的签名 Hub 访问第二 Relay。Worker 获准读取 `allowed.txt` 并得到 13 和 SHA-256，读取相邻路径收到 `fusion_peer_path_denied`。主 Agent 登记交付，`17 + 29 + 13 = 59`。主轮次 `01a26962-61a9-7e80-9be2-65193631004c`，工作项 `2b745a28-3eaf-45d2-8054-6b6684e77d18`，Worker Task `f96b32fe-2f7a-485d-b686-da91c5cd330a`。同一状态响应显示两条原生子线程和一条 Worker Task，原生子线程没有 Fusion Binding。
- 主 Agent 首次 `dispatch` 缺少 `tasks` 后按工具返回补齐。混合脚本记录交付成功后在收尾阶段超时，退出码 124。独立原生读回成功，核对四条线程终态和父子关系，最终版本的已连接历史读回与缓存投影一致，冷缓存标记 `unknown`。主线程和 Worker 线程已归档，隔离进程已退出，lihe 正式 Relay PID 保持 `2212540`。见 `mixed-evidence.jsonl`、`mixed-native-read.json`、`readback.log`。

## 定向验证及下一阶段

- Fusion 59/0、Codex 20/0，含现有 Peer 授权、Fusion 恢复及两个新增投影 fixture。fixture 的 V2 字段取自原 smoke 读回，未注入原生通知。增量语法、导入、协议、app shell、全局符号与架构检查通过。日志 `fusion-test.log`、`codex-test.log`、`check.log`。
- 混合实测覆盖同一父轮次和工作项。双物理机配对上的异构或远端 Worker、原生子 Agent 与 Worker 同时活跃、实际 Relay 重启恢复、真实 Work 唤醒和 PWA 展示仍待验收。部署需另行授权。
