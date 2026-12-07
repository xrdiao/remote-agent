# Remote Agent 当前交接

## 当前正式版本（lihe v602 / MCP Action API v2）

- 正式目录 `/home/lihe/adxr_ws/src/remote-agent`，`feature/ra-peer-tasks`，基线 HEAD `9c547e81`；按项目 patch 切版流程加载候选 `68e1c91a5e8ed688068f23a5ac2620784e9767e1`（实现 `09f5f198d1c3bbada0d2f6fd9410748435662cb9`）。PWA 仍为 v602；MCP 默认精简、`detail:true` 获取详情、单份 JSON 文本、API v2。
- 当前产品 SHA-256 `55f397f9f0fda1dc0192dca1dc7c1cb7246093e7ac9dbc28eb041e9976018de6`；QA `29041563d1c9489cbbf5f9a83659350ae5ec6bb02f48bfa06f72cb95253dd6be`；回归 suite `70258879230211c4378ee3518a9a3176006d5971b8f87b239328d98ed9fca530`。`scripts/page-exports.json` SHA-256 保持 `e12bd22aa5f3f6f4a497f744ca2bb82ac7e16b6bf9d1210baafe357edf77349f`。
- 2026-12-06 13:21:15 UTC 切版已确认。`remote-agent.service` 正常，PID 2943146，NRestarts=0，3939 HTTP 正常，现有 ChatGPT MCP 连接已返回 API v2、单个 text 字段。切换前全部执行器占用为 0，热账本前后均为 COMPLETED=288 / FAILED=44 / UNKNOWN=19 / CANCELLED=36；不删除历史或 UNKNOWN。切版时未派发原生任务。当时未 push、未同步其他机器。
- 本轮增量交付目录 `/home/lihe/atest/ra-v602-mcp-v2-delivery-JR6cIg/`：`deployment.json`、`forward.patch`（SHA-256 `b5ea3e5a502f63277d974ef109d4b24f6cdd0899fede6daa55c21187bb399e29`）、`rollback.patch`（`ca5ac63a3ff0bc2e46ab4711d46e4574dc9de30b32e496bacb5186098dc2625d`）、原正式 HANDOFF 备份。独立部署日志和状态备份 `/home/lihe/.agent-remote/deploy/release-VNuIFz/`，`switch.log` 已写入 CONFIRMED；静态检查全部通过，正反向补丁已验证。原 v600→v602 交付仍保留于 `/home/lihe/atest/ra-v602-delivery/` 和 `/home/lihe/.agent-remote/deploy/release-93NNMk/`。

## 当前候选（MCP Action API v3 收官）

- 工作树 `/home/lihe/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`。冻结实现 `fee8b299f72fa25819f84df8a01b2b4b0b468336`，本轮基线 `4ca832d0`。PWA v602，候选 MCP Action API v3。正式仍使用上节源码与 v2。
- 产品 `801a3fc631f64954063e7394087b6bc09c75bb92e149a18be1a6cc594ec0f02f`，QA `29041563d1c9489cbbf5f9a83659350ae5ec6bb02f48bfa06f72cb95253dd6be`，回归套件 `a3b0fde678c3be188c934de6676fc774b844ad89054e23a8f3907221b8784e16`。
- 绝对和相对路径统一，调用方稳定写入 ID，沿已有任务自动定位续接。终态输出预览与纯回执恢复，常用状态的条件读取，派发 readiness 与席位组合，以及通过现有签名 Hub 的授权 Peer 寻址均完成。会话摘要归入 `read_session`，移除内部留存统计的 MCP 入口。
- 静态和架构门禁全过，离线回归 764 PASS / 0 FAIL / 2 既有 SKIP。真实隔离 Codex App Server 44 项通过，三次原生 turn 共用一条线程，第三次仅凭原任务 ID 续接。真实 Codex Controller 同权限两侧都完成验证与文件保存，各 11 次调用。SDK 同目标 15→12 次调用，响应 17,218→12,230 B，真实 Agent 测量另见专项。
- 真实物理 Hub／Peer 缺独立授权测试拓扑，MCP 二进制直传入口待接入双端工作区授权。Claude NUC Haiku、正式 Fusion、候选 ChatGPT／Work 目录和 Windows 实机未验证。目标 Work 平台订阅入口仍缺证据。
- 专用测试线程已归档，隔离订阅、Relay 和 App Server 已清理。正式目录与中继未变，未切版、未同步、未 push。本轮专项停止。 [现行 MCP 契约](docs/integrations/ra-mcp.md) · [专项报告](docs/repair/v602-mcp-closeout.md) · [证据](_shots/v602-mcp-closeout-20261207/) · [上一轮候选经验](docs/repair/v602-experience.md)

## 既有部署与审计证据

| 类别 | 范围与结果 |
| --- | --- |
| 历史正式 v602 API v1 实机验收（2026-12-06，切 v2 前） | **服务与 MCP**：3939 / Named Tunnel / OAuth / 配对正常；`tools/list` 与 `describe` 一致（`ra_read` 31 动作、`ra_control` 22 动作，`api_version=1`，`action_catalog_sha256=782d251f5d54b9bdb40bc98b52d21ac17a400ac73e4ff0d5f1febb291696a761`，`server_build.sha256=e4f912090283e8922a805ad3f20264f5a6ab1fe8c5b52daee0f1187ae19132c9`）；`describe(view=quick)`、`list_tasks(view=summary, include_capacity=true, order=attention)`、`operation_status`（原 UUID 与 `client_request_id` 双路查询）、`read_file(if_sha256)` 与 `read_task_output(if_version)` 条件读取（`unchanged: true`）全部通过。<br>**关键修复抽查**：`save_file` 错摘要拦截（`expected_sha256_mismatch`）、正确摘要写入及 POSIX `0755` 权限位保留实测通过；容量在任务完成后正确回落 `in_use=0`。<br>**真实原生软件**：Codex 创建（`d22cce4e` → `RA_V602_CODEX_CREATE_OK`）、原生历史读回（`read_session`）、自动元组校验与显式续接（`5dba3a09` → `RA_V602_CODEX_CONTINUE_OK`）及归档通过；Devin ACP smoke（`7bffe8a0` → `RA_V602_DEVIN_SMOKE_OK`）通过；Cursor/Grok ACP smoke（`80c5335d` → `RA_V602_GROK_SMOKE_OK`）与关闭通过。测试目录 `_shots/v602-live-accept` 及专用会话已清理。 |
| 候选全量门禁与定向证据（v602，`9cc2e200`） | 静态检查全过（`arch: 5/35/24`）；全量离线回归 759 PASS / 0 FAIL / 2 SKIP；隔离 Chromium、Linux 文件系统、Bash PTY 及隔离真实 Codex MCP 16/16 通过。详见 `docs/repair/v601-audit-fixes.md` 与 `_shots/v601-audit-repair-20261206/RESULTS.md`。 |

## 其他待验证项

- 现用配对客户端的 PWA 升级、通知和终端 UI 独立验收仍缺已配对正式 QA Chrome 入口。Windows、Android、iOS 和 ChatGPT／Work 候选宿主目录注入未验证。候选宿主与跨机前置见上一节。

历史：[方案与归档](docs/README.md#专项方案与历史归档) · [v601 审计修复记录](docs/repair/v601-audit-fixes.md) · [驱动契约](docs/refactor/external-contracts.md) · [MCP 指南](docs/integrations/ra-mcp.md)
