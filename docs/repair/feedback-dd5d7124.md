# Feedback 批次 dd5d7124

lihe dev 基线 `a514e246`，候选服务端源码快照 `ecf8fe867d2668d20448e947de679fbc420ba717a4d4ed8df79638f74609002d`。定向回归通过 67 项，含 Hub 路由 20、MCP 契约 16、Linux 双 Relay 传输 31。语法、导入、协议、应用壳、全局符号、架构和 Core 边界检查通过。日志在 `_shots/feedback-dd5d7124/`。正式仍为 v625。

| 反馈 | 核实与处理 |
| --- | --- |
| `dd5d7124` | v625 的反馈回执已区分已验证 webhook、仅拉取，以及当前宿主订阅未知。Hub 转发返回 `callback_available=unknown` 和 `host_subscription_unconfirmed`，按原回执条件读取仍作为 `next_call`。经现有 MCP 契约回归核对，Feedback 批次不假定可识别外部会话模式。 |
| `a6cb2436` | 当前 HANDOFF 约 1.7 KB。归档 14 份已完成的 `kernel-phase-*` 到 `docs/history/`，增加阶段索引并更新引用。docs/refactor 减少约 112 KiB，长期架构与当前验收入口保留。 |
| `34db0853` | 小文件操作 `22f65db1` 已完成。大文件 `b5f43b88` 的首块在 15:10:40.592 UTC 失败，lihe 同秒两次记录 `verification_no_reply`。旧日志缺少逐请求关联 ID。候选将授权续验无响应与明确拒绝区分。无响应时传输进入 PAUSED，保留原传输 ID 和检查点。隔离 HTTPS 双 Relay 丢弃续验响应后验证暂停、同 ID 续取和 SHA-256 一致，撤权仍失败。原终态回执保留，已有研究归档在 lihe 实读为 85,489,774 字节，SHA-256 `cf0d62e7b109eb4ed33ec49b16c98c1516af47c81d0b36d85ee46fd002ef1b72`。 |
| `ac286206` | 原 E6 两个请求键当前均查不到回执，留有 UNKNOWN 证据。候选将 canonical preflight 的连接更换和无响应分开，返回 preflight_rejected、诊断阶段和按原键查回入口。存在旧回执的路径保持原状态不确定性。通过隔离 Hub 路由验证。原 Work 状态当前为 stopped，本次未修改工作项。 |
| `0bbfc394` | 正式任务 `e09bfb0d` 原生 COMPLETED，输出与 `RA_V625_CONTINUE_OK` 一致，显式 Worker 报告缺失，台账保留 fallback FAILED。候选投影返回 `result_evidence=worker_report_missing`，引导核验输出。原生失败仍沿原重试规则，Fusion 显式报告契约保留。 |

新候选未发布。原科研进程、配对和已登记订阅保持现状。
