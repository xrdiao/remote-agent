# 后端重构阶段 2，Devin ACP 主轨

- Devin 新建任务和本地 ACP 会话默认走 `devin:acp`。恢复旧的本地窗口地址时也优先读取 ACP。明确选中的桌面窗口保留原生编辑器操作。ACP 拒绝加载时，只有唯一匹配原线程、项目和当前可写聊天的桌面 renderer 才用于接续。无法核对持有者时保留 `native_session_claimed`。
- Devin Fusion 的主控与 Worker 统一走 ACP。已有本地工作台沿用原生线程 ID，在读取和修改前核对真实项目。主控使用每个绑定独有的本机 MCP 通道，只有 ACP 已确认的同回合、同工具与同参数调用才能进入 Fusion。Worker 的只读隔离需要原生保证，当前 Devin ACP 无可验证的只读沙箱，相关派工明确拒绝。
- Devin 与 Grok 共享 ACP 工作区文件读取、保存、Git 改动列表、文件引用及图片附件。图片取决于原生握手声明，收到提交回执后消费上传项。含附件或文件引用的消息在空闲时发送。无原生额度数据时返回 `missing: true`。
- 移除了旧 Devin Fusion 窗口提供方、主控注入与发送分支。Devin 桌面普通会话仍用原生聊天和精确轮次回执。删除了逐步拼接桌面历史、强制展开思考和命令卡片及相关缓存。桌面 CDP 继续为现有会话提供绑定、查看、发送、审批和停止。
- 运行时源码指纹 `871a05035f36395b0ef5d98f414b0faaffe1257cbecf84645a50431e32ddda06`。本阶段仅在独立工作树验证与提交。

## 文件清单

| 文件 | 变更 |
| --- | --- |
| `server/agent/chat.mjs` | 移除桌面历史拼接与强制展开调用。 |
| `server/agent/context.mjs` | 清理已无调用方的桌面历史和命令缓存。 |
| `server/agent/projects.mjs` | 向驱动传递显式桌面项目选择。 |
| `server/agents/definitions.mjs` | 声明 ACP 默认新建、显式桌面创建地址与单一 Fusion 后台路由。 |
| `server/agents/registry.mjs` | 注册 Devin ACP Fusion 提供方。 |
| `server/drivers/claude/driver.mjs` | 使用共享文件引用检索。 |
| `server/drivers/claude/file-mentions.mjs` | 迁到共享驱动目录。 |
| `server/drivers/codex/window/page/chat-codex-history.js` | 移除旧 Devin Fusion 观察入口，连接桌面原生回合回执。 |
| `server/drivers/cursor/acp/state.mjs` | 提供原生握手的图片能力声明。 |
| `server/drivers/cursor/ui.mjs` | 读取 Grok ACP 的本地项目根。 |
| `server/drivers/devin/acp/mcp-stdio.mjs` | 新增私有 Fusion MCP 的 stdio 入口。 |
| `server/drivers/devin/acp/state.mjs` | 读取模型目录、绑定会话 MCP 配置、确认原生会话操作及终态。 |
| `server/drivers/devin/acp/task.mjs` | 默认新建使用规范后台地址。 |
| `server/drivers/devin/acp/ui.mjs` | 接入能力探测、当前桌面持有者切换和 Fusion 主控作用域。 |
| `server/drivers/devin/fusion-acp.mjs` | 新增 Fusion ACP 提供方。 |
| `server/drivers/devin/fusion.mjs` | 删除旧 Fusion 窗口提供方。 |
| `server/drivers/devin/index.mjs` | 导出后台提供方。 |
| `server/drivers/devin/overview.mjs` | 仅保留有效的桌面持有者及非归档 ACP 条目。 |
| `server/drivers/devin/page/fusion-tools.js` | 删除旧 Fusion 注入和窗口状态。 |
| `server/drivers/devin/page/session-actions.js` | 移除旧 Fusion 的专用发送和工具调用分支。 |
| `server/drivers/devin/page/turn-receipt.js` | 保留普通桌面精确停止所需的原生回执。 |
| `server/drivers/devin/ui.mjs` | 默认 ACP 附着、恢复和项目打开，裁剪桌面 DOM 抓取。 |
| `server/drivers/devin/window.mjs` | 按线程和项目定位唯一当前桌面持有者。 |
| `server/drivers/shared/acp-window-ui.mjs` | 共享工作区、附件、额度缺失和发送回执。 |
| `server/drivers/shared/acp-workspace.mjs` | 新增项目路径核对、Git 改动与 ACP 内容处理。 |
| `server/drivers/shared/desktop-task-runtime.mjs` | 显式桌面创建固定在所选窗口。 |
| `server/drivers/shared/file-mentions.mjs` | 共享 Claude 原有的项目文件索引。 |
| `server/drivers/shared/page/chat-extract.js` | 回退聊天直接使用当下原生会话数据。 |
| `server/drivers/shared/page/fusion-tools.js` | 移除 Devin Fusion 窗口工具分支。 |
| `server/drivers/shared/page/session-actions.js` | 移除 Devin Fusion 窗口发送分支。 |
| `server/fusion/providers/window.mjs` | 移除只供旧 Devin 使用的窗口 MCP 逻辑。 |
| `server/page/build.mjs` | 加载普通桌面回执脚本。 |
| `server/session/navigation.mjs` | 传递明确的桌面项目选择，删除旧历史缓存状态。 |
| `test/regression/claude-file-mentions.test.mjs` | 使用共享索引路径，保留原断言。 |
| `test/regression/desktop-drivers.test.mjs` | 更新 Fusion 注册与桌面能力断言。 |
| `test/regression/devin-acp-entries.test.mjs` | 覆盖 ACP 默认和显式 CDP 创建。 |
| `test/regression/devin-acp-stage2.test.mjs` | 新增 6 项阶段回归。 |
| `test/regression/devin-compact.test.mjs` | 显式指定桌面传输，保留原测试合同。 |
| `test/regression/fusion-provider.test.mjs` | 验证编辑器打开时后台未就绪仍按 ACP 状态展示。 |
| `test/regression/grok-acp-entries.test.mjs` | 验证握手未声明图片时界面关闭附件。 |
| `test/regression/native-window-entries.test.mjs` | 随旧提供方退役两个用例，继续覆盖 Cursor Fusion 与 Devin 桌面 PWA。 |
| `docs/repair/backend-session-stage2.md` | 本阶段交付记录。 |

## 验证

全量离线回归 507 通过、0 失败。新增 6 条，随旧 Devin Fusion 窗口提供方退役 2 条。新增夹具对真实本机 stdio 进程验证 MCP 初始化、工具列表、按原生回合匹配调用、一次性回复和终态。原 40 条 Devin 桌面链路回归全部通过。

`npm run check`、六项检查及 `app-globals` 均通过。arch 保持 5 处已评审分支、42 处直接导入，24 项动作计数在基线内。阶段 1 和阶段 2 的提交均无 `app/` 文件变更。验证采用隔离夹具，未使用实机 Devin 账户。
