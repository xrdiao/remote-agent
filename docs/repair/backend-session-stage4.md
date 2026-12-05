# 阶段 4 · 本地会话与页面注入收口

候选分支 `refactor/backend-session-stage1` 从 `7e701fff` 继续，前端版本为 v582。正式工作区另有 v591 开发状态。

## 行为和兼容边界

- 编辑器历史中的 Remote-SSH 项目和窗口从本机目录忽略。旧请求携带远端项目时明确提示切换到目标机器的 Remote Agent。Fusion 使用本机可访问项目，Hub 上的目标机器负责自己的本地操作。
- Codex 的会话目录、历史、提交、插话、队列、审批、提问、取消、设置、改名、归档和额度均经 App Server。原生 writer 冲突按原 ID 返回，保留提交边界和迟到回执核对。手机设置提供原生指令读写及读回确认。扩展 CDP 只尝试刷新侧栏最近会话目录。
- 旧 IDE 终端注入移除。原生 RA 终端仍由 `terminal-service.mjs` 提供。旧终端文件中的本地 Quick Open 文件行读取仍有 Cursor 和 Devin 调用，移到页面控件模块。对应的桌面会话观察、审批与回执保持原有入口。
- Window Fusion provider 和专属注入入口在前三阶段已删除。阶段 4 清除剩下的窗口观察和项目选择分支。Devin 的 `DEVIN_COMPOSER_SRC` 与 `devinNativePromptMatches` 仍由桌面发送和精确回执消费。Cursor 和 Devin 的 `legacyDesktopCallback` 仍由 RA MCP 事件和任务适配器消费。
- 会话绑定使用 `nativeProject` 表示项目，释放后端连接经驱动 `detach`。Codex 旧窗口设置连接和地址字段已移除。前端删除旧窗口专属设置交互与排期参数。
- 离线新增原生指令读回、Remote-SSH 忽略、本地目录仍可见、页面 bundle 真实初始化等用例。已有回归继续核对 Fusion 后台、任务迟到回执、原生审批/取消、本地文件和桌面读取。

## 验证

- `npm run test:regression` 全量离线回归 491 通过、0 失败。
- 源码指纹 `a4a1b98ea3ea9482aaa511d705257711dd2e1482452bed557a0c8caa8512639a`
- QA 指纹 `637d5eb146853cebf0fe9c6bb06d6acd13125ac606f3831aebe9f373f92907b0`
- 静态检查覆盖 syntax、imports、page-exports、protocol、app-shell、arch 与 app-globals。架构基线未提高，页面 helper 清单与实际 131 个导出一致。
- 浏览器验收脚本同步到 App Server 指令、目录与归档读回，清除旧桌面 writer 验收分支。阶段内只执行离线夹具。

## 逐文件改动

| 状态 | 文件 |
| --- | --- |
| 修改 | `app/index.html` |
| 修改 | `app/js/command-transport.js` |
| 修改 | `app/js/core.js` |
| 修改 | `app/js/history.js` |
| 修改 | `app/js/latency.js` |
| 修改 | `app/js/notify.js` |
| 修改 | `app/js/sheets.js` |
| 修改 | `app/sw.js` |
| 修改 | `docs/refactor/external-contracts.md` |
| 修改 | `docs/refactor/native-call-matrix.md` |
| 修改 | `docs/refactor/native-driver-progress.md` |
| 新增 | `docs/repair/backend-session-stage4.md` |
| 删除 | `lib/codex-input.mjs` |
| 修改 | `lib/files.mjs` |
| 修改 | `scripts/browser-tests/COVERAGE.md` |
| 修改 | `scripts/browser-tests/blocks/composer.mjs` |
| 修改 | `scripts/browser-tests/blocks/models-extra.mjs` |
| 修改 | `scripts/browser-tests/blocks/overview.mjs` |
| 修改 | `scripts/browser-tests/blocks/sessions.mjs` |
| 修改 | `scripts/browser-tests/official.mjs` |
| 修改 | `scripts/page-exports.json` |
| 修改 | `server/agent/chat.mjs` |
| 修改 | `server/agent/control.mjs` |
| 修改 | `server/agent/files.mjs` |
| 修改 | `server/agent/menus.mjs` |
| 修改 | `server/agent/projects.mjs` |
| 修改 | `server/agent/updates.mjs` |
| 修改 | `server/agents/definitions.mjs` |
| 修改 | `server/apps/capabilities/window-actions.mjs` |
| 修改 | `server/chat-images.mjs` |
| 修改 | `server/drivers/codex/driver.mjs` |
| 修改 | `server/drivers/codex/operations.mjs` |
| 修改 | `server/drivers/codex/overview.mjs` |
| 修改 | `server/drivers/codex/task/adapter.mjs` |
| 修改 | `server/drivers/codex/task/environment.mjs` |
| 修改 | `server/drivers/codex/task/task-native.mjs` |
| 修改 | `server/drivers/codex/task/task-signals.mjs` |
| 修改 | `server/drivers/codex/task/task-transport.mjs` |
| 修改 | `server/drivers/codex/ui/account-usage.mjs` |
| 新增 | `server/drivers/codex/ui/config-settings.mjs` |
| 修改 | `server/drivers/codex/ui/index.mjs` |
| 修改 | `server/drivers/codex/ui/model-settings.mjs` |
| 删除 | `server/drivers/codex/ui/settings-owner.mjs` |
| 新增 | `server/drivers/codex/window/catalog.mjs` |
| 修改 | `server/drivers/codex/window/discovery.mjs` |
| 删除 | `server/drivers/codex/window/page/chat-codex-dispatch.js` |
| 删除 | `server/drivers/codex/window/page/chat-codex-history.js` |
| 删除 | `server/drivers/codex/window/page/chat-codex-status.js` |
| 删除 | `server/drivers/codex/window/page/codex.js` |
| 删除 | `server/drivers/codex/window/page/compatibility.js` |
| 删除 | `server/drivers/codex/window/page/model-settings.js` |
| 删除 | `server/drivers/codex/window/page/session-actions.js` |
| 删除 | `server/drivers/codex/window/page/settings.js` |
| 删除 | `server/drivers/codex/window/source.mjs` |
| 修改 | `server/drivers/cursor/page/agents.js` |
| 修改 | `server/drivers/cursor/page/chat-cursor-times.js` |
| 修改 | `server/drivers/cursor/page/menus.js` |
| 修改 | `server/drivers/cursor/page/session-actions.js` |
| 新增 | `server/drivers/cursor/page/turn-receipt.js` |
| 修改 | `server/drivers/cursor/task-native.mjs` |
| 修改 | `server/drivers/devin/page/chat-devin-transcript.js` |
| 修改 | `server/drivers/devin/page/devin.js` |
| 修改 | `server/drivers/devin/page/menus.js` |
| 修改 | `server/drivers/devin/page/session-actions.js` |
| 修改 | `server/drivers/devin/task-native.mjs` |
| 修改 | `server/drivers/devin/ui.mjs` |
| 修改 | `server/drivers/opencode/ui.mjs` |
| 修改 | `server/drivers/shared/acp-window-ui.mjs` |
| 修改 | `server/drivers/shared/desktop-task-runtime.mjs` |
| 修改 | `server/drivers/shared/page/agents.js` |
| 修改 | `server/drivers/shared/page/chat-extract.js` |
| 修改 | `server/drivers/shared/page/chat-items.js` |
| 修改 | `server/drivers/shared/page/chat-native-items.js` |
| 修改 | `server/drivers/shared/page/common.js` |
| 修改 | `server/drivers/shared/page/compatibility.js` |
| 修改 | `server/drivers/shared/page/composer.js` |
| 修改 | `server/drivers/shared/page/menus.js` |
| 修改 | `server/drivers/shared/page/session-actions.js` |
| 修改 | `server/drivers/shared/page/settings.js` |
| 修改 | `server/drivers/shared/window-discovery.mjs` |
| 修改 | `server/fusion/owner.mjs` |
| 修改 | `server/fusion/presenter.mjs` |
| 修改 | `server/index.mjs` |
| 修改 | `server/integrations/chatgpt/session.mjs` |
| 修改 | `server/integrations/ra-mcp/native-apps.mjs` |
| 修改 | `server/integrations/ra-mcp/task-adapter.d.mts` |
| 修改 | `server/integrations/ra-mcp/tasks.mjs` |
| 修改 | `server/latency.mjs` |
| 修改 | `server/native-windows.mjs` |
| 修改 | `server/overview-actions.mjs` |
| 修改 | `server/overview.mjs` |
| 修改 | `server/page/build.mjs` |
| 修改 | `server/page/controls.js` |
| 修改 | `server/page/exports.js` |
| 删除 | `server/page/terminal-dump.js` |
| 删除 | `server/page/terminal.js` |
| 修改 | `server/project-windows.mjs` |
| 修改 | `server/routes.mjs` |
| 修改 | `server/session.mjs` |
| 修改 | `server/session/binding.mjs` |
| 修改 | `server/session/navigation.mjs` |
| 修改 | `server/session/subscriptions.mjs` |
| 修改 | `server/task-timing.mjs` |
| 修改 | `server/terminal-service.mjs` |
| 修改 | `server/windows.mjs` |
| 修改 | `server/ws/scheduler.mjs` |
| 修改 | `test/regression/account-display.test.mjs` |
| 修改 | `test/regression/backend-binding.test.mjs` |
| 修改 | `test/regression/codex-contract.test.mjs` |
| 修改 | `test/regression/codex-directory.test.mjs` |
| 修改 | `test/regression/codex-driver.test.mjs` |
| 删除 | `test/regression/composer-binding.test.mjs` |
| 修改 | `test/regression/cursor-compact.test.mjs` |
| 修改 | `test/regression/cursor-page.test.mjs` |
| 修改 | `test/regression/devin-acp-stage2.test.mjs` |
| 修改 | `test/regression/devin-compact.test.mjs` |
| 修改 | `test/regression/driver-compatibility.test.mjs` |
| 修改 | `test/regression/fusion-provider.test.mjs` |
| 修改 | `test/regression/native-context.test.mjs` |
| 修改 | `test/regression/opencode-compat.test.mjs` |
| 修改 | `test/regression/read-and-errors.test.mjs` |
