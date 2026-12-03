# v566 不合理项清单（2026-12-03）

原则：保留当前统一架构（Registry / Task Adapter / 原生后端）和现有功能（含 Claude）。网页/桌面使用路径以 v538 行为为准（`baseline/v538`，工作树 `~/atest/ra-v538`），新校验与 v538 冲突时以 v538 为准。MCP 以最新功能集为准，但去掉过度保守的拦截。不要私有会话。保留：会话 ID/项目核对、不重复发送。

## 已在 repair/v566 修复（保留，勿回退）
5bf52f8 Codex 续写/所有者/概览；71bd734 Devin 停止排队回退、PWA 重启恢复；b2c3756 Fusion 模型族；75b5bbe Claude @文件；6b12162 OpenCode 打开、Devin 队列回执。

## A 网页使用：保护过多 / 与 v538 不符（待修）
A1 概览状态：`app/js/overview.js` ovRecsOf 把无缓存状态的会话标为“状态待确认”，Codex notLoaded 单独归“运行状态未加载”组。v538：dormant 且无缓存 → 空闲。改回 v538；notLoaded 归空闲（可加小字提示），去掉独立分组。

A2 Codex `server/codex/state.mjs` remember()：`if (!this.canWrite(thread.id)) return;` 导致没有 RA writer 的会话不记标题和最近消息。核对 v538，恢复对可读会话的元数据记录。

A3 Devin @文件（`server/apps/devin.mjs`）：候选不唯一即报“候选已变化”；v538 按标签回退匹配。恢复回退。IDE 搜索范围不一致时全量拒绝（checkDevinFileReferenceScope），改为只拒绝确认不在会话项目内的文件。

A4 任务占用：`server/session/task-ownership.mjs` assertNativeSessionUnclaimedByTask 由 v538 的 `{ exact: true }` 变成任意关联，导致 Fusion/Claude 队列被已结束或 UNKNOWN 任务占住。恢复 exact，UNKNOWN 不占用。

A5 Codex 立即追加：没有 RA writer 时直接拒绝（state.send `when==='now'`）。先按 v538 尝试续写取得 writer，由原生决定。

## B MCP：过度保守（待修）
B1 `server/agent/dispatch-capacity.mjs`：任一占用来源读取失败 → available=0，该软件所有自动派发停止。改为失败来源最多占 1 个席位并记录，不清零。

B2 新任务审批初始化（`initializeNewTaskApproval` 及 cursor/devin/opencode 适配器）：本机原生默认是 full access、approvals never 或基线读不到时直接 blocked，MCP 无法创建任务。未显式要求模式时沿用原生默认并报告 actual；只有显式请求的模式无法满足时才拒绝。

B3 UNKNOWN 只能人工对账：回执慢的路径（Cursor steer、native_submission_receipt_unverifiable、Devin 队列）大量落 UNKNOWN。增加有限时长的后台对账：按原 task/thread/message ID 读原生历史，取得证据即结算；仍禁止重发。

B4 Cursor/Devin 忙时不能 submit_task（task_busy_submission_receipt_unavailable_use_send_message，tracked 且 when≠idle 直接 unsupported）。提供 RA 等待空闲后提交（同 Claude raQueue）或用原生队列回执。

B5 native_window_context_changed（28 处）：只读操作遇到窗口切换直接失败。只读路径重新定位同一会话并重试一次；写入路径保持不变。

B6 Claude（`server/claude/state.mjs`）：设置了 CLAUDE_CODE_RESUME_INTERRUPTED_TURN 就拒绝所有已有会话续发；`agents --json` 失败/超时（owner unknown）当作忙。只在确认有其他 writer 时拒绝，unknown 回退到 legacy PID 检查。

B7 OpenCode 任务跟踪下拒绝上下文压缩命令；Codex MCP 冷恢复要求会话已 loaded 且 active。评估并放宽到按原 ID 可证即可。

## C 功能未对齐 / 未验证
C1 Codex VS Code 窗口：CDP 找不到 Codex 侧栏 WebView（`server/windows.mjs` 与 v563 一致），按当前扩展版本实机诊断。
C2 Codex 断线后在途回合重新附着：v563 有、v565 删除，按 v563 恢复。
C3 Cursor steer（入队再提升）无夹具无实机；`test/regression/cursor-compact.test.mjs` 3 项 TODO 改写为提升协议。
C4 Claude 与 Codex 对齐：Goal 暂停/恢复、Fast 开启的原生回执。
C5 私有会话：清除剩余按设备过滤的代码（MCP 概览、会话库、Claude），只保留手机控制工具的权限限制。

## 完成条件
每项一个提交（引用条目号）；`npm run test:regression` 与 `node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell` 通过；因行为有意改变而更新的断言必须在断言旁注释；为 A/B 每项至少新增一个回归用例；不碰正式 3939，不 push。最后在本文件末尾记录每项的提交、改动文件、测试和仍未解决的问题。
