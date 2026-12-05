# Remote Agent 当前交接

## 版本与位置（2026-12-03）

| 位置 | 内容 | 产品指纹 |
| --- | --- | --- |
| 正式 3939（lihe，`remote-agent.service`） | v566 + 驱动整理及实机修复（= `9078d24`），运行目录 `~/adxr_ws/src/remote-agent`（基于 `8a6cd8f` 的未提交工作树，只通过补丁修改），PID 976754 | `a00d03c8…` |
| 分支 `repair/v566`，工作树 `~/atest/ra-repair` | 已上线源码 = `9078d24`（已推送到 origin） | `a00d03c8…` |
| 功能基准 `baseline/v538`，工作树 `~/atest/ra-v538` | lihe 正式 v538 | `b8f30d26…` |
| NUC 3939（仅 Claude 验收） | 工作树 `~/atest/ra-v566-nuc` @ `9078d24`，systemd 临时单元 `ra-nuc-relay-v566`（重启电脑后不自动拉起），PID 452958；切换与回滚脚本在 `~/atest/ra-nuc-switch/` | `a00d03c8…` |
| rong | 是否运行 3939 未核实 | — |

上线记录：2026-12-02 22:39 v565（`8d0e9203…`）→ v566（`4b40e34f…`）；23:35 → `60f1576`（`87193345…`）；2026-12-03 03:05 → `fb66942`（`34058926…`）；04:07 → `6fe836b`（`4783d6e4…`）；04:34 → `9078d24`（`a00d03c8…`），确认保留。前端未改，APP_VERSION 仍为 v566。补丁与回滚补丁在 `~/atest/ra-v566-delivery/`（最新为 `v566b-to-p5.patch` / `p5-to-v566b-rollback.patch`），切换脚本与日志在 `~/tmp/cl/switch-*.{sh,log}`。

## 验证现状

- 离线：回归 263 通过、0 失败；syntax、imports、page-exports、protocol、app-shell、arch 全过。arch 基线：发送/取消/审批/设置每软件各 1 份实现；驱动外专属分支 5 处（白名单）；入口直接导入 42。详见 [驱动整理进度](docs/refactor/native-driver-progress.md)。
- 正式环境实机（整理后版本，MCP 入口）已通过：Codex 后台新建→完成且默认 approve_for_me 原生确认；Cursor 新建（显式 ask → native_default）→完成、同会话长任务 + `when=queue` 追加在空闲后发送并完成；Devin 新建（显式 ask → native_default）→完成。v566 阶段已通过的项目（VS Code 侧栏会话发现、OpenCode 原生失败判 FAILED、UNKNOWN 台账跨重启不变）未在整理后重测。
- 实机未覆盖：PWA 与 Fusion 入口（整理后的全部软件）；Claude 收发（lihe 未登录，见下）；OpenCode 发送（本机数据库问题，服务当前未运行）；Codex 桌面端与后台同时持有同一会话；C2 回合进行中断线重连；Cursor `when=now` 插话；`model_unconfirmed` 路径。

## 当前任务

软件接入整理（[方案](docs/refactor/native-driver-plan.md)）阶段 0–5 已完成并上线。剩余工作是补齐 PWA、Fusion 入口的实机验收，并修复下面的 Claude 问题。

## 已知问题与限制

1. **Claude 认证失败时任务卡在 RUNNING**（产品问题，重构前已存在）：lihe 的 Claude CLI 未登录（无 `~/.claude/.credentials.json`），原生回复 "Not logged in · Please run /login" 后会话仍为 busy，任务 `250e3737-9772-43a9-a2b4-6221aea4337a` 一直 RUNNING，`cancel_task` 返回 `cannot_prove_active_native_turn_for_cancel`。需：认证类原生回复判 FAILED；探测未登录时能力声明应为不可用（当前为 `claude_cli_auth_not_probed`）；卡住的轮次应能取消。环境侧需在 lihe 登录 Claude。
2. **OpenCode 本机环境**：数据库结构与已装 1.15.5 不匹配（`session_message.seq NOT NULL`），发送被原生拒绝；需升级 OpenCode 或修复数据库，并把 `opencode serve` 改为独立服务（当前未运行）。
3. **新开的隔离 Devin 窗口不被识别为可创建窗口**（`native_creation_window_missing_or_ambiguous`），疑为工作区信任确认未处理。
4. **Cursor Steer**：入队再提升路径已有离线回归，待实机确认。
5. **Codex VS Code 侧栏 WebView**：窗口内发送和控制没有实机证据。
6. **已知不支持**：Claude Goal 暂停/恢复、undo/rewind；OpenCode 压缩完成没有可关联的原生回执。
7. **小问题**：MCP 速度档只接受原生取值 `default`，不认界面名称 "Standard"。

## 需要用户决定

- rong、NUC 是否也运行正式 3939，是否需要升级。
- 代码主线：以 `repair/v566` 为主线并推送，还是另行合并到 `xrdiao/remote-agent` 的 `feature/ra-peer-tasks`；正式目录何时改为直接检出该分支。
- 收藏/会话库投影已回到 v563 语义（不按设备过滤），其他已配对设备能看到私有会话的收藏标记（无标题和内容）。是否接受。

## 下一步

1. 修复 Claude 认证失败卡 RUNNING（在驱动 `server/drivers/claude/` 内），并在 lihe 登录 Claude 后补测收发、@ 文件。
2. 用已配对的浏览器对整理后版本跑 PWA 与 Fusion 入口验收（停止、重新打开恢复、各软件发送/排队/审批/设置、Fusion 主控 + Worker 闭环）。
3. 处理 OpenCode 本机环境后补测 OpenCode。

历史：[v566 修复与上线记录](docs/repair/v566-review.md) · [驱动整理进度](docs/refactor/native-driver-progress.md) · [本轮修复前交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [Native Backend 之前](docs/history/HANDOFF-before-native-backend-20261202.md) · [长期规则](AGENTS.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
