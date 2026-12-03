# MCP 错误码清单与清理

基于 `repair/v566` 的 `5736455` 审计固定白名单中的 290 个码。相对背景中的 288 个，多出诊断查询的 `invalid_diagnostic_selector` 和 `task_diagnostics_unavailable`。清理后固定白名单为 284 个码。

码本覆盖 MCP 错误及经协议归一化的任务、操作回执。判断生产来源同时检查抛错、结构化回执、动态构造、平台 helper 和历史台账读取。表中源码位置采用审计提交的行号。

| 用户看到的情况 | 审计时 | 清理后 |
| --- | ---: | ---: |
| 软件、服务或运行环境不可用 | 21 | 21 |
| 会话、项目、请求或文件不匹配 | 47 | 46 |
| 需要用户操作 | 9 | 9 |
| 权限、授权与文件边界 | 49 | 49 |
| 正在运行、等待或名额不足 | 14 | 14 |
| 结果待确认 | 32 | 30 |
| 原生拒绝或动作不支持 | 35 | 32 |
| 参数、请求格式或动作无效 | 77 | 77 |
| 内部故障或协议故障 | 6 | 6 |

## PWA 提示覆盖

固定码的逐码提示映射为 0。检查 `app/js/`、`app/index.html` 与 `app/i18n.js` 后，下面各表的 290 个码均未发现按同名码直接选择提示的逻辑。MCP 专属的校验、OAuth、任务账本和诊断等码在 PWA 流程中可能没有对应动作。

PWA 发送消费 `sendFailed.message` 与 `unknown`，并显示发送失败或结果待确认。入口可见 `server/routes.mjs:506`、`server/agent/primitives.mjs:26` 与 `app/js/composer-operations.js:121`。驱动生成的原生中文提示仍可显示。此处记录的是码到提示的映射覆盖。

## 动态码与已发布回执

| 来源 | 证据 |
| --- | --- |
| Schema 字段错误 | `server/integrations/ra-mcp/schemas.mjs:151–164` 以 `invalid_` 加字段名构造。即使没有完整码值字面量，仍有生产来源。 |
| OpenCode HTTP 错误 | `server/drivers/opencode/task.mjs:321` 产生 `native_http_<status>`。固定表之外允许 HTTP 100–599。 |
| 文件系统错误 | `server/integrations/ra-mcp/errors.mjs` 把 `ENOENT`、`EEXIST`、`EACCES`、`EPERM` 归一到 `path_not_found`、`file_already_exists`、`permission_denied`。 |
| Windows 文件 helper | C# 输出带错误码的 JSON，`server/integrations/ra-mcp/platform/windows-secure-files.mjs:77` 转回 JS 拒绝及 MCP 回执。 |
| 旧操作与任务 | `server/integrations/ra-mcp/compact.mjs:209` 会再次清洗历史错误。保留有证据的 `operation_log_full` 和 `session_not_ready_for_send`。 |

## 含义接近的码

| 用户提示可复用 | 码值与实际区分 |
| --- | --- |
| 会话已变更，请核对原会话 | `binding_mismatch`、`native_session_identity_changed`、`native_window_context_changed` 和 `native_submit_identity_mismatch` 分别描述绑定、会话、窗口或提交阶段。 |
| 当前会话有在途操作或待处理 | `target_busy`、`session_busy_or_waiting`、`agent_busy_waiting_or_auto_approved` 和 `native_window_busy_waiting_or_draft` 对应不同入口与门禁。草稿和自动批准上下文也影响部分判断。 |
| 沿原请求核对结果 | `unconfirmed_outcome`、`operation_receipt_unconfirmed`、`native_send_outcome_unknown`、`native_devin_submission_unconfirmed` 和 `write_outcome_unknown` 适用不同原始回执。 |
| 暂无足够证据取消 | `cannot_prove_active_native_turn_for_cancel` 与 `cannot_prove_active_native_acp_turn_for_cancel` 区分原生回合和 ACP；`native_cancel_confirmation_timeout` 表示已走到等待确认阶段。 |
| 仅支持本次允许或拒绝 | `permission_must_be_once_or_reject` 与 `question_must_be_once_or_reject` 区分审批和提问。孤立的 `question_must_be_once` 无生产引用。 |

## 无当前字面量来源的码

检查所有本地 Git 分支和 v538 的生产文件与已提交记录后，删除以下 6 个占位码。源码未发现构造路径，历史未发现生产回执。已发布且有行为证据的其他码值保留。

- `native_question_answer_shape_unsupported`
- `native_question_option_ack_unconfirmed`
- `native_question_selection_unconfirmed`
- `native_worktree_not_ancestor`
- `question_must_be_once`
- `task_session_project_mismatch`

另有 15 个 Devin 审批或文件权限码仅在白名单找到，缺少旧版本及原生边界的充分反证，保留如下。

- `devin_permission_file_changed`
- `devin_permission_not_explicitly_authorized`
- `devin_permission_not_regular_file`
- `devin_permission_options_changed`
- `devin_permission_paths_ambiguous`
- `devin_permission_symlink`
- `permission_pattern_outside_project`
- `permission_pattern_symlink`
- `permission_pattern_unreadable`
- `unsafe_devin_permission_command`
- `unsafe_devin_permission_path`
- `unsafe_devin_permission_provider`
- `unsafe_devin_permission_type`
- `unsafe_permission_pattern`
- `unsafe_permission_type`

## 逐码索引

所有码的直接 PWA 提示状态均为“未发现”。“源码引用”表示至少有一个生产路径引用，表格给出定位点。

### 软件、服务或运行环境不可用

| 码值 | 来源或决定 |
| --- | --- |
| `claude_cli_path_invalid` | 源码引用（`server/drivers/claude/sdk.mjs:55`） |
| `claude_cli_unavailable` | 源码引用（`server/drivers/claude/sdk.mjs:57`） |
| `claude_sdk_api_unavailable` | 源码引用（`server/drivers/claude/sdk.mjs:37`） |
| `claude_sdk_load_failed` | 源码引用（`server/drivers/claude/sdk.mjs:39`） |
| `claude_sdk_missing` | 源码引用（`server/drivers/claude/sdk.mjs:19`） |
| `claude_sdk_unavailable` | 源码引用（`server/drivers/claude/state.mjs:442`） |
| `claude_sdk_version_unverified` | 源码引用（`server/drivers/claude/sdk.mjs:34`） |
| `claude_session_catalog_unavailable` | 源码引用（`server/drivers/claude/task.mjs:58`） |
| `codex_backend_unavailable` | 源码引用（`server/drivers/codex/task/environment.mjs:19`） |
| `linux_bridge_only` | 源码引用（`server/integrations/chatgpt/auth.mjs:34`） |
| `native_adapter_not_connected` | 源码引用（`server/integrations/ra-mcp/tasks.mjs:817`） |
| `native_api_unavailable` | 源码引用（`server/drivers/opencode/task.mjs:57`） |
| `native_cdp_timeout` | 源码引用（`server/drivers/shared/desktop-task-context.mjs:86`） |
| `native_cdp_unavailable` | 源码引用（`server/drivers/codex/task/task-native.mjs:597`） |
| `native_project_context_unavailable` | 源码引用（`server/drivers/shared/desktop-task-context.mjs:87`） |
| `native_window_not_ready` | 源码引用（`server/drivers/shared/desktop-task-runtime.mjs:78`） |
| `phone_not_available` | 源码引用（`server/phone/capability.mjs:66`） |
| `root_unavailable` | 源码引用（`server/integrations/ra-mcp/platform/windows-secure-files.mjs:133`） |
| `session_not_ready_for_send` | 历史回执，保留（`5af7a37:HANDOFF.md（已记录原任务的 preflight 回执）`） |
| `task_root_unavailable` | 源码引用（`server/integrations/ra-mcp/tasks.mjs:66`） |
| `windows_file_helper_unavailable` | 源码引用（`server/integrations/ra-mcp/platform/windows-secure-files.mjs:35`） |

### 会话、项目、请求或文件不匹配

| 码值 | 来源或决定 |
| --- | --- |
| `ambiguous_reusable_session` | 源码引用（`server/integrations/ra-mcp/compact.mjs:195`） |
| `expected_sha256_mismatch` | 源码引用（`server/integrations/chatgpt/local-files.mjs:61`） |
| `file_already_exists` | 源码引用（`server/integrations/ra-mcp/platform/windows.mjs:56`） |
| `file_changed_before_write` | 源码引用（`server/integrations/chatgpt/local-files.mjs:71`） |
| `file_changed_during_read` | 源码引用（`server/integrations/chatgpt/local-files.mjs:35`） |
| `history_cursor_expired` | 源码引用（`server/integrations/ra-mcp/session-history.mjs:79`） |
| `native_cancel_binding_missing` | 源码引用（`server/drivers/codex/task/task-transport.mjs:437`） |
| `native_cancel_project_or_provider_mismatch` | 源码引用（`server/drivers/devin/task-native.mjs:285`） |
| `native_cancel_prompt_missing` | 源码引用（`server/drivers/codex/task/task-native.mjs:695`） |
| `native_cancel_turn_changed` | 源码引用（`server/drivers/claude/task.mjs:425`） |
| `native_creation_identity_mismatch` | 源码引用（`server/drivers/claude/driver.mjs:65`） |
| `native_creation_window_ambiguous` | 源码引用（`server/drivers/shared/desktop-task-runtime.mjs:149`） |
| `native_creation_window_missing_or_ambiguous` | 源码引用（`server/drivers/shared/desktop-task-runtime.mjs:400`） |
| `native_project_context_mismatch` | 源码引用（`server/drivers/claude/driver.mjs:15`） |
| `native_receipt_task_mismatch` | 源码引用（`server/drivers/codex/task/task-transport.mjs:387`） |
| `native_request_absent` | 源码引用（`server/drivers/codex/task/task-native.mjs:175`） |
| `native_request_ambiguous` | 源码引用（`server/drivers/codex/task/task-native.mjs:177`） |
| `native_request_changed` | 源码引用（`server/drivers/codex/task/task-native.mjs:524`） |
| `native_request_identity_mismatch` | 源码引用（`server/integrations/ra-mcp/native-apps.mjs:211`） |
| `native_request_turn_mismatch` | 源码引用（`server/drivers/cursor/task-native.mjs:124`） |
| `native_session_directory_mismatch` | 源码引用（`server/drivers/claude/state.mjs:487`） |
| `native_session_identity_changed` | 源码引用（`server/integrations/chatgpt/session.mjs:18`） |
| `native_session_missing` | 源码引用（`server/drivers/claude/state.mjs:484`） |
| `native_submit_identity_mismatch` | 源码引用（`server/drivers/claude/queue.mjs:113`） |
| `native_turn_changed` | 源码引用（`server/drivers/codex/task/task-native.mjs:351`） |
| `native_turn_unavailable` | 源码引用（`server/drivers/opencode/task-requests.mjs:12`） |
| `native_window_context_changed` | 源码引用（`server/drivers/codex/task/task-transport.mjs:395`） |
| `native_window_project_ambiguous` | 源码引用（`server/drivers/codex/task/task-native.mjs:60`） |
| `no_reusable_session` | 源码引用（`server/drivers/claude/task.mjs:257`） |
| `operation_id_conflict` | 源码引用（`server/drivers/claude/queue.mjs:87`） |
| `path_not_found` | 源码引用（`server/integrations/ra-mcp/platform/windows.mjs:58`） |
| `ra_session_binding_not_verified` | 源码引用（`server/integrations/chatgpt/session.mjs:59`） |
| `session_cursor_stale` | 源码引用（`server/integrations/ra-mcp/tools.mjs:219`） |
| `session_not_found_or_ambiguous` | 源码引用（`server/drivers/shared/desktop-task-runtime.mjs:111`） |
| `session_not_found_or_remote` | 源码引用（`server/integrations/ra-mcp/tools.mjs:40`） |
| `task_continuation_mismatch` | 源码引用（`server/drivers/claude/task.mjs:308`） |
| `task_cursor_stale` | 源码引用（`server/integrations/ra-mcp/task-store.mjs:124`） |
| `task_native_session_incomplete` | 源码引用（`server/drivers/codex/task/task-transport.mjs:426`） |
| `task_native_session_must_be_complete` | 源码引用（`server/integrations/ra-mcp/tasks.mjs:598`） |
| `task_not_found` | 源码引用（`server/drivers/codex/task/task-transport.mjs:381`） |
| `task_project_changed` | 源码引用（`server/integrations/ra-mcp/tasks.mjs:758`） |
| `task_project_mismatch` | 源码引用（`server/drivers/codex/task/task-transport.mjs:442`） |
| `task_project_missing` | 源码引用（`server/drivers/codex/task/task-transport.mjs:428`） |
| `task_session_project_mismatch` | 删除，无生产或历史回执来源 |
| `tuple_mismatch` | 源码引用（`server/agent/task-routing.mjs:28`） |
| `workspace_path_changed` | 源码引用（`server/integrations/chatgpt/local-files.mjs:67`） |
| `workspace_root_changed` | 源码引用（`server/integrations/chatgpt/local-files.mjs:10`） |

### 需要用户操作

| 码值 | 来源或决定 |
| --- | --- |
| `claude_authentication_failed` | 源码引用（`server/drivers/claude/protocol.mjs:25`） |
| `devin_editor_surface_required` | 源码引用（`server/drivers/devin/ui.mjs:269`） |
| `integration_identity_changed_restart_required` | 源码引用（`server/integrations/chatgpt/dispatch.mjs:40`） |
| `native_approval_owned_by_submitter` | 源码引用（`server/integrations/ra-mcp/tasks.mjs:1478`） |
| `native_task_approval_initialization_blocked` | 源码引用（`server/drivers/codex/task/task-transport.mjs:167`） |
| `peer_binding_changed_reauthorization_required` | 源码引用（`server/integrations/chatgpt/dispatch.mjs:105`） |
| `peer_writes_not_enabled` | 源码引用（`server/integrations/chatgpt/dispatch.mjs:106`） |
| `phone_not_armed` | 源码引用（`server/phone/capability.mjs:68`） |
| `phone_paused_or_locked` | 源码引用（`server/phone/capability.mjs:111`） |

### 权限、授权与文件边界

| 码值 | 来源或决定 |
| --- | --- |
| `absolute_config_path_required` | 源码引用（`server/integrations/chatgpt/auth.mjs:15`） |
| `binding_mismatch` | 源码引用（`server/agent/control.mjs:58`） |
| `chatgpt_socket_exists_refuse_to_replace` | 源码引用（`server/integrations/chatgpt/bridge.mjs:10`） |
| `device_pairing_revoked` | 源码引用（`server/drivers/claude/queue.mjs:65`） |
| `devin_permission_command_ambiguous` | 源码引用（`server/drivers/devin/task-native.mjs:67`） |
| `devin_permission_file_changed` | 白名单占位，来源待核实，保留 |
| `devin_permission_not_explicitly_authorized` | 白名单占位，来源待核实，保留 |
| `devin_permission_not_regular_file` | 白名单占位，来源待核实，保留 |
| `devin_permission_not_unique_or_active` | 源码引用（`server/drivers/devin/task-native.mjs:49`） |
| `devin_permission_options_changed` | 白名单占位，来源待核实，保留 |
| `devin_permission_paths_ambiguous` | 白名单占位，来源待核实，保留 |
| `devin_permission_symlink` | 白名单占位，来源待核实，保留 |
| `durable_dispatch_not_authorized` | 源码引用（`server/drivers/claude/queue.mjs:67`） |
| `integration_disabled_or_expired` | 源码引用（`server/integrations/chatgpt/auth.mjs:37`） |
| `invalid_or_changed_workspace_root` | 源码引用（`server/integrations/chatgpt/auth.mjs:52`） |
| `invalid_peer_read_policy` | 源码引用（`server/integrations/chatgpt/auth.mjs:56`） |
| `invalid_permission_patterns` | 源码引用（`server/drivers/opencode/task-requests.mjs:53`） |
| `invalid_policy` | 源码引用（`server/integrations/chatgpt/auth.mjs:42`） |
| `invalid_workspace_policy` | 源码引用（`server/integrations/chatgpt/auth.mjs:46`） |
| `permission_denied` | 源码引用（`server/integrations/ra-mcp/platform/windows.mjs:57`） |
| `permission_pattern_outside_project` | 白名单占位，来源待核实，保留 |
| `permission_pattern_symlink` | 白名单占位，来源待核实，保留 |
| `permission_pattern_unreadable` | 白名单占位，来源待核实，保留 |
| `phone_secure_window_unverified` | 源码引用（`server/phone/actions.mjs:143`） |
| `phone_sensitive_app_blocked` | 源码引用（`server/phone/actions.mjs:153`） |
| `phone_sensitive_screen_blocked` | 源码引用（`server/phone/actions.mjs:153`） |
| `private_directory_required` | 源码引用（`server/integrations/chatgpt/auth.mjs:11`） |
| `private_owner_only_config_required` | 源码引用（`server/integrations/chatgpt/auth.mjs:21`） |
| `ra_internal_data_cannot_be_shared` | 源码引用（`server/integrations/chatgpt/dispatch.mjs:31`） |
| `regular_single_link_file_required` | 源码引用（`server/integrations/chatgpt/local-files.mjs:29`） |
| `relative_path_required` | 源码引用（`server/integrations/chatgpt/local-files.mjs:13`） |
| `scope_required` | 源码引用（`server/drivers/opencode/task.mjs:49`） |
| `session_authorization_changed` | 源码引用（`server/integrations/chatgpt/dispatch.mjs:94`） |
| `session_not_allowed` | 源码引用（`server/drivers/claude/task.mjs:287`） |
| `session_not_authorized` | 源码引用（`server/integrations/chatgpt/auth.mjs:82`） |
| `symlink_or_invalid_path` | 源码引用（`server/integrations/chatgpt/local-files.mjs:20`） |
| `task_project_outside_paired_root` | 源码引用（`server/integrations/ra-mcp/tasks.mjs:62`） |
| `terminal_not_owned` | 源码引用（`server/integrations/ra-mcp/tools.mjs:593`） |
| `tool_not_authorized` | 源码引用（`server/integrations/chatgpt/dispatch.mjs:79`） |
| `unsafe_devin_permission_command` | 白名单占位，来源待核实，保留 |
| `unsafe_devin_permission_path` | 白名单占位，来源待核实，保留 |
| `unsafe_devin_permission_provider` | 白名单占位，来源待核实，保留 |
| `unsafe_devin_permission_type` | 白名单占位，来源待核实，保留 |
| `unsafe_permission_pattern` | 白名单占位，来源待核实，保留 |
| `unsafe_permission_type` | 白名单占位，来源待核实，保留 |
| `workspace_authorization_changed` | 源码引用（`server/drivers/claude/queue.mjs:69`） |
| `workspace_escape` | 源码引用（`server/integrations/chatgpt/local-files.mjs:22`） |
| `workspace_not_authorized` | 源码引用（`server/integrations/chatgpt/auth.mjs:77`） |
| `write_scope_required` | 源码引用（`server/drivers/claude/task.mjs:28`） |

### 正在运行、等待或名额不足

| 码值 | 来源或决定 |
| --- | --- |
| `agent_busy_waiting_or_auto_approved` | 源码引用（`server/integrations/chatgpt/session.mjs:47`） |
| `agent_operation_in_progress` | 源码引用（`server/integrations/chatgpt/dispatch.mjs:97`） |
| `native_project_context_pending` | 源码引用（`server/drivers/shared/desktop-task-runtime.mjs:411`） |
| `native_session_claimed` | 源码引用（`server/drivers/claude/queue.mjs:163`） |
| `native_window_busy_waiting_or_draft` | 源码引用（`server/drivers/shared/window-session.mjs:73`） |
| `operation_in_progress` | 源码引用（`server/integrations/ra-mcp/tools.mjs:89`） |
| `operation_journal_capacity` | 源码引用（`server/integrations/chatgpt/dispatch.mjs:56`） |
| `operation_log_full` | 历史回执，保留（`52c5ba1^:server/integrations/ra-mcp/tools.mjs（操作日志阈值）`） |
| `phone_busy_by_other_controller` | 源码引用（`server/integrations/ra-mcp/tools.mjs:123`） |
| `phone_operation_in_progress` | 源码引用（`server/phone/actions.mjs:50`） |
| `session_busy_or_waiting` | 源码引用（`server/agent/chat.mjs:650`） |
| `target_busy` | 源码引用（`server/drivers/opencode/task.mjs:142`） |
| `task_poll_busy` | 源码引用（`server/integrations/ra-mcp/compact.mjs:84`） |
| `windows_file_helper_busy` | 源码引用（`server/integrations/ra-mcp/platform/windows-secure-files.mjs:92`） |

### 结果待确认

| 码值 | 来源或决定 |
| --- | --- |
| `cannot_prove_active_native_acp_turn_for_cancel` | 源码引用（`server/drivers/devin/task-native.mjs:296`） |
| `cannot_prove_active_native_turn_for_cancel` | 源码引用（`server/drivers/claude/state.mjs:1027`） |
| `cannot_prove_active_native_turn_for_question` | 源码引用（`server/drivers/codex/task/task-native.mjs:166`） |
| `claude_fork_unconfirmed` | 源码引用（`server/drivers/claude/fork.mjs:5`） |
| `claude_pending_callback_not_live` | 源码引用（`server/drivers/claude/task.mjs:180`） |
| `claude_query_start_unconfirmed` | 源码引用（`server/drivers/claude/state.mjs:777`） |
| `claude_session_mutation_unconfirmed` | 源码引用（`server/drivers/claude/session-management.mjs:25`） |
| `devin_permission_identity_unverifiable` | 源码引用（`server/drivers/devin/task-native.mjs:59`） |
| `devin_permission_scope_unverifiable` | 源码引用（`server/drivers/devin/task-native.mjs:62`） |
| `devin_permission_turn_unverifiable` | 源码引用（`server/drivers/devin/task-native.mjs:47`） |
| `native_approval_receipt_unconfirmed` | 源码引用（`server/drivers/opencode/driver.mjs:41`） |
| `native_cancel_confirmation_timeout` | 源码引用（`server/agent/task-diagnostics.mjs:46`） |
| `native_compaction_completion_unconfirmed` | 源码引用（`server/drivers/opencode/task.mjs:184`） |
| `native_created_session_readiness_timeout` | 源码引用（`server/drivers/shared/desktop-task-runtime.mjs:185`） |
| `native_devin_submission_unconfirmed` | 源码引用（`server/drivers/devin/task.mjs:213`） |
| `native_fusion_tool_catalog_unconfirmed` | 源码引用（`server/drivers/claude/state.mjs:568`） |
| `native_independent_session_unconfirmed` | 源码引用（`server/drivers/shared/window-session.mjs:155`） |
| `native_question_option_ack_unconfirmed` | 删除，无生产或历史回执来源 |
| `native_question_selection_unconfirmed` | 删除，无生产或历史回执来源 |
| `native_receipt_missing` | 源码引用（`server/drivers/claude/task.mjs:127`） |
| `native_request_unverifiable` | 源码引用（`server/drivers/codex/task/task-native.mjs:137`） |
| `native_send_outcome_unknown` | 源码引用（`server/drivers/cursor/task.mjs:143`） |
| `native_session_not_confirmed` | 源码引用（`server/integrations/ra-mcp/tasks.mjs:1395`） |
| `native_settings_receipt_unconfirmed` | 源码引用（`server/agent/control.mjs:89`） |
| `native_submit_not_confirmed` | 源码引用（`server/drivers/codex/task/route-diagnostic.mjs:34`） |
| `native_task_control_receipt_unavailable` | 源码引用（`server/drivers/cursor/task.mjs:105`） |
| `native_window_safety_unavailable` | 源码引用（`server/drivers/shared/window-session.mjs:65`） |
| `operation_receipt_unconfirmed` | 源码引用（`server/integrations/ra-mcp/operation-archive.mjs:14`） |
| `phone_action_outcome_unknown` | 源码引用（`server/phone/actions.mjs:57`） |
| `tuple_unconfirmed` | 源码引用（`server/drivers/opencode/task.mjs:368`） |
| `unconfirmed_outcome` | 源码引用（`server/control-log.mjs:117`） |
| `write_outcome_unknown` | 源码引用（`server/integrations/chatgpt/local-files.mjs:84`） |

### 原生拒绝或动作不支持

| 码值 | 来源或决定 |
| --- | --- |
| `approval_operation_already_processed` | 源码引用（`server/integrations/ra-mcp/tools.mjs:84`） |
| `claude_native_append_not_current` | 源码引用（`server/drivers/claude/state.mjs:824`） |
| `claude_original_submission_exists` | 源码引用（`server/drivers/claude/state.mjs:735`） |
| `codex_backend_native_owner` | 源码引用（`server/drivers/codex/task/environment.mjs:22`） |
| `devin_permission_option_not_once` | 源码引用（`server/drivers/devin/task-native.mjs:109`） |
| `native_approval_adapter_unavailable` | 源码引用（`server/drivers/codex/task/task-transport.mjs:391`） |
| `native_approval_already_answered` | 源码引用（`server/integrations/ra-mcp/tasks.mjs:1479`） |
| `native_approval_not_current` | 源码引用（`server/drivers/claude/state.mjs:958`） |
| `native_cancel_adapter_unavailable` | 源码引用（`server/drivers/codex/task/task-native.mjs:697`） |
| `native_codex_turn_interrupted` | 源码引用（`server/drivers/codex/task/task-ledger.mjs:77`） |
| `native_creation_adapter_unavailable` | 源码引用（`server/drivers/codex/task/task-transport.mjs:96`） |
| `native_devin_submission_not_triggered` | 源码引用（`server/drivers/devin/composer.mjs:25`） |
| `native_opencode_submission_failed` | 源码引用（`server/drivers/opencode/task.mjs:197`） |
| `native_operation_unsupported` | 源码引用（`server/agent/control.mjs:54`） |
| `native_question_answer_shape_unsupported` | 删除，无生产或历史回执来源 |
| `native_question_option_not_exact` | 源码引用（`server/drivers/shared/desktop-task-context.mjs:115`） |
| `native_queue_unavailable` | 源码引用（`server/drivers/codex/task/task-transport.mjs:496`） |
| `native_request_expired` | 源码引用（`server/drivers/opencode/task-requests.mjs:40`） |
| `native_selection_adapter_unavailable` | 源码引用（`server/drivers/shared/desktop-task-runtime.mjs:700`） |
| `native_send_failed` | 源码引用（`server/drivers/codex/task/task-transport.mjs:36`） |
| `native_send_not_enabled_for_app` | 源码引用（`server/integrations/chatgpt/session.mjs:38`） |
| `native_setting_not_available` | 源码引用（`server/agent/control.mjs:105`） |
| `native_task_model_unavailable` | 源码引用（`server/drivers/devin/page/session-actions.js:427`） |
| `native_thread_selection_failed` | 源码引用（`server/drivers/codex/task/task-transport.mjs:498`） |
| `native_turn_inactive` | 源码引用（`server/drivers/cursor/task-native.mjs:130`） |
| `native_worktree_not_ancestor` | 删除，无生产或历史回执来源 |
| `peer_request_rejected` | 源码引用（`server/integrations/chatgpt/dispatch.mjs:109`） |
| `permission_answers_unsupported` | 源码引用（`server/drivers/devin/task-native.mjs:103`） |
| `permission_must_be_once_or_reject` | 源码引用（`server/drivers/cursor/task-native.mjs:179`） |
| `question_must_be_once` | 删除，无生产或历史回执来源 |
| `question_must_be_once_or_reject` | 源码引用（`server/drivers/cursor/task-native.mjs:163`） |
| `request_cancelled` | 源码引用（`server/integrations/ra-mcp/compact.mjs:91`） |
| `task_prompt_immutable` | 源码引用（`server/integrations/ra-mcp/tasks.mjs:269`） |
| `task_retry_not_safe` | 源码引用（`server/integrations/ra-mcp/tasks.mjs:1542`） |
| `unsupported_task_app` | 源码引用（`server/integrations/ra-mcp/tasks.mjs:580`） |

### 参数、请求格式或动作无效

| 码值 | 来源或决定 |
| --- | --- |
| `body_too_large` | 源码引用（`server/integrations/ra-mcp/authorization.mjs:18`） |
| `file_too_large` | 源码引用（`server/integrations/chatgpt/local-files.mjs:30`） |
| `invalid_answers_json` | Schema 动态构造 |
| `invalid_app` | 源码引用（`server/drivers/codex/task/task-transport.mjs:425`） |
| `invalid_approval_kind` | 源码引用（`server/integrations/ra-mcp/tasks.mjs:1472`） |
| `invalid_approval_mode` | Schema 动态构造 |
| `invalid_args` | 源码引用（`server/drivers/shared/desktop-task-runtime.mjs:63`） |
| `invalid_before` | Schema 动态构造 |
| `invalid_claude_attachment` | 源码引用（`server/drivers/claude/content.mjs:46`） |
| `invalid_claude_fork_boundary` | 源码引用（`server/drivers/claude/fork.mjs:17`） |
| `invalid_claude_image` | 源码引用（`server/drivers/claude/content.mjs:12`） |
| `invalid_claude_project_reference` | 源码引用（`server/drivers/claude/content.mjs:49`） |
| `invalid_client_request_id` | 源码引用（`server/integrations/ra-mcp/compact.mjs:144`） |
| `invalid_command` | Schema 动态构造 |
| `invalid_content` | Schema 动态构造 |
| `invalid_continue_task_id` | 源码引用（`server/integrations/ra-mcp/compact.mjs:261`） |
| `invalid_cursor` | 源码引用（`server/integrations/ra-mcp/task-store.mjs:126`） |
| `invalid_cwd` | Schema 动态构造 |
| `invalid_decision` | Schema 动态构造 |
| `invalid_device` | 源码引用（`server/drivers/shared/desktop-task-runtime.mjs:46`） |
| `invalid_diagnostic_selector` | 源码引用（`server/agent/task-diagnostics.mjs:235`） |
| `invalid_dispatch_concurrency` | 源码引用（`server/agent/dispatch-capacity.mjs:58`） |
| `invalid_effort` | Schema 动态构造 |
| `invalid_exclusive_approval` | 源码引用（`server/integrations/ra-mcp/tools.mjs:247`） |
| `invalid_expected_sha256` | Schema 动态构造 |
| `invalid_fast` | Schema 动态构造 |
| `invalid_history_cursor` | 源码引用（`server/integrations/ra-mcp/session-history.mjs:56`） |
| `invalid_kind` | Schema 动态构造 |
| `invalid_limit` | Schema 动态构造 |
| `invalid_message` | 源码引用（`server/drivers/opencode/task.mjs:127`） |
| `invalid_model` | Schema 动态构造 |
| `invalid_name` | 源码引用（`server/drivers/opencode/task.mjs:467`） |
| `invalid_native_question` | 源码引用（`server/drivers/claude/protocol.mjs:55`） |
| `invalid_native_question_id` | 源码引用（`server/drivers/cursor/task-native.mjs:41`） |
| `invalid_native_request_id` | 源码引用（`server/drivers/claude/protocol.mjs:88`） |
| `invalid_new_task_approval_mode` | 源码引用（`server/agent/new-task-approval.mjs:7`） |
| `invalid_operation_id` | 源码引用（`server/drivers/shared/desktop-task-runtime.mjs:70`） |
| `invalid_or_oversized_utf8` | 源码引用（`server/integrations/chatgpt/local-files.mjs:44`） |
| `invalid_pages` | Schema 动态构造 |
| `invalid_path` | 源码引用（`server/integrations/chatgpt/dispatch.mjs:16`） |
| `invalid_phone_id` | Schema 动态构造 |
| `invalid_project_path` | 源码引用（`server/integrations/ra-mcp/schemas.mjs:171`） |
| `invalid_prompt` | Schema 动态构造 |
| `invalid_question_answers` | 源码引用（`server/drivers/claude/protocol.mjs:73`） |
| `invalid_request_id` | Schema 动态构造 |
| `invalid_session_policy` | 源码引用（`server/integrations/chatgpt/auth.mjs:62`） |
| `invalid_session_ref` | 源码引用（`server/drivers/shared/desktop-task-runtime.mjs:66`） |
| `invalid_since` | Schema 动态构造 |
| `invalid_socket_path` | 源码引用（`server/integrations/chatgpt/auth.mjs:39`） |
| `invalid_steps` | 源码引用（`server/phone/agent.mjs:76`） |
| `invalid_target` | 源码引用（`server/integrations/ra-mcp/authorization.mjs:240`） |
| `invalid_task` | 源码引用（`server/drivers/codex/task/task-transport.mjs:93`） |
| `invalid_task_id` | 源码引用（`server/integrations/ra-mcp/task-store.mjs:17`） |
| `invalid_task_model` | 源码引用（`server/drivers/claude/task.mjs:165`） |
| `invalid_task_project` | 源码引用（`server/integrations/ra-mcp/tasks.mjs:50`） |
| `invalid_task_prompt` | 源码引用（`server/drivers/claude/queue.mjs:23`） |
| `invalid_task_record` | 源码引用（`server/integrations/ra-mcp/task-store.mjs:50`） |
| `invalid_task_state` | 源码引用（`server/integrations/ra-mcp/task-state.mjs:23`） |
| `invalid_terminal_directory` | 源码引用（`server/integrations/ra-mcp/tools.mjs:598`） |
| `invalid_terminal_id` | Schema 动态构造 |
| `invalid_text` | 源码引用（`server/drivers/codex/task/task-transport.mjs:508`） |
| `invalid_thread_id` | Schema 动态构造 |
| `invalid_tool_request` | 源码引用（`server/integrations/chatgpt/tools.mjs:30`） |
| `invalid_value` | Schema 动态构造 |
| `invalid_wait_ms` | 源码引用（`server/integrations/ra-mcp/compact.mjs:263`） |
| `invalid_when` | 源码引用（`server/agent/control.mjs:74`） |
| `invalid_window_id` | 源码引用（`server/integrations/ra-mcp/schemas.mjs:172`） |
| `missing_required_argument` | 源码引用（`server/integrations/chatgpt/tools.mjs:32`） |
| `native_history_cursor_invalid` | 源码引用（`server/drivers/claude/task.mjs:267`） |
| `operation_not_found` | 源码引用（`server/integrations/chatgpt/dispatch.mjs:48`） |
| `plain_nonempty_message_required` | 源码引用（`server/integrations/chatgpt/session.mjs:39`） |
| `tool_not_found` | 源码引用（`server/integrations/ra-mcp/compact.mjs:227`） |
| `unknown_action` | 源码引用（`server/integrations/ra-mcp/compact.mjs:241`） |
| `unknown_tool` | 源码引用（`server/integrations/chatgpt/dispatch.mjs:119`） |
| `unknown_workspace_kind` | 源码引用（`server/integrations/chatgpt/auth.mjs:58`） |
| `unsupported_method` | 源码引用（`server/integrations/chatgpt/dispatch.mjs:77`） |
| `utf8_text_only` | 源码引用（`server/integrations/chatgpt/local-files.mjs:37`） |

### 内部故障或协议故障

| 码值 | 来源或决定 |
| --- | --- |
| `one_request_per_connection` | 源码引用（`server/integrations/chatgpt/bridge.mjs:29`） |
| `operation_failed` | 源码引用（`server/control-log.mjs:117`） |
| `task_diagnostics_unavailable` | 源码引用（`server/integrations/ra-mcp/tools.mjs:500`） |
| `task_occupancy_unavailable` | 源码引用（`server/fusion/state.mjs:336`） |
| `windows_file_operation_failed` | Windows helper（`server/integrations/ra-mcp/platform/windows-secure-files.cs:54`） |
| `windows_file_protocol_error` | Windows helper（`server/integrations/ra-mcp/platform/windows-secure-files.cs:236`） |

## 验证

审计、任务与配置清理、发布辅助清理、错误码清理各批均通过 310 项回归和 syntax、imports、page-exports、protocol、app-shell、arch 检查。逐码验证确认 284 个保留码从 error.code 和 error.message 读取时均保持原值，另核对文件系统映射、OpenCode HTTP 动态码与删除集合。

最终工作树产品指纹为 `2728bb0753fba82dca5e39756ad497278129114a18f87bcdd3082704e953388d`。
