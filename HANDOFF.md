# Remote Agent 当前交接

## 版本与位置（2026-12-03）

| 位置 | 内容 | 产品指纹 |
| --- | --- | --- |
| 正式 3939（lihe，`remote-agent.service`） | v566，运行目录 `~/adxr_ws/src/remote-agent`（基于 `8a6cd8f` 的未提交工作树，只通过补丁修改），PID 277528 | `87193345…` |
| 分支 `repair/v566`，工作树 `~/atest/ra-repair` | 已上线源码 = `60f1576`，之后只有文档提交 | `87193345…` |
| 功能基准 `baseline/v538`，工作树 `~/atest/ra-v538` | lihe 正式 v538 | `b8f30d26…` |
| rong、NUC | 是否各自运行 3939 及其版本未核实（不在本机 MCP 设备列表中） | — |

上线记录：2026-12-02 22:39 由 v565（`8d0e9203…`）切到 v566（`4b40e34f…`）；23:35 增量更新到 `60f1576`（`87193345…`）。补丁、回滚补丁和切换前备份在 `~/atest/ra-v566-delivery/`，切换脚本与日志在 `~/tmp/cl/switch-v566*.{sh,log}`。逐项记录见 `docs/repair/v566-review.md`。

## 验证现状

- 离线：`npm run test:regression` 203 通过、0 失败；`node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell` 全过。
- 正式环境实机已通过：HTTP/MCP 基本读写；Codex 后台新建→发送→完成，默认 approve_for_me 与显式 ask 均原生确认；VS Code 侧栏会话可发现；Cursor 显式 ask 回退 native_default；Cursor 运行中 `when=queue` 追加只发送一次并沿原 ID 完成；Devin 显式 ask、不传模型可新建并完成；OpenCode 原生明确失败时记 FAILED 并保留原生错误；UNKNOWN 台账跨重启不变。
- 实机未覆盖：PWA 端（停止、重新打开恢复、Devin 能力回退、Claude @ 文件）；Claude 在正式环境的任务收发；Codex 桌面端与后台同时持有同一会话时的发送；C2 回合进行中断线重连；Cursor `when=now` 插话（入队再提升路径）；Fusion 主控 + Worker 闭环；Devin/Cursor 读不到模型时的 `model_unconfirmed` 路径（仅离线覆盖）。

## 当前任务：软件接入整理

v566 的统一骨架（definitions/registry/任务适配器契约）已在，但原生交互仍散落各处：驱动外软件专属分支 698 处/74 个文件（v538 为 703/61），同一动作按入口重复实现（OpenCode 发送 4 份；Cursor/Devin 的 PWA 与 MCP 两条注入路径），修复只落在单一入口。方案见 [`docs/refactor/native-driver-plan.md`](docs/refactor/native-driver-plan.md)：每个软件一个驱动，入口只调用驱动，分 0–5 阶段迁移，每阶段离线回归 + 上线 + 实机验收。进度记在 `docs/refactor/native-driver-progress.md`（阶段 0 创建）。

## 已知问题与限制

1. **OpenCode 本机环境**：数据库结构与已装 1.15.5 不匹配（`session_message.seq NOT NULL`），所有发送被原生拒绝；需升级 OpenCode 或修复其数据库。`opencode serve` 目前以 setsid 临时运行，应改为独立服务。
2. **新开的隔离 Devin 窗口不被识别为可创建窗口**（`native_creation_window_missing_or_ambiguous`），疑为工作区信任确认未处理。
3. **Cursor Steer**：入队再提升为插话的路径没有夹具，也没有实机通过。
4. **Codex VS Code 侧栏 WebView**：窗口内发送和控制没有实机证据（会话发现已通过）。
5. **已知不支持**：Claude Goal 暂停/恢复、undo/rewind（原生无接口）；OpenCode 压缩完成没有可关联的原生回执。
6. **小问题**：MCP 速度档只接受原生取值 `default`，不认界面名称 "Standard"。

## 需要用户决定

- rong、NUC 是否也运行正式 3939，是否需要升级到 v566。
- 代码主线：以 `repair/v566` 为主线并推送，还是另行合并到 `xrdiao/remote-agent` 的 `feature/ra-peer-tasks`；正式目录何时改为直接检出该分支。
- 收藏/会话库投影已回到 v563 语义（不按设备过滤），其他已配对设备能看到私有会话的收藏标记（无标题和内容）。是否接受。

## 下一步

1. 按方案执行阶段 0（调用清单、`arch` 指标、驱动契约、各入口回归补齐）。prompt 见方案第 6 节。
2. 阶段 0 期间可并行补上面"实机未覆盖"中与整理无关的项（PWA、Claude、Fusion），作为迁移前的行为基线。
3. 处理 OpenCode 本机环境，之后补测 OpenCode 发送。

历史：[v566 修复与上线记录](docs/repair/v566-review.md) · [本轮修复前交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [Native Backend 之前](docs/history/HANDOFF-before-native-backend-20261202.md) · [长期规则](AGENTS.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
