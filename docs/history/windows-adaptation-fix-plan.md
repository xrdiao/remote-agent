# Remote Agent Windows 适配问题清单与无侵入修复方案

- **测试设备**：`DXR`（`computer_id: f11ccaa10a97a947`，`device_id: 275979ee`）
- **仓库根目录**：`D:\jupyter\remote-agent`
- **日期**：2026-11-26
- **核心前提**：所有修复严格隔离 Windows 与 Linux 平台分支，**不得破坏 Ubuntu（Linux）端现有适配、性能与安全门禁**。

## 一、不破坏 Ubuntu（Linux）适配的硬性原则

1. **平台逻辑严格隔离**：所有 Windows 专有行为必须收口在 `IS_WIN` / `process.platform === 'win32'` 分支，或独立放在 `lib/platform/windows.mjs`、`server/integrations/ra-mcp/platform/windows.mjs`、`server/terminal/windows.mjs` 中。Linux 对应实现（`lib/platform/posix.mjs`、`server/terminal/posix.mjs`、`fs.linkSync`/`fs.renameSync`、`O_NOFOLLOW`、`editorRoots(..., 'devin')`）保持原样不改。
2. **安全边界不降级**：不放宽跨项目上下文隔离（`native_project_context_mismatch`），不放宽符号链接/目录越界防护，不修改 `scripts/page-exports.json` 导出契约，不破坏 OAuth 与配对语义。
3. **公共层仅做等价增强**：公共代码只修双端本应一致的口径缺陷（如 `list_agents` 与 `list_app_capabilities` 统一数据源、结构化错误码映射），不引入任何改变 Ubuntu 现有行为的逻辑。
4. **交付纪律**：不自动 `git commit` / `git push`；修改前保留回滚手段，修改后跑通静态检查与单测再重启验证。

## 二、当前 Windows 实测总览

| 模块 | 当前状态 | 实测现象 |
| :--- | :--- | :--- |
| 设备与 Codex（桌面 + 13 条后台） | PASS | `list_devices`、`read_session`、`read_session_setting(model)`、`read_session_queue`、`list_session_actions` 均正常 |
| Devin | PARTIAL | `read_session`、`list_session_actions` 正常；`read_session_setting(model)` 与 `read_session_queue` 均报 `operation_failed`；`can_create_session: false` |
| Cursor | FAIL | `list_agents` 报 `ready: true`，但 `list_app_capabilities` 显示 13 条会话全在 `limited`（`native_window_not_ready`），`list_sessions` 全标 `dormant: true`，`read_session` 报 `session_not_found_or_remote` |
| 文件与终端列表 | PASS（有兼容隐患） | 正斜杠相对路径 `list_files` / `read_file`、`list_terminals`、`list_tasks` 正常；反斜杠相对路径会被 `relative_path_required` 拒绝 |
| OpenCode | BLOCKED | `native_api_unavailable`（本机未启动） |

## 三、问题清单与逐项修复方案

### P0-1：Cursor 在 Windows 下 13 条会话全为不可用，且 `list_agents` 与能力列表自相矛盾

**实测现象**
- `list_agents` 返回 `{"app":"cursor","ready":true}`。
- `list_app_capabilities` 返回 `cursor.native = false`、`sessions: []`，全部 13 条会话落在 `limited`（`sendable: false, reason: "native_window_not_ready"`），`actions.send` 为 `send_adapter_unavailable`，`actions.cancel` 为 `native_cancel_adapter_unavailable`。
- `list_sessions` 中全部 Cursor 会话为 `dormant: true`，拿其中 `cursor:D9AF8FAAE23FA3FF2F6B017FD17E4E8A` / `63883b72-7459-434b-a295-1934010be970` 调用 `read_session` 直接报 `session_not_found_or_remote`。

**代码位置与根因**
1. `server/integrations/ra-mcp/tools.mjs` 的 `list_agents` 分支调用的是旧 `overviewSnapshot(device.id)`（不带实时 `cursorWindows` 校验），而 `list_sessions` 与 `list_app_capabilities` 调用的是 `mcpOverviewSnapshot(device.id)`，导致两个只读接口对 Cursor 的就绪状态自相矛盾。
2. `server/overview.mjs` 的 `mcpOverviewSnapshot` 在 Windows 窗口 `cursor:D9AF8FAA...` 上将所有会话的 `cursorControlReady` 判为 `false`。需现场核对 `editorRoots(source.cdp, 'cursor')` 与 `nativeSessionInfo('cursor', '', 'list')` 的原始返回值：排查是窗口当前未打开目标项目目录，还是 Windows 路径格式（盘符大小写、`/D:/...` URI 前缀、反斜杠）导致 `samePath` / `workspaceConfirmed` 判定失败。

**修复方案**
1. 将 `tools.mjs` 的 `list_agents` 改为调用 `await mcpOverviewSnapshot(device.id)`，与 `list_sessions` / `list_app_capabilities` 保持单一真相源。
2. 在 Windows 上实测 `editorRoots(source.cdp, 'cursor')` 与 `nativeSessionInfo('cursor', '', 'list')` 输出；若为 Windows 路径解析/比对问题，仅在 `lib/platform/windows.mjs` 的 `windowsFilePath` 或 Cursor Windows 路径规范化处修复。

**Ubuntu 零影响说明**
- `list_agents` 切到 `mcpOverviewSnapshot` 在 Ubuntu 上同样消除状态撕裂，且复用已验收的 Cursor 实时投影逻辑；路径修复仅落在 Windows 平台模块。

**验收标准**
- `list_agents` 与 `list_app_capabilities` 对 Cursor 的就绪状态完全一致。
- Windows 打开有效 Cursor 项目窗口时，匹配该项目的会话 `dormant: false`、`sendable: true`，`read_session` / `read_session_setting` / `read_session_queue` 全部通过；不匹配项目的会话仍保持 `dormant: true` 并正确拒绝跨项目访问。

---

### P0-2：Devin 在 Windows 下 `read_session_setting(model)` / `read_session_queue` 报 `operation_failed`，且 `can_create_session: false`

**实测现象**
- `list_app_capabilities` 显示 Devin 有 7 个 `sendable: true` 会话，且 `capabilities.model: true, queue: true`，但 `can_create_session: false`（`create_session_adapter_unavailable`）。
- 对 `devin:682244215580CE8127393107B73CD576` / `acp/devin-cli/abiding-marmot` 调用 `read_session` 与 `list_session_actions` 成功，但调用 `read_session_setting(kind="model")` 和 `read_session_queue` 均返回 `{"error":"operation_failed"}`。

**代码位置与根因**
1. `server/apps/devin.mjs` 的 `openAgent(..., { reuseWindow: true })` 在 Devin 窗口未处于 `editor` 视图时抛出中文报错 `'请先把已绑定的 Devin 窗口切到 Editor，再打开 Fusion 主会话'`；该错误未注册在 `server/integrations/ra-mcp/errors.mjs` 的白名单 `codes` 中，被 `publicErrorCode()` 吞成模糊的 `operation_failed`。
2. `server/apps/devin.mjs` 的 `devinWindowRoots()` 已经做了 `IS_WIN ? 'code' : 'devin'` 适配，但以下 3 处仍硬编码传 `'devin'`：
   - `server/integrations/ra-mcp/native-apps.mjs` 的 `windowState()`（决定 `creationWindows()` 和 `can_create_session`）；
   - `server/apps/devin.mjs` 的 `adapter.currentRoots()`；
   - `server/apps/devin.mjs` 的 `methods.ensureDevinIde()`。
   这导致 Windows 下读不到正确的 Devin Editor roots，`creationWindows('devin', ...)` 判空。

**修复方案**
1. 抽取统一平台辅助函数（例如 `devinEditorApp = () => (IS_WIN ? 'code' : 'devin')`），替换 `native-apps.mjs` 的 `windowState()` 与 `devin.mjs` 的 `currentRoots()`、`ensureDevinIde()`、`devinWindowRoots()` 中的硬编码 `'devin'`。
2. 在 `devin.mjs` 的 `openAgent(..., { reuseWindow: true })` 遇到非 Editor 视图时抛出明确结构化错误码（如 `devin_editor_surface_required`），并加入 `server/integrations/ra-mcp/errors.mjs` 白名单，不再吞成 `operation_failed`。
3. 实测 Windows Devin 处于 Editor 视图时调用 `read_session_setting(kind="model")` 与 `read_session_queue`，确认无其他未映射异常；若有则一并定位修复。

**Ubuntu 零影响说明**
- Ubuntu 上 `IS_WIN === false`，`devinEditorApp()` 恒返回 `'devin'`，与现有行为完全一致；新增错误码仅为更清晰的可观测性。

**验收标准**
- Windows Devin 在 Editor 视图下 `can_create_session: true`，`read_session_setting(kind="model")` 与 `read_session_queue` 返回正常数据。
- Windows Devin 在非 Editor（Agent）视图下明确返回 `devin_editor_surface_required` 而非 `operation_failed`。

---

### P0-3：Windows 路径比较未统一盘符大小写与斜杠（`\` vs `/`）

**实测现象**
- `list_devices` 返回 `root: "D:\\jupyter\\remote-agent"`。
- `list_sessions` 与 `list_app_capabilities` 返回 `workspace: "D:/jupyter/remote-agent"`。

**代码位置与根因**
1. `server/integrations/ra-mcp/native-apps.mjs` 的 `sameProject(workspace, project)`：
   - 只对 `workspace` 调用 `fs.realpathSync`，不对 `project` 调用；
   - 未做 Windows 盘符大小写和斜杠归一化；传入 `D:/jupyter/remote-agent` 或 `d:\jupyter\remote-agent` 时 `fs.realpathSync(workspace) === project` 直接返回 `false`，引发 `task_project_mismatch`。
2. `server/integrations/ra-mcp/native-task-adapter.mjs` 的 `samePath(a, b)`：
   - 直接用 `fs.realpathSync(a) === fs.realpathSync(b)`，未处理 Windows 盘符大小写差异。
3. `server/integrations/ra-mcp/tasks.mjs` 的 `startTask` / `cancelTask` / `approveTask`：
   - 用 `projectRoot(row.project) !== row.project` 做严格字符串比较，盘符格式或大小写变化时会误报 `task_project_changed`。

**修复方案**
- 抽取统一的 `sameRealPath(a, b)` 工具函数并在 `native-apps.mjs`、`native-task-adapter.mjs`、`tasks.mjs` 中复用：
  - 先严格校验 `a`、`b` 非空（保持空路径返回 `false` 的安全语义）；
  - 两端都执行 `fs.realpathSync`（确保路径真实存在并展开符号链接）；
  - 当 `IS_WIN` 为 `true` 时，使用 `lib/platform.mjs` 的 `samePath()`（或 `pathKey()`）做大小写不敏感与斜杠统一比较；
  - 当 `IS_WIN` 为 `false`（Linux/Ubuntu）时，保持精确字节比较 `realA === realB`。

**Ubuntu 零影响说明**
- Linux 分支与原逻辑逐字节等价，不放宽空路径或符号链接校验。

**验收标准**
- Windows 下传入 `D:\jupyter\remote-agent`、`D:/jupyter/remote-agent`、`d:\jupyter\remote-agent` 均能一致通过项目匹配；越界路径和空路径仍严格拒绝。

---

### P1-1：MCP 操作日志与任务账本持久化在 Windows 未走原子替换

**代码位置与根因**
- `server/integrations/ra-mcp/tools.mjs` 的 `persist(id, obj, create)`（写 `ra-mcp-operations/*.json`）与 `server/integrations/ra-mcp/tasks.mjs` 的 `save(row, create)`（写 `ra-mcp-tasks-v1/*.json`）直接调用 POSIX 风格的 `fs.linkSync(tmp, target)` / `fs.renameSync(tmp, target)`。
- 项目已有 `server/integrations/ra-mcp/platform/windows.mjs` 的 `publishWindowsMcpFile`（基于 `MoveFileExW`），但未接入这两处持久化。在 Windows 杀毒软件扫描或并发读取瞬间，`renameSync` 覆盖目标极易触发 `EPERM`/`EBUSY`，导致已执行的操作或任务状态落入 `UNKNOWN`（`operation_receipt_unconfirmed`）。

**修复方案**
- 仅在 `process.platform === 'win32'` 分支下，让 `persist()` 与 `save()` 使用 Windows 原子发布器（复用 `publishWindowsMcpFile`，或使用带有限次 `EPERM`/`EBUSY` 短退避重试的 Windows 专用发布函数，且确保 `create === true` 时绝不覆盖已有文件）。
- Linux 分支保持原 `fs.linkSync` / `fs.renameSync` 一行不动。

**Ubuntu 零影响说明**
- 仅在 `win32` 生效，Ubuntu 完全不经过该分支。

**验收标准**
- 单元测试覆盖 Windows 并发读写与 `create=true` 防覆盖语义；Linux 逻辑保持原样。

---

### P1-2：Windows 终端退出清理直接访问 `node-pty` 内部私有字段

**代码位置与根因**
- `server/terminal/windows.mjs` 在 `child.onExit` 中直接调用 `child._agent.inSocket.destroy()` 与 `child._agent._conoutSocketWorker.dispose()`，未做空值与异常防护；一旦 `node-pty` 异常退出或版本变更，容易抛出未捕获异常。

**修复方案**
- 仅修改 `server/terminal/windows.mjs`：对 `child?._agent?.inSocket?.destroy?.()` 与 `child?._agent?._conoutSocketWorker?.dispose?.()` 加可选链和 `try/catch` 保护。
- 保持 Git Bash 检测与明确报错提示（不静默降级到未适配的 PowerShell/cmd）。

**Ubuntu 零影响说明**
- Ubuntu 加载的是 `server/terminal/posix.mjs`，完全不加载 `server/terminal/windows.mjs`。

**验收标准**
- Windows 终端创建、输入、读取、关闭与异常退出均不抛出未捕获异常。

---

### P1-3：Windows 文件接口拒绝反斜杠相对路径，且 NTFS 符号链接/Junction 校验需兜底

**代码位置与根因**
- `server/integrations/chatgpt/local-files.mjs` 的 `resolve()` 会用 `relative_path_required` 拒绝任何包含 `\` 的相对路径（例如 `server\index.mjs`）。
- `readBytes()` 使用的 `O_NOFOLLOW | O_NONBLOCK` 在 Windows 上无效，需确保 `lstatSync` + `realpathSync` 能够完整拦截 NTFS 符号链接与目录联接（Junction）。

**修复方案**
- 仅在 `server/integrations/ra-mcp/platform/windows.mjs` 的 `windowsMcpPath(input)` 中：
  1. 先严格拒绝绝对路径、含盘符 `:`、UNC `\\` 开头、保留设备名、空段、`..` 及非法尾字符（空格/点）；
  2. 再将合法相对路径中的 `\` 归一化为 `/` 传给 `local-files.mjs`。
- 确认 `local-files.mjs` 在 `IS_WIN` 下对解析后的最终路径仍通过 `inside(root, realpath)` 防护，拦截任何指向 `root` 之外的 NTFS Junction。

**Ubuntu 零影响说明**
- `tools.mjs` 仅在 `process.platform === 'win32'` 时调用 `windowsMcpPath`，Linux 路径完全不变。

**验收标准**
- Windows 下 `list_files("server\\apps")`、`read_file("server\\config.mjs")` 正常通过；`D:\...`、`\\server\share`、`..\outside`、设备保留名与越界 Junction 仍严格拒绝。

---

### P2：明确边界（本轮不改）

- `server/integrations/chatgpt/auth.mjs` 的 `loadPolicy()`（`linux_bridge_only`）：属于旧版 Linux Unix Socket 桥接，已被新 RA-MCP 取代，无需移植到 Windows。
- `server/integrations/ra-mcp/workspace.mjs` 在配置了 `workspaceRoot` 时过滤空工作区会话：属于既定目录边界策略，不默认放宽。
- `OpenCode` 当前在 Windows 未启动（`native_api_unavailable`）：保持 `BLOCKED`。

## 四、实施顺序与双端验收门禁

1. **按顺序实施**：`P0-1` → `P0-2` → `P0-3` → `P1-1` → `P1-2` → `P1-3`。
2. **离线检查与单测**：
   - 补齐覆盖上述 6 项的单元测试（包含显式断言 Linux 路径逻辑未被改动的用例）；
   - 运行 `npm run check`、`git diff --check`，核对 `scripts/page-exports.json` SHA 不变。
3. **Windows 正式服务实测（端口 `3939`）**：
   - 安全重启 Windows `3939`（不破坏已有 OAuth 与配对，不中断无关运行任务）；
   - 实测 `list_agents`、`list_app_capabilities`、`list_sessions`、Codex（桌面+后台）、Devin（Editor 视图下的 `read_session` / `read_session_setting` / `read_session_queue` / `can_create_session` + 非 Editor 视图错误码）、Cursor（有效项目正例 + 错配反例）、`list_files` / `read_file`（含反斜杠相对路径及非法路径拒绝）。
4. **同步回 Ubuntu 后的回归保障**：
   - 在 Ubuntu 跑 `npm run check`、核对 `scripts/page-exports.json` SHA，并抽测原 Phase 1–4 关键回归用例，确认零退化。
