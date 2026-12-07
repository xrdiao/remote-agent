# Remote Agent 当前交接

## 当前正式版本（lihe v602 / MCP Action API v2）

- 正式目录 `/home/lihe/adxr_ws/src/remote-agent`，`feature/ra-peer-tasks`，基线 HEAD `9c547e81`；按项目 patch 切版流程加载候选 `68e1c91a5e8ed688068f23a5ac2620784e9767e1`（实现 `09f5f198d1c3bbada0d2f6fd9410748435662cb9`）。PWA 仍为 v602；MCP 默认精简、`detail:true` 获取详情、单份 JSON 文本、API v2。
- 当前产品 SHA-256 `55f397f9f0fda1dc0192dca1dc7c1cb7246093e7ac9dbc28eb041e9976018de6`；QA `29041563d1c9489cbbf5f9a83659350ae5ec6bb02f48bfa06f72cb95253dd6be`；回归 suite `70258879230211c4378ee3518a9a3176006d5971b8f87b239328d98ed9fca530`。`scripts/page-exports.json` SHA-256 保持 `e12bd22aa5f3f6f4a497f744ca2bb82ac7e16b6bf9d1210baafe357edf77349f`。
- 2026-12-06 13:21:15 UTC 切版已确认。`remote-agent.service` 正常，PID 2943146，NRestarts=0，3939 HTTP 正常，现有 ChatGPT MCP 连接已返回 API v2、单个 text 字段。切换前全部执行器占用为 0，热账本前后均为 COMPLETED=288 / FAILED=44 / UNKNOWN=19 / CANCELLED=36；不删除历史或 UNKNOWN。切版时未派发原生任务。当时未 push、未同步其他机器。
- 本轮增量交付目录 `/home/lihe/atest/ra-v602-mcp-v2-delivery-JR6cIg/`：`deployment.json`、`forward.patch`（SHA-256 `b5ea3e5a502f63277d974ef109d4b24f6cdd0899fede6daa55c21187bb399e29`）、`rollback.patch`（`ca5ac63a3ff0bc2e46ab4711d46e4574dc9de30b32e496bacb5186098dc2625d`）、原正式 HANDOFF 备份。独立部署日志和状态备份 `/home/lihe/.agent-remote/deploy/release-VNuIFz/`，`switch.log` 已写入 CONFIRMED；静态检查全部通过，正反向补丁已验证。原 v600→v602 交付仍保留于 `/home/lihe/atest/ra-v602-delivery/` 和 `/home/lihe/.agent-remote/deploy/release-93NNMk/`。

## 当前候选（MCP Action API v3）

- 工作树 `/home/lihe/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`。本轮 v3-before 为 `35740bd24048faf795813391f5eaba0b7d19a719`，v3-final 以此分支收官提交和下方冻结材料为准。PWA v602，MCP Action API v3。
- 产品 `d22396d1beaef3bf283daa69282d7726d753dd8518e07ec72785ef5c27106c36`，QA `fe6df7df46806913938a08ba8c657ee049a694c8baa7ad70fda49802b2f91bac`，回归 `a94bbaf8f6459dd8ee457eca6b77272430d47495da97219a2a9b50b25649fdf5`。
- Agent 通过 submit/retry 直接派发，按任务 ID 续接，写操作只接收稳定的 `client_request_id`。会话信息按所需视图读取。通过原回执同时查看历史操作和当前任务、已确认原生观察或传输证据。内部创建、启动、对账、席位和诊断能力继续服务其他入口。
- `transfer_file` 使用现有 Hub/Peer 文件通道，双端授权、同一传输身份、原检查点、摘要和条件发布。Linux 独立 Relay＋HTTPS Hub 的故障与续传验证通过。Windows 实机、物理多机和其他宿主验收分开记录。
- 全量离线 782 PASS／0 FAIL／2 既有 SKIP，静态与架构通过。隔离真实 Codex App Server 46/46。真实 Controller 3/3→3/3，合计 MCP 调用 21→20；文件和恢复减少，派发 8→11。SDK 同目标回包 14,653→11,262 B。
- 已校验基于正式 v2 的正反补丁及隔离回退。等待正式切版授权。候选 ChatGPT 目录、物理 Peer、NUC Claude Haiku、Fusion 多 Worker、Work webhook 唤醒及续派均需各自的真实验收。正式 3939、源码差异与服务启动记录保持。本轮未切版、未同步、未 push。
- [现行 MCP 契约](docs/integrations/ra-mcp.md) · [专项报告](docs/repair/v602-mcp-closeout.md) · [冻结与测试证据](_shots/v602-mcp-agent-final-20261207/) · [统一切版材料](_shots/v602-mcp-agent-final-20261207/release/)

## 既有部署与审计证据

| 类别 | 范围与结果 |
| --- | --- |
| 历史正式 v602 API v1 实机验收（2026-12-06，切 v2 前） | **服务与 MCP**：3939 / Named Tunnel / OAuth / 配对正常；`tools/list` 与 `describe` 一致（`ra_read` 31 动作、`ra_control` 22 动作，`api_version=1`，`action_catalog_sha256=782d251f5d54b9bdb40bc98b52d21ac17a400ac73e4ff0d5f1febb291696a761`，`server_build.sha256=e4f912090283e8922a805ad3f20264f5a6ab1fe8c5b52daee0f1187ae19132c9`）；`describe(view=quick)`、`list_tasks(view=summary, include_capacity=true, order=attention)`、`operation_status`（原 UUID 与 `client_request_id` 双路查询）、`read_file(if_sha256)` 与 `read_task_output(if_version)` 条件读取（`unchanged: true`）全部通过。<br>**关键修复抽查**：`save_file` 错摘要拦截（`expected_sha256_mismatch`）、正确摘要写入及 POSIX `0755` 权限位保留实测通过；容量在任务完成后正确回落 `in_use=0`。<br>**真实原生软件**：Codex 创建（`d22cce4e` → `RA_V602_CODEX_CREATE_OK`）、原生历史读回（`read_session`）、自动元组校验与显式续接（`5dba3a09` → `RA_V602_CODEX_CONTINUE_OK`）及归档通过；Devin ACP smoke（`7bffe8a0` → `RA_V602_DEVIN_SMOKE_OK`）通过；Cursor/Grok ACP smoke（`80c5335d` → `RA_V602_GROK_SMOKE_OK`）与关闭通过。测试目录 `_shots/v602-live-accept` 及专用会话已清理。 |
| 候选全量门禁与定向证据（v602，`9cc2e200`） | 静态检查全过（`arch: 5/35/24`）；全量离线回归 759 PASS / 0 FAIL / 2 SKIP；隔离 Chromium、Linux 文件系统、Bash PTY 及隔离真实 Codex MCP 16/16 通过。详见 `docs/repair/v601-audit-fixes.md` 与 `_shots/v601-audit-repair-20261206/RESULTS.md`。 |

## 其他待验证项

- 现用配对客户端的 PWA 升级、通知和终端 UI 独立验收仍缺已配对正式 QA Chrome 入口。Windows、Android、iOS 和 ChatGPT／Work 候选宿主目录注入未验证。候选宿主与跨机前置见上一节。

历史：[方案与归档](docs/README.md#专项方案与历史归档) · [v601 审计修复记录](docs/repair/v601-audit-fixes.md) · [驱动契约](docs/refactor/external-contracts.md) · [MCP 指南](docs/integrations/ra-mcp.md)
