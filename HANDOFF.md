# Remote Agent 当前交接

## 版本与位置（2026-12-03）

| 位置 | 内容 | 产品指纹 |
| --- | --- | --- |
| 正式 3939（lihe，`remote-agent.service`） | 正式 `b202ee3`（v566），目录 `~/adxr_ws/src/remote-agent`，PID 1259652。07:00:23 PST 确认保留 | `c9d1d388…` |
| 分支 `repair/v566`，工作树 `~/atest/ra-repair` | 产品提交 `b202ee3` 已推送至 `origin/repair/v566`。本地交付记录为后续文档提交 | `c9d1d388…` |
| 功能基准 `baseline/v538`，工作树 `~/atest/ra-v538` | lihe 正式 v538 | `b8f30d26…` |
| NUC 3939（仅 Claude 验收） | 正式 `b202ee3`（v566），工作树 `~/atest/ra-v566-nuc`，systemd 用户单元 `ra-nuc-relay-v566`，PID 485883。07:00:52 PST 确认保留 | `c9d1d388…` |
| rong | 是否运行 3939 未核实 | — |

上线记录见[驱动整理进度](docs/refactor/native-driver-progress.md)。本轮候选补丁、回滚补丁和两台验收回执保存在 `~/atest/ra-v566-delivery/`。HTTP 版本继续使用 v566。

第 0 步复测全部通过。lihe 的 Devin 免审批和需审批续写均确认原生提交并完成，Codex 和 Cursor 续写完成。NUC 的 Claude 原生审批与长工具取消通过。两台容量核查无无主占用，Gemini 配对通道的 `reconcile_task` 已沿原任务 ID 核对结束状态。Codex QA 线程已归档。任务 ID 和回执见[驱动整理进度](docs/refactor/native-driver-progress.md)。

## 验证现状

- 离线：回归 303 通过、0 失败；syntax、imports、page-exports、protocol、app-shell、arch 全过。arch 基线：发送/取消/审批/设置每软件各 1 份实现；驱动外专属分支 5 处（白名单）；入口直接导入 42，驱动内额外原生调用点 44。详见 [驱动整理进度](docs/refactor/native-driver-progress.md)。
- 正式环境实机（整理后版本，MCP 入口）已通过：Codex 后台新建→完成且默认 approve_for_me 原生确认；Cursor 新建（显式 ask → native_default）→完成、同会话长任务 + `when=queue` 追加在空闲后发送并完成；Devin 新建（显式 ask → native_default）→完成。v566 阶段已通过的项目（VS Code 侧栏会话发现、OpenCode 原生失败判 FAILED、UNKNOWN 台账跨重启不变）未在整理后重测。
- 实机未覆盖：PWA 与 Fusion 入口（整理后的全部软件）；Claude 收发（lihe 未登录，见下）；OpenCode 发送（本机数据库问题，服务当前未运行）；Codex 桌面端与后台同时持有同一会话；C2 回合进行中断线重连；Cursor `when=now` 插话；`model_unconfirmed` 路径。

## 当前任务

软件接入整理（[方案](docs/refactor/native-driver-plan.md)）阶段 0–5 已完成并上线。剩余工作是补齐 PWA、Fusion 入口的实机验收，以及 lihe 的 Claude 登录后收发验证。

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

1. 在 lihe 登录 Claude 后补测收发和 @ 文件。
2. 用已配对的浏览器对整理后版本跑 PWA 与 Fusion 入口验收（停止、重新打开恢复、各软件发送/排队/审批/设置、Fusion 主控 + Worker 闭环）。
3. 处理 OpenCode 本机环境后补测 OpenCode。

历史：[v566 修复与上线记录](docs/repair/v566-review.md) · [驱动整理进度](docs/refactor/native-driver-progress.md) · [本轮修复前交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [Native Backend 之前](docs/history/HANDOFF-before-native-backend-20261202.md) · [长期规则](AGENTS.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
