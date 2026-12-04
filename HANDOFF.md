# Remote Agent 当前交接

## 版本与位置（2026-12-03）

| 位置 | 内容 | 产品指纹 |
| --- | --- | --- |
| 正式 3939（lihe，`remote-agent.service`） | `90563c66`（v567），补丁模式，正式目录 `~/adxr_ws/src/remote-agent`，PID 2563558。18:19:49 PST 确认保留 | `0c2bdbd2…` |
| 分支 `repair/v566`，工作树 `~/atest/ra-repair` | `90563c66` 已推送至 `origin/repair/v566`。本地后续文档记录了上线和复测 | `0c2bdbd2…` |
| 功能基准 `baseline/v538`，工作树 `~/atest/ra-v538` | lihe 正式 v538 | `b8f30d26…` |
| NUC 3939（仅 Claude 验收） | `90563c66`（v567），工作树 `~/atest/ra-v566-nuc`，systemd 用户单元 `ra-nuc-relay-v566`，PID 593541。18:20:15 PST 确认保留 | `0c2bdbd2…` |
| rong | 是否运行 3939 未核实 | — |

两台确认文件均写入指纹 `0c2bdbd240e0072e504f9b13d2a9a1bc990999ef7b2c46554cbee53cb1712642`，回查服务均为 active、NRestarts=0。确认日志在 lihe 的 `~/.agent-remote/deploy/release-o1kfxC/switch.log` 和 NUC 的 `~/.agent-remote/deploy/release-2JSaNl/switch.log`。原始回执与 lihe 正反补丁在 `~/atest/ra-v566-delivery/`，详见[驱动整理进度](docs/refactor/native-driver-progress.md)。

v567 复测中，NUC Claude 前台 60 秒 Bash 获批后取消、lihe Codex 后台续写和原任务对账、Devin 免审批续写通过。Gemini 核对了新只读能力，两台五个软件的容量都归零。Devin 需审批续写未完成，Cursor 窗口未就绪。用户明确要求在记录这两项后保留部署。本轮新建的 Codex 和 Claude QA 线程均已归档。

## 验证现状

- 离线回归 359 通过、0 失败；syntax、imports、page-exports、protocol、app-shell、arch 全过。arch 基线：发送/取消/审批/设置每软件各 1 份实现；驱动外专属分支 5 处（白名单）；入口直接导入 42，驱动内额外原生调用点 44。详见 [驱动整理进度](docs/refactor/native-driver-progress.md)。
- 正式环境实机（整理后版本，MCP 入口）已通过：Codex 后台新建→完成且默认 approve_for_me 原生确认；Cursor 新建（显式 ask → native_default）→完成、同会话长任务 + `when=queue` 追加在空闲后发送并完成；Devin 新建（显式 ask → native_default）→完成。v566 阶段已通过的项目（VS Code 侧栏会话发现、OpenCode 原生失败判 FAILED、UNKNOWN 台账跨重启不变）未在整理后重测。
- PWA 与 Fusion 的覆盖与待测项见进度文档。本轮仍待实机核对：Claude 收发（lihe 未登录，见下）；OpenCode 发送（本机数据库问题，服务当前未运行）；Codex 桌面端与后台同时持有同一会话；C2 回合进行中断线重连；Cursor `when=now` 插话；`model_unconfirmed` 路径。

## 当前任务

v567 已在 lihe 与 NUC 确认保留。本次留存只读统计与旧 UNKNOWN 归档读接口已上线。数据清理仍停留在 dry-run，实际处理需另行授权。

## 已知问题与限制

1. **lihe Claude 登录**。此前未登录会话曾占用名额。已上线原生认证错误判定及容量存活核对，lihe 登录后的收发与文件引用仍待验收。NUC 的 Claude 审批及取消已通过。
2. **OpenCode 本机环境**：数据库结构与已装 1.15.5 不匹配（`session_message.seq NOT NULL`），发送被原生拒绝；需升级 OpenCode 或修复数据库，并把 `opencode serve` 改为独立服务（当前未运行）。
3. **新开的隔离 Devin 窗口不被识别为可创建窗口**（`native_creation_window_missing_or_ambiguous`），疑为工作区信任确认未处理。
4. **Cursor Steer**：入队再提升路径已有离线回归，待实机确认。
5. **Codex VS Code 侧栏 WebView**：窗口内发送和控制没有实机证据。
6. **已知不支持**：Claude Goal 暂停/恢复、undo/rewind；OpenCode 压缩完成没有可关联的原生回执。
7. **小问题**：MCP 速度档只接受原生取值 `default`，不认界面名称 "Standard"。

## 需要用户决定

- rong 是否运行正式 3939，以及是否需要升级。
- 代码主线：以 `repair/v566` 为主线并推送，还是另行合并到 `xrdiao/remote-agent` 的 `feature/ra-peer-tasks`；正式目录何时改为直接检出该分支。
- 收藏/会话库投影已回到 v563 语义（不按设备过滤），其他已配对设备能看到私有会话的收藏标记（无标题和内容）。是否接受。

## 下一步

1. 在正确的原生窗口核对 Devin 需审批续写和 Cursor 续写。Devin 先确认输入框状态，再做新的隔离复测。
2. 在 lihe 登录 Claude 后补测收发和 @ 文件。
3. 用已配对的浏览器对整理后版本跑 PWA 与 Fusion 入口验收（停止、重新打开恢复、各软件发送/排队/审批/设置、Fusion 主控 + Worker 闭环）。
4. 处理 OpenCode 本机环境后补测 OpenCode。

历史：[v566 修复与上线记录](docs/repair/v566-review.md) · [驱动整理进度](docs/refactor/native-driver-progress.md) · [本轮修复前交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [Native Backend 之前](docs/history/HANDOFF-before-native-backend-20261202.md) · [长期规则](AGENTS.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
