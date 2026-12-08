# Core 统一

当前交付采用单 Rust 内核，由 Node 宿主提供 3939 HTTP/WS、OAuth、MCP v3、同源 PWA 和原生 Driver Host。现场运行版本、归档地址与证据见 [当前交接](../../HANDOFF.md)。

## 写入和兼容

- Rust 独占任务、Operation、原请求键、派发、审批、取消、席位、事件、Fusion 文档和工作区授权的持续写入。Node 通过 Core RPC 持有授权上下文并转发原生请求、回传原生证据。
- 新数据目录由 Rust 在现有单写者锁内用原表结构初始化。现有数据库直接校验应用标识与版本。旧 JSON 导入器保留在归档 `core-unify-dual-20261208-8477ff1d`。Node 通过 RPC 请求写入，并仅在维护入口以 `readOnly: true` 查询 Core SQLite。Hub 和诊断 SQLite 使用独立库。
- Fusion 首次从 `fusion_runs` 导入 `documents`，运行中只写新文档集合。老任务、旧回执、原请求键和 UNKNOWN 可继续读取与核验。
- Linux/macOS 使用私有 Unix socket，Windows 使用子进程继承的 stdio。启动时比较 Rust 和源码提交，发行包还检查随包清单及二进制摘要。SQLite 为 WAL、FULL、1000 ms busy timeout。

## 退役与验证

`616d1b9c` 移除 JS Task／Operation 写内核。该提交含此前待合并的候选改动，共 99 文件、增加 2,415 行、删除 12,338 行（Git 默认识别重命名）。将重启、跨机传输、历史回执和分页夹具切换到 Rust，清理 9 个旧写者测试文件。该提交的 Linux 回归 680 PASS、Rust 契约 162 PASS。

`881c6a24` 以目录清单向 Node、Rust 和 PWA 发布驱动能力。回归 682 PASS，继承 stdio 和 Unix socket 差分为 0。驱动接入、启用和现有兼容边界见 [驱动接入](adding-an-app.md)。

现行验证入口为 `npm run check`、`cargo test --manifest-path crates/ra-core/Cargo.toml`、`npm run test:regression`、`npm run test:contract`、`node test/contract/differential.mjs`。Node 夹具使用与候选提交匹配的 release 二进制和隔离 HOME。Cargo 包含 SQLite 事务中途 SIGKILL 回滚。冻结源码在干净 Git 工作树执行 `scripts/deploy/build-rust-release.sh /绝对路径/ra-release.tgz`，发行环境保留清单和匹配的二进制。

部署阶段原始流水可由本地 Git 提交 `8ad57e60` 的本文以及 [历史交接](../history/HANDOFF-before-rust-only-20261208.md) 查阅。

## 回退顺序

1. 在目标机确认用户服务名、实际工作目录和 DropInPaths。进入 `~/atest/ra-agent-workspace/core-unify-archive-8477ff1d/` 运行 `sha256sum -c SHA256SUMS`。准备原主机的源码目录、`ra-core-8477ff1d` 与 `systemd/` 快照。
2. 核查在途任务和原生进程，通过独立的 systemd 用户单元运行切换。记录当前工作树、二进制及 drop-in，并在当前服务停止后保留现场账本一致性备份。
3. 从退役版本回到 `8477ff1d` 前，在服务停止且完成现场备份后执行下方 Fusion 投影重建。再将服务工作目录、可执行入口和 Rust 二进制恢复为 `8477ff1d` 对应配置。普通回退继续使用现场 SQLite 及其 WAL，保留现场数据的配对和密钥。NUC 恢复前后对比四项保护配置摘要。
4. 用 `systemctl --user daemon-reload` 重新载入配置并启动相同用户服务。核对 3939、Node 与 Rust PID、版本握手、WAL/FULL/1000 ms 及历史 Task、Operation 和 UNKNOWN 记录。现场账本出现完整性问题时单独保全现场副本，再从已校验的快照恢复。

回退至 `8477ff1d` 时，旧 Rust 会在启动时从 `fusion_runs` 重建工作台投影。以下语句把现场最新工作台投影拷入其旧入口，只作用于 Fusion 兼容表及对应导入标记。执行前验证文件路径与快照完整性，执行后再次运行 `PRAGMA integrity_check`。清理导入标记允许再次升级时导入回退期间产生的更高修订。

```sql
BEGIN EXCLUSIVE;
INSERT INTO fusion_runs (id, payload)
SELECT key, payload FROM documents WHERE collection = 'workbench-v2'
ON CONFLICT(id) DO UPDATE SET payload = excluded.payload
WHERE fusion_runs.payload <> excluded.payload;
DELETE FROM core_metadata WHERE key = 'workbench_documents_imported_v1';
COMMIT;
```
