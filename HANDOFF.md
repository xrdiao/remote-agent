# Remote Agent 当前交接

## 已冻结候选

- lihe 候选 `/home/lihe/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`，PWA v602。审计原基线 `e122a3424ba86da95cfbd0b0c435bf15181dd58c`。23 项产品与 3 项 QA／文档问题均已修复、验证并本地提交。最终 HEAD、产品、QA 及回归 suite 内容指纹见 [交付清单](_shots/v601-audit-repair-20261206/delivery.json)。
- 离线回归 759 PASS、0 FAIL、2 SKIP，静态与 arch 5／35／24 通过。最终隔离 Chromium、Linux PTY 和真实 Codex MCP 16 项断言通过。 [修复说明](docs/repair/v601-audit-fixes.md) · [26 项映射](_shots/v601-audit-repair-20261206/RESULTS.md) · [最终测试](_shots/v601-audit-repair-20261206/validation/final/)
- Hub／Peer 验证使用隔离真实 Hub HTTPS、SQLite、签名 Peer 与合成原生回复。Fusion 终态和恢复使用持久记录及独立进程。客户端真机、实际两机、系统级通知和 Work webhook 唤醒另有验收范围。

## 正式服务与接续

- 正式 `remote-agent.service` 在 `/home/lihe/adxr_ws/src/remote-agent`，3939 返回 PWA v600，正式 HEAD `9c547e81f7e5341d76ba147886d0f9fea495c059`。原有 HANDOFF 修改保留。候选交付限本地修复与验证。保护现有配对、权限、账户、网络、既有会话和 `scripts/page-exports.json`。
- 如另行获准验收，先按影响范围用既有授权隔离入口验证真实 OpenCode / ACP 终态、真实跨机 Hub／Peer、Windows、Android/iOS 系统通知和 Work webhook 实际唤醒。正式部署授权独立。
