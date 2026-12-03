# Remote Agent 当前交接

## 版本与分支（2026-12-03）

| 位置 | 内容 | 产品指纹 |
| --- | --- | --- |
| 正式 3939（lihe/rong/NUC） | v566（22:39 由 v565 切换；23:35 更新到 repair/v566 `60f1576`，增量补丁与回滚见 `~/atest/ra-v566-delivery/`），lihe 运行目录 `~/adxr_ws/src/remote-agent`（未提交），PID 277528 | `87193345…` |
| 分支 `repair/v566`，工作树 `~/atest/ra-repair` | 已上线的 v566 源码（含 v566-review A/B/C 及实机修复） | `87193345…` |

`repair/v566` 的提交历史就是现状：`f59f531` v563 基线 → `82e5353` 正式 v565 → `ee3a534` step3-final 候选 → 测试与 v566。以后每个修复一个提交，补丁和指纹从 Git 生成，不再在 `_shots/` 里叠候选副本。部署补丁与回滚补丁在 `~/atest/ra-v566-delivery/`。

## 验证现状

- `npm run test:regression`：149 通过，0 失败，3 TODO。来自 `_shots/` 各轮的最新夹具，统一在隔离 HOME 下跑，见 `test/regression/README.md`。
- `node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell` 全过。
- 实机端到端（配对浏览器、官方客户端、Fusion 闭环）在 v566 上**均未执行**。v563 C01–C17 的逐项定级仍是下一步。

## 功能修复原则与进度（2026-12-03）

参考基线 `baseline/v538`（lihe 正式 v538，指纹 `b8f30d26…`，工作树 `~/atest/ra-v538`）。保留现在的统一架构和现有功能（含 Claude、MCP），只修坏掉的行为；新校验与 v538 冲突时以 v538 行为为准。不要私有会话。Claude 保留并与其他软件功能对齐。

已修：Codex 续写恢复 v538 语义（只核对会话 ID 与项目，并行写入由 App Server 拒绝）、多窗口持有时优先所选窗口、后台发送不再因桌面连接拒绝、改名/归档/Goal/模型去掉所有者二次拒绝、未列出的会话可按 ID 打开；概览显示上次状态并可经任何桌面窗口预览；Devin 停止/排队在缺能力表时回退 v538、队列操作不再因回执慢报错；PWA 重新打开恢复上次视图；OpenCode 目录未加载时不再拒绝打开；Fusion 模型族匹配；Claude 增加 @ 文件引用。每项一个提交，`git log baseline/v538..repair/v566`。

未审完：前端概览/Fusion 工作台界面、Cursor/Devin 注入脚本的非任务路径、Claude 剩余对齐项。

## 已知缺口（按优先级）

1. **Cursor Steer**：适配器用“入队再提升为 steer”（Cursor `promoting_to_steer`），这条路径没有夹具也没有实机通过；旧的直接 steer 夹具记为 TODO。rong Cursor 3.22.12 公开 Steer 实机仍是 BLOCKED。
2. **Codex VS Code 窗口**：CDP 找不到 Codex 侧栏 WebView，窗口内发送、追加、控制没有实机证据。`server/windows.mjs` 与 v563 一致，需按扩展当前版本实机诊断。
3. **Codex 断线后在途回合重新附着**：只有冷对账证据。
4. **NUC Claude PWA**：图片附件、模型/审批菜单、历史图片与工具、概览、重命名/斜杠/文件已在源码恢复（离线 12+5 通过），需 NUC 实机。Claude undo/rewind 未接；Goal 暂停/恢复、Fast 开启未证。
5. **Fusion** 主控 + Worker 真实闭环待验。

## 需要用户决定

- 收藏/会话库投影已回到 v563 语义（不按设备过滤），其他已配对设备能看到私有会话的收藏标记（无标题和内容）。是否接受。
- AGENTS 写“默认在 rong 开发、lihe 未经授权不改”，实际主仓与本轮修复都在 lihe。以哪台为主。
- v566 上线方式：先 NUC Claude 冒烟再三机切换，或等上面 1–3 有实机结果。

## 下一步

1. 在 v566 上用配对浏览器跑 `npm run qa:browser`，按 C01–C17 记录源码/夹具/原生直连/端到端四级。
2. 实机诊断 Cursor 提升式 Steer 与 Codex 侧栏 WebView，各补一份离线夹具后修复。
3. 上线按 AGENTS“正式中继操作归属”执行，回滚用 `v566-to-v565-rollback.patch`。

历史：[本轮修复前交接](docs/history/HANDOFF-repair-rounds-20261202.md) · [Native Backend 之前](docs/history/HANDOFF-before-native-backend-20261202.md) · [长期规则](AGENTS.md) · [v563 验收基准](docs/baselines/codex-v563-operation-reference.md)
