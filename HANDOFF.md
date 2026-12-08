# Remote Agent 当前交接

## 四机正式运行

冻结产品提交 `35d742e475c7f5068de27cc000808c37d1701e3a`，产品指纹 `65b3f99343b05d725215d56a284625b0740bb235b9398b66d3fe6dc4cb79f0f7`。四机正式运行同一冻结提交。

| 主机 | 运行提交 | Node / Rust PID | 稳定性 |
| --- | --- | --- | --- |
| lihe | `35d742e4` | 1436192 / 1436217 | `NRestarts=0`，WAL/FULL/1000 ms |
| NUC | `35d742e4` | 1941776 / 1941799 | `NRestarts=0`，WAL/FULL/1000 ms |
| sysu | `35d742e4` | 24840 / 24863 | `NRestarts=0`，WAL/FULL/1000 ms |
| Windows DXR | `35d742e4` | 25928 / 60496 | 3939、PWA v604 HTTP 200，PID 复核稳定，继承 stdio |

- Linux 新二进制 `~/.local/share/remote-agent/bin/ra-core-35d742e4`，SHA-256 `cf95361d4458a7ec7d12953193474f12cfbd3f6761f19d2527e2ecf24b3115fa`。Windows 新二进制 `%LOCALAPPDATA%\RemoteAgent\bin\ra-core-35d742e4.exe`，SHA-256 `04cca9182bbc53564de0b635961a1e8a6360ed215f0244b7af19fdab78de9e79`。
- 正式证据在 Linux 各机的 `~/atest/ra-agent-workspace/core-final-35d742e4/`，Windows 切换回执和日志位于 `D:\jupyter\remote-agent\.runtime\core-final-35d742e4-parts`。NUC config、两个 netguard 与 launcher 哈希前后 4/4 一致。四机历史行逐条摘要一致，既有 UNKNOWN 可读。
- NUC Haiku Task `72ed2837-0e88-4528-80c2-e8bdcd0e86cc` 完成并归档。Windows Codex Task `5a3b6032-e213-4b1f-8308-f54c036e25e6` 完成、原键重放一致，原生历史一个用户消息，会话已归档。Windows 首次确认发现配对文件的原始摘要变化并自动回退。复切逐条核验全部身份和密钥字段，连接时间 lastSeen 单独处理。
- lihe 签名 PWA v604 与 Fusion 已通过。Fusion 原生轮次 `01a25630-627a-7d22-adcc-0001a7974e35` 含唯一用户消息、同轮回复和原生完成。MCP Codex Task `f608bbce-c2a2-4848-9794-97d93edccf76` 完成并原键重放。测试会话已归档，临时配对已撤销。
- 四机同版本后，lihe 与 NUC、sysu 两组双向签名直控和四向原键重放通过。NUC→lihe 正式 Operation 为 `f9c84832-0f85-4df2-95fe-c760e3f129cd`。

## 代码与门禁

- `616d1b9c` 退役 JS 写状态机与旧 Fusion 投影双写，保留一次性兼容导入、Node Driver Host 及同源 PWA/MCP。
- `881c6a24` 将驱动清单、装配和生命周期接入目录。Rust 从 Node 获取启用驱动及路由。PWA 使用同源目录并保留已安装软件的历史显示元数据。部分 PWA 和桌面注入仍有软件专属协议投影，见[驱动接入](docs/refactor/adding-an-app.md)。
- `35d742e4` 的静态门禁、Cargo 2 项、全量回归 682 项、Rust 契约 162 项均通过。Unix socket／继承 stdio 比较 148 项、0 差异。无 Git 常规和 Linux Lite 发行包启动，以及 Windows x64 PE 交叉构建与 Windows 原生契约 157 通过、4 项按平台跳过，均已验真。

## 归档与回退

- 双内核标签 `core-unify-dual-20261208-8477ff1d`、分支 `archive/core-unify-dual-20261208-8477ff1d`。恢复 bundle 位于 lihe 的 `~/atest/ra-agent-workspace/core-unify-git-archive-8477ff1d/dual-core.bundle`。
- 三台 Linux 的物理快照位于各自 `~/atest/ra-agent-workspace/core-unify-archive-8477ff1d/`。按 [回退顺序](docs/refactor/core-unify.md#回退顺序)校验源码、二进制、SQLite 与服务单元，再选择回退版本。
- 回退至单内核 `ae4ab280` 时沿用现场账本。Linux 先核对在途状态并用独立单元停止对应服务，备份现场账本，将本次 `zzz-core-retire-35d742e4.conf` 移出有效 drop-in 目录，lihe 的正式 Git 工作树切回 `ae4ab280`，执行 `daemon-reload` 并启动验证。NUC 和 sysu 的上一版源码目录由原 drop-in 恢复。
- Windows 先核对当前 3939 进程与在途状态，再由独立宿主停止新 Node。用原 Node 在 `%LOCALAPPDATA%\RemoteAgent\core-retire-ae4ab280\source` 启动 `server/daemon.mjs`，将 `RA_RUST_CORE_BIN` 指向 `%LOCALAPPDATA%\RemoteAgent\bin\ra-core-ae4ab280.exe`。验证 3939、继承 stdio、历史任务和现有配对。
- 只有回退至双内核归档 `8477ff1d` 时才按 [Fusion 兼容投影步骤](docs/refactor/core-unify.md#回退顺序)重建旧表。普通回退继续使用现场 SQLite。

[历史交接快照](docs/history/HANDOFF-before-rust-only-20261208.md)保留双内核阶段记录。
