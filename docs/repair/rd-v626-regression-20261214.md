# RD v626 回归修复与切版准备

日期：2026-12-14（北京时间）。工作目录：`/home/lihe/atest/ra-dev`，分支：`dev`。

## 验收结论

本次任务要求的回归验收已完成：原失败九组全部通过；完整回归 **112 个套件、783 PASS / 0 FAIL / 4 项既有 SKIP、0 cancelled，退出码 0**；静态六项、169 项 MCP/Core 契约、Rust Core 22 项和 Rust Hub 5 项均通过。完整回归于 **19:46:45–19:48:45** 执行，测试前后候选源码、测试套件与 Core 二进制指纹一致。

当前是已验证的 dev 工作树候选，尚未提交、推送、打标签、打正式发行包或切换服务。当前候选包括任务开始前已有的未提交改动；本轮保留这些改动，未重写产品生命周期修复。

## 根因与修复

### 1. 正式服务环境污染测试二进制选择

本轮开始时，命令环境继承：

```text
RA_RUST_CORE_BIN=/home/lihe/.local/share/remote-agent/relay/releases/v625-2c41f46e/bin/ra-core
```

旧 runner 优先读取这一变量，即使 `bin/ra-core` 已重新构建，也仍运行正式 v625 的 `2c41f46ece803527173db5be1e411f6fad6d5979`。当前源码 HEAD 和候选构建 commit 均为 `d0596c673b46dee7821399b3060fc6f788167f57`。

已修改：

- `test/regression/run.sh` 与 `test/contract/run.mjs` 默认使用当前 checkout 的 `bin/ra-core`；显式测试覆盖改用 `RA_TEST_RUST_CORE_BIN`，不再把服务运行用的 `RA_RUST_CORE_BIN` 当成测试选择输入。
- 两个入口运行前复用 `expectedRustBuild()` 核对源码 commit 或发行 manifest，再核对二进制实际 commit；不一致立即失败。原有运行时严格校验保持不变。
- regression 将校验后的绝对路径作为 `RA_RUST_CORE_BIN` 传入所有隔离 HOME 和子进程。审查本次九组的 daemon、Linux Lite、Hub、传输与 MCP 夹具，未发现硬编码旧版本路径。
- 入口记录实际二进制路径、build commit 和 SHA-256。契约验收保留宿主旧环境运行，实测自动选择当前 dev 候选。
- 完成一次 `cargo build --release --locked --offline`；增量构建成功，`bin/ra-core` 与当前编译产物 SHA-256 相同。

### 2. 取消后的席位释放

`queue-cancelled-occupancy.test.mjs:93` 通过底层 Rust fixture 直接启动 Core，未经过 JS runtime 的启动指纹检查，所以使用旧 Core 时表现为状态断言失败。

对同一份原测试做了旧/新二进制对照：

| 二进制 | 测试结果 | Claude 取消后的台账 |
|---|---:|---|
| 正式 v625 / `2c41f46e` | 0 PASS / 1 FAIL | `CANCELLED`，但 `native_queued=true`，没有释放依据 |
| 当前 dev / `d0596c67` | 1 PASS / 0 FAIL | `CANCELLED`、`native_queued=false`，原因 `native_queue_cancelled` |

当前工作树已有的 `crates/ra-core/src/main.rs` 修复把队列撤回观察交给 `settle_task_occupancy()`，避免只更新终态而遗留队列占用；相关 driver 观察改动也已存在。本轮确认这些修复已编入当前候选，**没有为让测试通过而再次修改产品或原取消断言**。

SQLite 对照进一步确认：AGY、Claude、Cursor 精确取消均记录释放依据和恰好一次取消事件；错 project、pending、busy、缺队列和错 request 保持未释放状态。手工 settle 的幂等重放、原 operation 和占用列表均由现有测试覆盖。

### 3. 日志保留与防回归

原 runner 每次清空 `test/regression/.out`。现改为每轮创建独立 `.out/run-*`，可用 `RA_REGRESSION_OUT` 指定证据父目录；每轮保留 TAP 和 `core-identity.json`，筛选和并发执行不覆盖旧结果。

扩展 `qa-regression-contract.test.mjs`，以自包含临时发行候选验证：

- 继承旧服务路径时仍使用当前候选，隔离 HOME 与子进程路径一致；
- 默认二进制为符号链接时路径正确；默认 bin 缺失时合法外部显式候选可用；
- 错误构建在 regression 和 contract 入口被拒绝；
- 零匹配筛选仍失败，正常 skip 语义保留，连续三轮日志与历史证据均保留。

对应定向测试 2 PASS / 0 FAIL。同步更新 regression README。

## 测试结果

### 原失败套件复验

| 套件 | 上轮 PASS / FAIL | 本轮 PASS / FAIL |
|---|---:|---:|
| driver-configuration | 0 / 2 | 2 / 0 |
| hub-receipt-lifecycle | 2 / 1 | 21 / 0 |
| kernel-contract | 6 / 1 | 7 / 0 |
| kernel-ownership | 2 / 2 | 4 / 0 |
| kernel-shadow | 1 / 4 | 5 / 0 |
| linux-lite | 0 / 1 | 1 / 0 |
| mcp-agent-transfer | 3 / 1 | 31 / 0 |
| mcp-efficiency | 14 / 3 | 17 / 0 |
| queue-cancelled-occupancy | 0 / 1 | 1 / 0 |
| 合计 | 28 / 16 | **89 / 0** |

原 16 项失败已消除；纠正测试二进制后，九组未再暴露独立未修复缺陷。完整回归通过数由 722 增至 783，是 16 项失败转为通过，另恢复了此前启动失败未进入的 45 个嵌套子测试：Hub receipt 18 个、MCP agent transfer 27 个。前后均为同一组 112 个套件，没有新增套件凑数。

### 完整验收

| 命令或检查 | 结果 |
|---|---|
| `npm run test:regression` | **783 PASS、0 FAIL、4 SKIP、0 cancelled；exit 0** |
| `node scripts/check.mjs --only syntax,imports,protocol,app-shell,app-globals,arch` | 全部通过；exit 0 |
| `npm run test:contract` | **169 PASS、0 FAIL；exit 0** |
| `cargo test --manifest-path crates/ra-core/Cargo.toml --locked --offline -j 2` | **22 PASS、0 FAIL；exit 0** |
| `cargo test --manifest-path crates/ra-hub/Cargo.toml --locked --offline -j 2` | **5 PASS、0 FAIL；exit 0**，doc-tests 0 |
| `git diff --check` | 通过 |

静态检查覆盖 syntax 727 文件、imports 511 模块、protocol 86 种发送和 73 种发出类型，app-shell、app-globals、arch 通过。

四项 SKIP 均来自任务前既有测试配置，本轮没有新增或放宽 skip：

1. `claude-native` 的旧 profile 用例已由 `claude-profile` 替代。
2. `native-context` 的旧外部只读 App Server 模式已移除。
3. `orca-isolation` 的可选 Core 集成项需要 `RA_ISOLATION_TEST_CORE`，默认回归未启用。
4. `windows-patch-acl` 仅在 Windows 运行，本次在 Linux。

这些项目不计为本轮通过的覆盖；既有手机真机、PWA 和外部 Work 唤醒等专项待验状态没有被此次离线回归改写。

## 候选指纹

| 项目 | 指纹 |
|---|---|
| Git HEAD / Core build commit | `d0596c673b46dee7821399b3060fc6f788167f57` |
| Core 二进制 SHA-256 | `a6ff412ea1545094ed3906dd0ff43eed09b6df9eb4a3f28568b2fc003d2108a2` |
| 运行源码内容指纹 `diffSha256` | `dd80ab29820758d24fadcbd8324f3d9d31d2e1263d8aca632575ac64ff2b025e` |
| 脚本内容指纹 `qaSha256` | `9abeb266c462a58e6de62c3938d7aa438442904c94de59d3ad03a160cbecae78` |
| regression suite SHA-256 | `3cdd5190ed0684a0d666cd069ae1f62e7a98ef71189358ba8280119e55a1fc90` |
| contract runner SHA-256 | `6b7f4f698edab62e86855c4a842cf2243b511175d2616d6ea0f1e3c09609bfd6` |

`candidate-before.json` 与 `candidate-after.json` 上述字段完全一致。HEAD 只是底层提交；当前未提交候选应同时用源码内容指纹和二进制 SHA 标识。

## 证据索引

证据根目录：`/home/lihe/atest/ra-dev/_shots/rd-v626-regression-20261214/`。

- `acceptance-summary.json`：机器可读总结果、各套件结果、候选指纹。
- `full.log`、`full.exit`、`full/run-20261214T114645Z-P1YguJiy/*.tap`：完整回归汇总、退出码及全部 TAP。
- `failed-suites/`：原九组逐项复验的完整日志、TAP、退出码及二进制身份。
- `extra-validation/`：MCP/Core 契约、Rust Core/Hub、静态日志及结果 SHA；`static-final.log` 是测试源码最终修订后的六项检查。
- `occupancy/`：旧/新二进制的原测试对照、SQLite 台账快照、`ledger-summary.json`。
- `runner-portability/`：入口及证据保留的防回归测试。
- `baseline/`：接手时 Git 状态、完整 diff、1373 个现存文件的 SHA、上轮汇总和仍存在的 driver TAP。
- `count-comparison.json`：前后同一套件集合与计数差异。
- `candidate-before.json`、`candidate-after.json`：完整回归前后指纹。

接手前旧 runner 已覆盖了上轮大部分逐套件 TAP，无法恢复的历史原件未补造；现存上轮证据已保留。本目录中旧 v625 对照失败、修复过程日志与最终验收分别保存，最终结论以上述完整回归为准。

## 修改边界与切版条件

本轮代码/测试改动仅在 `test/regression/run.sh`、`test/contract/run.mjs`、`test/regression/qa-regression-contract.test.mjs` 和 regression README；另新增本报告并更新 HANDOFF。接手前其他现存文件均按 SHA 核对保留。未提交、推送、打标签或发布；正式服务仍运行既有版本。

本次回归修复没有剩余失败，已具备进入 v626 发布流程的回归条件。实际切版仍需在获准的发布步骤中冻结并提交已验候选，以最终提交重新构建并核对 commit / manifest / 二进制指纹，再沿既有流程完成在途任务保护、正式目录快进及加载核验。提交后 commit 会改变，不能直接沿用本报告 d0596c67 的构建身份作为最终发行身份。

原 HANDOFF 中独立的专项待验事项继续保留，由既有发布范围决定是否为切版门槛；本轮没有扩大为新门槛，也没有把离线通过写成真实软件或手机端验收。
