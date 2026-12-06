# Remote Agent 当前交接

## 当前正式版本（lihe v602）

- **正式目录与分支**：`/home/lihe/adxr_ws/src/remote-agent`（分支 `feature/ra-peer-tasks`，基线 HEAD `9c547e81`，已通过 `deploy.mjs` patch 模式全量升级至候选 `9cc2e200fb17933748a65df9173283b280fc185f` 的 `v602`）。
- **版本与指纹**：
  - PWA 资源：`v602`（`/js/core.js`、`sw.js` 已核对）
  - 产品指纹 `diffSha256`：`ffae50ab4ab0f8efca5dccd5a1192e41480cf2624f0089f5ce3d6a18497ab096`
  - QA 指纹 `qaSha256`：`cf8ee487bb97a4ea6a0b367ae104b538f397abf5d545c9d603e7c9d2fb31f21b`
  - 回归套件指纹：`efa6ce98c60826b5761e8bbb3904a9221987306047e3509a78da971e568d7889`
  - `scripts/page-exports.json` SHA-256：`e12bd22aa5f3f6f4a497f744ca2bb82ac7e16b6bf9d1210baafe357edf77349f`（未变）
- **运行状态**：`remote-agent.service` 运行中（`MainPID=2862140`，`NRestarts=0`，端口 `127.0.0.1:3939`，Named Tunnel `https://ra.xrdiao.stream/mcp` 正常，19 台已配对设备、13 个 OAuth 客户端及原有历史回执/任务账本/UNKNOWN 均完整保留；未执行回滚、未 push、未同步其他电脑）。
- **切版、补丁与备份资产**：
  - 交付目录：`/home/lihe/atest/ra-v602-delivery/`
    - 正向全量补丁：`forward-v600-to-v602.patch`（SHA-256 `7444df014b6e0b8bdcc3654881a242713f1cd9c83cee34f8378e24fae0c4dcf6`）
    - 反向回滚补丁：`reverse-v602-to-v600.patch`（SHA-256 `88e793cf7c760b6405e46c10c84e92c40aa0f7ad8eb6487076539f868ed6908d`）
    - 切版配置：`deployment.json`（`mode: "patch"`）
  - 本次 `deploy.mjs` 自动备份与确认日志：`/home/lihe/.agent-remote/deploy/release-93NNMk/`（`backup/` 与 `switch.log` 已记录 `CONFIRMED ffae50ab4ab0f8efca5dccd5a1192e41480cf2624f0089f5ce3d6a18497ab096`）
  - 本次正式部署对应候选版本 `9cc2e200fb17933748a65df9173283b280fc185f`。

## 当前候选（v602 MCP 默认精简）

- 候选 `/home/lihe/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`，基线 `b7ac8df9`，实现提交 `09f5f198`。RA Action API v2。PWA 资源仍是 v602。提交、工作树与指纹见 [交付清单](_shots/v602-mcp-default-20261206/delivery.json)。
- 默认任务和查询精简，使用 `detail:true` 按需获取完整数据。工具业务对象在单一 MCP 文本块返回。Direct、Hub、Peer 及验收调用方同步，旧响应选项移除。 [现行契约](docs/integrations/ra-mcp.md) · [修复与对照](docs/repair/v602-mcp-default.md)
- 实际对照中，同参默认 submit HTTP 响应 5,594 → 1,374 B。真实 Codex Controller 12 → 11 次调用、5 → 2 次 describe，HTTP 响应体 15,875 → 7,981 B；原生累计输入 token 102,249 → 118,618，记录一次已恢复的搜索路径错误。两条真实 Codex 任务闭环共 24 项断言通过。静态检查通过，arch 5／35／24。全量离线 762 PASS／0 FAIL／2 既有 SKIP。 [对照数据](_shots/v602-mcp-default-20261206/comparison.json) · [冻结验收](_shots/v602-mcp-default-20261206/verified/)
- 候选测试资源已清理，停在本地复核。后续正式部署须另行授权，保留正式目录、服务、配对、账号、原生审批、历史及 `scripts/page-exports.json`。

## 既有部署与审计证据

| 类别 | 范围与结果 |
| --- | --- |
| 正式环境实机基础验收（lihe v602，2026-12-06） | **服务与 MCP**：3939 / Named Tunnel / OAuth / 配对正常；`tools/list` 与 `describe` 一致（`ra_read` 31 动作、`ra_control` 22 动作，`api_version=1`，`action_catalog_sha256=782d251f5d54b9bdb40bc98b52d21ac17a400ac73e4ff0d5f1febb291696a761`，`server_build.sha256=e4f912090283e8922a805ad3f20264f5a6ab1fe8c5b52daee0f1187ae19132c9`）；`describe(view=quick)`、`list_tasks(view=summary, include_capacity=true, order=attention)`、`operation_status`（原 UUID 与 `client_request_id` 双路查询）、`read_file(if_sha256)` 与 `read_task_output(if_version)` 条件读取（`unchanged: true`）全部通过。<br>**关键修复抽查**：`save_file` 错摘要拦截（`expected_sha256_mismatch`）、正确摘要写入及 POSIX `0755` 权限位保留实测通过；容量在任务完成后正确回落 `in_use=0`。<br>**真实原生软件**：Codex 创建（`d22cce4e` → `RA_V602_CODEX_CREATE_OK`）、原生历史读回（`read_session`）、自动元组校验与显式续接（`5dba3a09` → `RA_V602_CODEX_CONTINUE_OK`）及归档通过；Devin ACP smoke（`7bffe8a0` → `RA_V602_DEVIN_SMOKE_OK`）通过；Cursor/Grok ACP smoke（`80c5335d` → `RA_V602_GROK_SMOKE_OK`）与关闭通过。测试目录 `_shots/v602-live-accept` 及专用会话已清理。 |
| 候选全量门禁与定向证据（v602，`9cc2e200`） | 静态检查全过（`arch: 5/35/24`）；全量离线回归 759 PASS / 0 FAIL / 2 SKIP；隔离 Chromium、Linux 文件系统、Bash PTY 及隔离真实 Codex MCP 16/16 通过。详见 `docs/repair/v601-audit-fixes.md` 与 `_shots/v601-audit-repair-20261206/RESULTS.md`。 |

## 受阻与待验证项

- **PWA 真实 v600 → v602 浏览器升级与通知/终端 UI 实测（BLOCKED）**：本机未保留现成已配对的正式 QA Chrome profile（前轮测试 profile 已撤销清理），未在本轮强行新建配对，因此未在正式 3939 上跑配对 Chrome 实机升级、终端防重复发送 UI 及通知导航（候选隔离 Chromium 已覆盖）。
- **宿主目录与真实上下文**：正式 v602 的 ChatGPT 使用证据属于旧契约。候选单份结果和短 ACK 已通过隔离 MCP HTTP、SDK 与真实 Codex。ChatGPT／Work 的候选实际接入、上下文注入和 webhook 唤醒待验证。
- **Fusion 生产主/子任务闭环**：需在配对客户端/工作台入口验证（前轮 v600 曾观察到 Codex Fusion `mcpServerStatus/list` 校验受阻，本轮未重测）。
- **环境不可用与未覆盖平台**：`opencode`（无服务）、`claude`（未登录）、`agy`（未安装）；真实跨机、Windows、Android、iOS、Work webhook 外部唤醒及 ChatGPT/Work 宿主目录刷新留待后续独立验收。

历史：[方案与归档](docs/README.md#专项方案与历史归档) · [v601 审计修复记录](docs/repair/v601-audit-fixes.md) · [驱动契约](docs/refactor/external-contracts.md) · [MCP 指南](docs/integrations/ra-mcp.md)
