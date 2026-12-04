# Remote Agent 当前交接

## 版本与位置（2026-12-04 UTC）

| 位置 | 内容 | 产品指纹 |
| --- | --- | --- |
| 正式 3939（lihe，`remote-agent.service`） | `54a2cf4f`（v568），补丁模式，正式目录 `~/adxr_ws/src/remote-agent`，PID 2847256。2026-12-04 04:13:24 UTC 确认保留 | `f58b6028…` |
| NUC 3939（仅 Claude 验收） | `54a2cf4f`（v568），工作树 `~/atest/ra-v566-nuc`，systemd 用户单元 `ra-nuc-relay-v566`，PID 625931。2026-12-04 04:08:58 UTC 确认保留 | `f58b6028…` |
| 分支 `repair/v566`，工作树 `~/atest/ra-repair` | v568 产品提交 `54a2cf4f`。其后的 `aa1f07c9` 为部署工具修正 | `f58b6028…`（已运行产品） |
| 功能基准 `baseline/v538`，工作树 `~/atest/ra-v538` | lihe 正式 v538 功能基准 | `b8f30d26…` |
| rong | 是否运行 3939 未核实 | — |

两台确认日志的目标指纹均为 `f58b60281402896994d8b51e672b8dbd1cde3b5db9b61a52b8756fb4780ca6f0`。服务 active、NRestarts=0。确认日志分别位于 lihe `~/.agent-remote/deploy/release-zfeNCW/switch.log` 和 NUC `~/.agent-remote/deploy/release-OZGUBe/switch.log`。原始回执在 lihe `~/atest/ra-v566-delivery/54a2cf4f-accept-receipts.json`。见[驱动整理进度](docs/refactor/native-driver-progress.md)。

## 验证现状

- 本地 v568 离线回归 368 通过、0 失败；syntax、imports、page-exports、protocol、app-shell、arch 全过。arch 基线：发送/取消/审批/设置每软件各 1 份实现；驱动外专属分支 5 处（白名单）；入口直接导入 42，驱动内额外原生调用点 44。详见 [驱动整理进度](docs/refactor/native-driver-progress.md)。
- 正式环境实机（整理后版本，MCP 入口）已通过：Codex 后台新建→完成且默认 approve_for_me 原生确认；Cursor 新建（显式 ask → native_default）→完成、同会话长任务 + `when=queue` 追加在空闲后发送并完成；Devin 新建（显式 ask → native_default）→完成。v566 阶段已通过的项目（VS Code 侧栏会话发现、OpenCode 原生失败判 FAILED、UNKNOWN 台账跨重启不变）未在整理后重测。
- PWA 与 Fusion 的覆盖与待测项见进度文档。本轮仍待实机核对：Claude 收发、@ 文件与 Fusion（仅 NUC）；OpenCode 发送（本机数据库问题，服务当前未运行）；Codex 桌面端与后台同时持有同一会话；C2 回合进行中断线重连；Cursor `when=now` 插话；`model_unconfirmed` 路径。

## 当前任务

v568 两台已确认保留。实机通过 Codex 显式排队、Codex/Cursor 普通续写、NUC Claude 审批后按原任务取消及双机容量核对。Codex 无独立 Git 根的 MCP 取消和 Cursor 纯图片原生终态通过，PWA 场景仍待测。Codex 自动排队和 Devin 新窗口预检失败。lihe 冒烟 Codex 线程已归档。四个软件的 PWA 冷重开、两台 Fusion 及 Cursor 提问卡恢复未取得闭环回执。复测未更改两台运行版本。

## 已知问题与限制

1. **Claude 只在 NUC 验收**。v568 的前台 Bash 审批与原生取消通过。PWA 冷重开、@ 文件和 Fusion 主控闭环待补测。
2. **OpenCode 本机环境**：数据库结构与已装 1.15.5 不匹配（`session_message.seq NOT NULL`），发送被原生拒绝；需升级 OpenCode 或修复数据库，并把 `opencode serve` 改为独立服务（当前未运行）。
3. **Devin 新隔离窗口预检失败**（`native_creation_window_missing_or_ambiguous`）。项目归属已验证，驱动从 `agentStartupState` 读取空转录触发 `length` TypeError。需审批续写、停止、插话和草稿保留尚未实测。
4. **Cursor**。原生 AskQuestion 样本未留待答状态，切回卡片待测。两条 QA 线程只公开 rename/delete，未归档，隔离窗口已关闭。Steer 入队再提升已有离线回归。
5. **Codex VS Code 侧栏 WebView**：窗口内发送和控制没有实机证据。
6. **已知不支持**：Claude Goal 暂停/恢复、undo/rewind；OpenCode 压缩完成没有可关联的原生回执。
7. **Codex MCP 自动排队**。同项目运行中提交 `when=queue` 仍报 `no_reusable_session/tuple_unconfirmed`。显式指定原任务可排队完成。
8. MCP 速度档只接受原生取值 `default`，不认界面名称 "Standard"。

## 需要用户决定

- rong 是否运行正式 3939，以及是否需要升级。
- 代码主线：以 `repair/v566` 为主线并推送，还是另行合并到 `xrdiao/remote-agent` 的 `feature/ra-peer-tasks`；正式目录何时改为直接检出该分支。
- 收藏/会话库投影已回到 v563 语义（不按设备过滤），其他已配对设备能看到私有会话的收藏标记（无标题和内容）。是否接受。

## 下一步

1. 按 v568 复测原 ID 定位 Codex 自动排队和 Devin 空窗口预检，再用隔离项目复测 Devin 需审批续写、停止、插话与草稿保留。
2. 有独立签名测试浏览器后补测 PWA 冷重开、Codex 跨入口取消、Cursor 提问卡与纯图片，并重跑 lihe Codex 后台和 NUC Claude 的 Fusion 闭环。
3. 处理 OpenCode 本机环境后补测。Claude 验收只在 NUC。

历史：[v566 修复与上线记录](docs/repair/v566-review.md) · [驱动整理进度](docs/refactor/native-driver-progress.md) · [本轮修复前交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [Native Backend 之前](docs/history/HANDOFF-before-native-backend-20261202.md) · [长期规则](AGENTS.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
