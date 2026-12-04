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

v568 双机保持运行。Chrome 恢复后，四款软件的 PWA 冷重开和 Codex 跨入口取消已补测通过。Codex MCP 自动排队、两台 Fusion 最小闭环、Cursor 提问卡切回及 PWA 纯图片仍失败。Devin 获准在现有窗口操作隔离线程后，MCP 锚点仍因 Editor 根与线程 cwd 不一致而失败。原生单次审批、草稿保护和停原轮次通过。MCP 插话实际只投递一次至下一轮，原操作回执仍 UNKNOWN。两台容量归零，任务账本没有新增 UNKNOWN。原始回执已补入同一个证据文件。

## 已知问题与限制

1. **Claude 只在 NUC 验收**。v568 的前台 Bash 审批与原生取消、PWA 冷重开通过。Fusion 主控首屏打开成功，首次发送被明确拒绝，提示「Fusion 主会话的原生工具尚未就绪」。@ 文件待测。
2. **OpenCode 本机环境**：数据库结构与已装 1.15.5 不匹配（`session_message.seq NOT NULL`），发送被原生拒绝；需升级 OpenCode 或修复数据库，并把 `opencode serve` 改为独立服务（当前未运行）。
3. **Devin MCP 派发与回执**。获准补测后，锚点在派发预检报 `native_project_context_mismatch`，任务级审批续写仍缺有效锚点。原生单次批准和原轮次停止已验证。直发曾在 `send_control_disabled` 时拒绝。插话在下一轮完成，但回执仍 `UNKNOWN/native_immediate_send_unconfirmed_still_queued`。旧的新隔离窗口问题仍见进度文档。
4. **Cursor PWA**。真实问题卡在切到 B 再回 A 后仍不恢复。纯图片上传后已有候选原生消息，图片数量核对失败，原发送回执待确认。保留未能归档的 QA 线程。Steer 入队再提升已有离线回归。
5. **Codex VS Code 侧栏 WebView**：窗口内发送和控制没有实机证据。
6. **已知不支持**：Claude Goal 暂停/恢复、undo/rewind；OpenCode 压缩完成没有可关联的原生回执。
7. **Codex MCP 自动排队**。同项目运行中提交 `when=queue` 仍报 `no_reusable_session/tuple_unconfirmed`。显式指定原任务可排队完成。
8. **lihe Codex 后台 Fusion**。原生写工具停在 MCP 批准，单次批准可登记工作项。后续计划和派发处理后仍无子任务登记或回调，QA 工作台已停止。
9. MCP 速度档只接受原生取值 `default`，不认界面名称 "Standard"。

## 需要用户决定

- rong 是否运行正式 3939，以及是否需要升级。
- 代码主线：以 `repair/v566` 为主线并推送，还是另行合并到 `xrdiao/remote-agent` 的 `feature/ra-peer-tasks`；正式目录何时改为直接检出该分支。
- 收藏/会话库投影已回到 v563 语义（不按设备过滤），其他已配对设备能看到私有会话的收藏标记（无标题和内容）。是否接受。

## 下一步

1. 沿 v568 原操作定位 Codex 自动排队、两台 Fusion 闭环和 Cursor 提问卡、纯图片回执，证据见进度文档。
2. 沿原操作核对 Devin 派发的 Editor 根约束、发送门禁和插话队列投递回执，并补测任务级审批续写及取消终态。
3. 处理 OpenCode 本机环境后补测。Claude 验收只在 NUC。

历史：[v566 修复与上线记录](docs/repair/v566-review.md) · [驱动整理进度](docs/refactor/native-driver-progress.md) · [本轮修复前交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [Native Backend 之前](docs/history/HANDOFF-before-native-backend-20261202.md) · [长期规则](AGENTS.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
