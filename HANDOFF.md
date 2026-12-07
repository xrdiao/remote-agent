# Remote Agent 当前交接

## 当前正式版本（lihe v602 / MCP Action API v2）

- 正式目录 `/home/lihe/adxr_ws/src/remote-agent`，`feature/ra-peer-tasks`，基线 HEAD `9c547e81`；按项目 patch 切版流程加载候选 `68e1c91a5e8ed688068f23a5ac2620784e9767e1`（实现 `09f5f198d1c3bbada0d2f6fd9410748435662cb9`）。PWA 仍为 v602；MCP 默认精简、`detail:true` 获取详情、单份 JSON 文本、API v2。
- 当前产品 SHA-256 `55f397f9f0fda1dc0192dca1dc7c1cb7246093e7ac9dbc28eb041e9976018de6`；QA `29041563d1c9489cbbf5f9a83659350ae5ec6bb02f48bfa06f72cb95253dd6be`；回归 suite `70258879230211c4378ee3518a9a3176006d5971b8f87b239328d98ed9fca530`。`scripts/page-exports.json` SHA-256 保持 `e12bd22aa5f3f6f4a497f744ca2bb82ac7e16b6bf9d1210baafe357edf77349f`。
- 2026-12-06 13:21:15 UTC 切版已确认。`remote-agent.service` 正常，PID 2943146，NRestarts=0，3939 HTTP 正常，现有 ChatGPT MCP 连接已返回 API v2、单个 text 字段。切换前全部执行器占用为 0，热账本前后均为 COMPLETED=288 / FAILED=44 / UNKNOWN=19 / CANCELLED=36；不删除历史或 UNKNOWN。切版时未派发原生任务。当时未 push、未同步其他机器。
- 本轮增量交付目录 `/home/lihe/atest/ra-v602-mcp-v2-delivery-JR6cIg/`：`deployment.json`、`forward.patch`（SHA-256 `b5ea3e5a502f63277d974ef109d4b24f6cdd0899fede6daa55c21187bb399e29`）、`rollback.patch`（`ca5ac63a3ff0bc2e46ab4711d46e4574dc9de30b32e496bacb5186098dc2625d`）、原正式 HANDOFF 备份。独立部署日志和状态备份 `/home/lihe/.agent-remote/deploy/release-VNuIFz/`，`switch.log` 已写入 CONFIRMED；静态检查全部通过，正反向补丁已验证。原 v600→v602 交付仍保留于 `/home/lihe/atest/ra-v602-delivery/` 和 `/home/lihe/.agent-remote/deploy/release-93NNMk/`。
- NUC 正式仍为 MCP API v2，rong 正式仍为 v565。下文实机证据使用独立候选实例。

## 当前候选（MCP Action API v3）

- 工作树 `/home/lihe/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`。本轮收尾从候选 `a4f9fa52` 开始，PWA v602、MCP Action API v3。F1 `6c9c6ec9`、F2（含 R1）`ed09fef6`、F3 `d90a02be`、F4 `dfc8d200`、F5（含 R2）`6a9058e0` 已分别提交，产品内容停止修改。
- F1 将手机目录改为配置显式启用，非法值安全关闭目录。F2 为会话读取和设置绑定确切原生地址，直连与 Hub 等价请求沿原回执恢复。F3 校正 Agent 文件传输平台能力。F4 两处当前任务读取可直接核验同一快照的完整短输出。F5 在同一 ACP turn 有多个权限请求时公开下一条可精确应答的请求。
- Agent 通过 submit/retry 直接派发，按任务 ID 续接，写操作只接收稳定的 `client_request_id`。会话信息按所需视图读取。通过原回执同时查看历史操作和当前任务、已确认原生观察或传输证据。内部创建、启动、对账、席位和诊断能力继续服务其他入口。
- `transfer_file` 使用现有 Hub/Peer 文件通道，双端授权、同一传输身份、原检查点、摘要和条件发布。Linux 独立 Relay＋HTTPS Hub 的故障与续传验证通过。Windows 实机、物理多机和其他宿主验收分开记录。
- `a4f9fa52` 基线全量离线 782 PASS／2 既有 SKIP，隔离真实 Codex App Server 46/46。真实 Controller 3/3→3/3，合计 MCP 调用 21→20；文件和恢复减少，派发 8→11。NUC 独立候选的三轮真实 Claude Haiku 均为 `claude-haiku-5-5`，自动复用和按原任务 ID 续接通过。lihe↔rong 独立候选的物理 Hub/Peer 传输基线 11/11，含原 8 MiB 检查点重启续传及双端摘要。
- 最终同一内容的统一门禁为 **810 PASS／0 FAIL／2 既有 SKIP**（98 套件、812 测试），六项静态检查全部通过，arch 5／35／24。Devin Opus 5.5 medium + SWE 2.1 Sidekick 增量复核通过；门禁前后产品、QA、回归及 24 个待提交文件摘要相同。R1 保持原窗口绑定与原回执，R2 保留无法应答的原请求并继续公开后续可应答审批。产品 `72aa271a27f9f26e88e4cee277d7b4bb59c3bb98b23404397319cd07e3c3494d`，QA `fe6df7df46806913938a08ba8c657ee049a694c8baa7ad70fda49802b2f91bac`，回归 `ec50c098e2f832b423e286b52c0b171daecbd3b497b3f79b11e40b0c13520f2b`。
- 当前正在按最终提交生成完整 Git tree 源码包、正反补丁和回滚材料；尚未切换正式服务。用户已授权统一部署和 NUC 同步测试。最终候选的物理 Hub MCP HTTP、NUC 增量、正式 ChatGPT 目录、Fusion 多 Worker、Work webhook 唤醒及续派继续按实际入口验收。
- [现行 MCP 契约](docs/integrations/ra-mcp.md) · [专项报告](docs/repair/v602-mcp-closeout.md) · [收尾证据](_shots/v602-mcp-closeout-fixes-20261207/) · [物理双机基线](_shots/v602-mcp-closeout-readiness-20261207/physical-baseline/REPORT.md)

## 既有部署与审计证据

| 类别 | 范围与结果 |
| --- | --- |
| 历史正式 v602 API v1 实机验收（2026-12-06，切 v2 前） | **服务与 MCP**：3939 / Named Tunnel / OAuth / 配对正常；`tools/list` 与 `describe` 一致（`ra_read` 31 动作、`ra_control` 22 动作，`api_version=1`，`action_catalog_sha256=782d251f5d54b9bdb40bc98b52d21ac17a400ac73e4ff0d5f1febb291696a761`，`server_build.sha256=e4f912090283e8922a805ad3f20264f5a6ab1fe8c5b52daee0f1187ae19132c9`）；`describe(view=quick)`、`list_tasks(view=summary, include_capacity=true, order=attention)`、`operation_status`（原 UUID 与 `client_request_id` 双路查询）、`read_file(if_sha256)` 与 `read_task_output(if_version)` 条件读取（`unchanged: true`）全部通过。<br>**关键修复抽查**：`save_file` 错摘要拦截（`expected_sha256_mismatch`）、正确摘要写入及 POSIX `0755` 权限位保留实测通过；容量在任务完成后正确回落 `in_use=0`。<br>**真实原生软件**：Codex 创建（`d22cce4e` → `RA_V602_CODEX_CREATE_OK`）、原生历史读回（`read_session`）、自动元组校验与显式续接（`5dba3a09` → `RA_V602_CODEX_CONTINUE_OK`）及归档通过；Devin ACP smoke（`7bffe8a0` → `RA_V602_DEVIN_SMOKE_OK`）通过；Cursor/Grok ACP smoke（`80c5335d` → `RA_V602_GROK_SMOKE_OK`）与关闭通过。测试目录 `_shots/v602-live-accept` 及专用会话已清理。 |
| 候选全量门禁与定向证据（v602，`9cc2e200`） | 静态检查全过（`arch: 5/35/24`）；全量离线回归 759 PASS / 0 FAIL / 2 SKIP；隔离 Chromium、Linux 文件系统、Bash PTY 及隔离真实 Codex MCP 16/16 通过。详见 `docs/repair/v601-audit-fixes.md` 与 `_shots/v601-audit-repair-20261206/RESULTS.md`。 |

## 其他待验证项

- 现用配对客户端的 PWA 升级、通知和终端 UI 独立验收仍缺已配对正式 QA Chrome 入口。Windows、Android、iOS 和 ChatGPT／Work 候选宿主目录注入未验证。候选宿主与跨机前置见上一节。

历史：[方案与归档](docs/README.md#专项方案与历史归档) · [v601 审计修复记录](docs/repair/v601-audit-fixes.md) · [驱动契约](docs/refactor/external-contracts.md) · [MCP 指南](docs/integrations/ra-mcp.md)
