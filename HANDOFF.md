# Remote Agent 当前交接

## 第一档历史链路清理候选

候选分支为 `refactor/slim-architecture`，基线为 `e70a9f42`。Cursor 和 Devin 只通过 ACP 提供会话，Codex 通过 App Server，Claude 通过 Agent SDK，OpenCode 通过其 API，Antigravity 保留 ACP 与独立桌面传输。旧 ChatGPT 私有桥接已退役，标准 MCP v3 保持现有入口。新数据库初始化由 Rust 完成，已迁移的 SQLite 历史任务和 UNKNOWN 记录继续使用原有读取路径。本轮验证使用候选目录下的隔离环境，正式版本沿用下表。

## 三台 Linux 正式运行

| 主机 | 产品提交 | Node / Rust PID | 运行状态 |
| --- | --- | --- | --- |
| lihe | `d8dbbe1d` | 1629355 / 1629375 | PWA v605，`NRestarts=0`，WAL/FULL/1000 ms |
| NUC | `d8dbbe1d` | 1955336 / 1955359 | PWA v605，`NRestarts=0`，WAL/FULL/1000 ms，四项保护摘要一致 |
| sysu | `d8dbbe1d` | 29636 / 29667 | PWA v605，`NRestarts=0`，WAL/FULL/1000 ms |
| Windows DXR | `35d742e4` | 本轮未查 | 沿用上次上线版本，待单独统一升级 |

冻结产品 `d8dbbe1dd9b322b46e1e65d54ec25ab6ea2164ba` 的产品指纹为 `32fcc47c31d108a9647103e1dd926f330aa9449e17302f5bca67a2bc4eaafd65`。三台 Linux 的同提交二进制均安装到 `~/.local/share/remote-agent/bin/ra-core-d8dbbe1d`，SHA-256 为 `b0fe4b884b8186fcf686bf7b7e4ed0b94d3d02f1466fafc0bb9c204471cf4a5a`。

三台 Linux 的当前运行源码和切换证据都在各自的 `~/atest/ra-agent-workspace/core-ux-d8dbbe1d/`。 lihe 的原正式工作树还有两处既存的未提交文档修改，本轮通过独立工作树部署并保留原目录。lihe 的 Relay PATH 加入 RA 目录内经核对的 Rust 工具链，Cargo 1.100.1。sysu 在原机器人项目安装进程结束后切换。

切换前后逐行摘要核对通过。保留原任务行数 lihe 598、NUC 135、sysu 2，同时保留既有操作回执及请求键。三机原 UNKNOWN 任务分别为 22、2、1 条，原 UNKNOWN 操作分别为 32、13、1 条，载荷摘要均匹配。NUC 配对表在客户端重连后仅更新一条 lastSeen，用原时间戳重算的整文件摘要与切换前一致，见 NUC 的 pairing-metadata-proof.json。lihe 有一条上轮测试的 ACKNOWLEDGED 记录。其原生线程包含同一请求的回复且已空闲，保留原状态和原载荷。三台正式确认回执见各自目录的 `confirmed-hello.json`、`confirmed-ledger.json`、`switch.rc`。

## RA 架构瘦身候选

候选分支 refactor/slim-architecture，起点 d6248a3a，备份标签 core-unify-before-slim-20261209-d6248a3a。ACP 和驱动消费层提交 8517e61e，MCP 动作声明和旧调度清理提交 f06fb9d0，PWA v606 为后续独立提交。运行时源码净减 260 行，减半及各阶段规模目标未达成。验证和发布边界见 [候选报告](docs/refactor/slim-architecture.md)，原始回执位于候选树 _shots/slim-architecture。

## 本轮变更与验收

- `9e3a0087` 优化 MCP 搜索、局部编辑、节点名称、短命令 PATH 和超时反馈。采用精确唯一文本替换的 `patch_file`，复用 SHA-256 版本检查和稳定写入回执。
- `d8dbbe1d` 将软件专属展示资料、原生注入片段、平台路径和绑定钩子收口到驱动。扩展后的边界规则在同一基线扫描下命中 232 → 0，保留两处签名 Fusion Peer Worker 的兼容身份检查。六个驱动逐一物理移除及零驱动的隔离 Relay、页面注入、静态检查和 Chrome 页面加载均通过。
- 精确产品提交通过全部静态检查、685 项回归、162 项契约、2 项 Cargo 测试和 148 项 IPC 对比（0 差异）。同提交无 Git 常规与 Linux Lite 发行包均启动成功。离线 Windows x64 PE 制品存于 lihe 开发树的 `_shots/core-ux-1419914c/release-d8dbbe1d/ra-core.exe`，SHA-256 为 `023f8882117f9daf7668a98c5c2577a6f79f2e76ac418bebd5e1bc610d4cb232`。
- lihe ↔ NUC、lihe ↔ sysu 四个方向签名直连、命令原键重放及可读主机名通过。NUC 的签名 `patch_file` 回执 `01942cb5-40ea-4f0b-9fae-50ec046f44d2` 覆盖大文件读回、原键重放及过期哈希。lihe 直连 Node v22.23.3 和 Cargo 1.100.1，NUC Node v22.23.5，默认 15000 ms 及显式 120 ms 的超时回执均正确。
- 三台正式 PWA v605 页面返回成功。相同产品的隔离签名浏览器完成配对、会话目录和 Fusion 工作台新建／读回。lihe 正式 MCP Codex 任务 `ecf70a76-5715-4b16-8b14-59cad5cf4b56` 返回预期结果，原请求重放后原生历史仍只有一条用户消息。该测试会话已归档。

## 本轮回退

在目标机通过独立 systemd 用户单元操作。保留现场 SQLite，移出本轮 `zzzz-core-ux-d8dbbe1d.conf`，重载并启动先前的服务配置。三台的上一版都为 `35d742e4`。先核对是否有在途工作，再验证健康、PWA 版本、核心提交以及现场配对。各机切换目录包含原单元及 SQLite 备份。

## 双内核历史归档

- 双内核标签 `core-unify-dual-20261208-8477ff1d`、分支 `archive/core-unify-dual-20261208-8477ff1d`。恢复 bundle 位于 lihe 的 `~/atest/ra-agent-workspace/core-unify-git-archive-8477ff1d/dual-core.bundle`。
- 三台 Linux 的物理快照位于各自 `~/atest/ra-agent-workspace/core-unify-archive-8477ff1d/`。按 [回退顺序](docs/refactor/core-unify.md#回退顺序)校验源码、二进制、SQLite 与服务单元，再选择回退版本。
- 回退至单内核 `ae4ab280` 时沿用现场账本。Linux 先核对在途状态并用独立单元停止对应服务，备份现场账本，将本次 `zzz-core-retire-35d742e4.conf` 移出有效 drop-in 目录，lihe 的正式 Git 工作树切回 `ae4ab280`，执行 `daemon-reload` 并启动验证。NUC 和 sysu 的上一版源码目录由原 drop-in 恢复。
- Windows 先核对当前 3939 进程与在途状态，再由独立宿主停止新 Node。用原 Node 在 `%LOCALAPPDATA%\RemoteAgent\core-retire-ae4ab280\source` 启动 `server/daemon.mjs`，将 `RA_RUST_CORE_BIN` 指向 `%LOCALAPPDATA%\RemoteAgent\bin\ra-core-ae4ab280.exe`。验证 3939、继承 stdio、历史任务和现有配对。
- 只有回退至双内核归档 `8477ff1d` 时才按 [Fusion 兼容投影步骤](docs/refactor/core-unify.md#回退顺序)重建旧表。普通回退继续使用现场 SQLite。

[历史交接快照](docs/history/HANDOFF-before-rust-only-20261208.md)保留双内核阶段记录。
