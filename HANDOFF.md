# Remote Agent 当前交接

## 版本与位置（2026-12-04 UTC）

| 位置 | 内容 | 产品指纹 |
| --- | --- | --- |
| 正式 3939（lihe，`remote-agent.service`） | `43f43229`（v569），补丁模式，PID 3214526，2026-12-04 06:26:46 UTC 确认保留 | `3d1e9151…` |
| NUC 3939（仅 Claude 验收） | `43f43229`（v569），`~/atest/ra-v566-nuc`，`ra-nuc-relay-v566`，PID 681136，2026-12-04 06:25:27 UTC 确认保留 | `3d1e9151…` |
| 分支 `repair/v566`，工作树 `~/atest/ra-repair` | v570 本地候选，包含 v569 缺陷修复、RA MCP pull 和 agy 接入 | `e32fe232…` |
| 功能基准 `baseline/v538`，工作树 `~/atest/ra-v538` | lihe 正式 v538 功能基准 | `b8f30d26…` |
| rong | 是否运行 3939 未核实 | — |

两台确认指纹均为 `3d1e9151cbe88f95636c528f71b61fdfd05c74a6510f1d67feb450034a804568`，状态 active、NRestarts=0。确认日志为 lihe `~/.agent-remote/deploy/release-Msa2Ig/switch.log` 和 NUC `~/.agent-remote/deploy/release-ZLqkrX/switch.log`。原始回执为 lihe `~/atest/ra-v566-delivery/v569-accept-receipts.json`。见 [v569 双机复测](docs/refactor/native-driver-progress.md#v569-双机上线与复测)。

## 验证现状

- v569 离线回归 377 通过、0 失败，六项 check 全通过。
- v569 实机通过 Codex 自动排队、续写、跨入口取消、lihe Codex Fusion 单子任务验收；Cursor 提问卡恢复和作答、续写；Devin 草稿保护、下一轮追加回执；NUC Claude 60 秒前台 Bash 审批后取消。lihe 三款软件和 NUC Claude 的 PWA 冷重开通过。
- v569 验收收尾两台五软件容量均为 0。lihe 因 Devin 新增两个 UNKNOWN，NUC 无新增。外层 RA MCP 连接器使用旧动作枚举，通过已部署只读实现补证。
- 本地候选软件为 Codex、Cursor、Devin、Claude、OpenCode 和 Antigravity CLI。agy 已通过 NUC 实测权限、取消、续写、排队和 MCP 注入。见 [agy 接入调研](docs/refactor/agy-integration.md)。

## 当前问题与候选状态

1. **NUC Claude Fusion**。v569 SDK 回环 MCP 返回 ECONNREFUSED。本地候选改用 SDK 控制流注入工作台工具，实机复核待安排。Claude 只在 NUC 验收。
2. **Devin**。v569 留下的新建首发、项目绑定、控件就绪、停止及持有轮次终态问题已本地修复，等待定向实机复核。
3. **Cursor 纯图片**。v569 已有原生 ACK，正常完成验收被模型工具耗时打断。本地候选更新了验收用例，需复核正常完成。Cursor 原生只公开 rename/delete。
4. **OpenCode**。服务未运行，本轮 BLOCKED。数据库环境和已知能力限制见进度文档。
5. Codex VS Code 侧栏写控制、Claude @ 文件、Claude Goal 暂停/恢复与 undo/rewind、OpenCode 压缩完成关联仍按既有待测或不支持状态记录。
6. **Antigravity CLI**。仅 NUC 安装。原生文本回放无消息 ID，实测图片未回放，项目文件回放为链接。已接入 Fusion Main 的会话级 stdio MCP，正式 PWA 与 Fusion 主、子任务闭环留待 Prompt 3。

## 需要用户决定

- rong 是否运行正式 3939，以及是否需要升级。
- 代码主线：以 `repair/v566` 为主线并推送，还是另行合并到 `xrdiao/remote-agent` 的 `feature/ra-peer-tasks`；正式目录何时改为直接检出该分支。
- 收藏/会话库投影已回到 v563 语义（不按设备过滤），其他已配对设备能看到私有会话的收藏标记（无标题和内容）。是否接受。

## 下一步

1. 后续获准上线时，在 NUC 配置 `RA_AGY_BIN` 为系统用户的包装器绝对路径，验收 PWA 和 Fusion 主控、Worker 闭环。
2. 后续获准实机复核时，覆盖本地候选中的 NUC Claude Fusion、Devin、Cursor 纯图和连接器新动作。OpenCode 环境就绪后补测。

历史：[v566 修复与上线记录](docs/repair/v566-review.md) · [驱动整理进度](docs/refactor/native-driver-progress.md) · [本轮修复前交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [Native Backend 之前](docs/history/HANDOFF-before-native-backend-20261202.md) · [长期规则](AGENTS.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
