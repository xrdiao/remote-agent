# 阶段 B2 灰度验收（2026-12-07）

分支 `refactor/kernel-phase-b2-gray` 基于 B2 `f8158e4f32ed561c5f857fc1ce9adfd4fd8a8536`。lihe 已就绪的真实原生驱动通过隔离验收，正式灰度停在部署前置检查。正式 relay 继续持有新建写权。

## lihe 隔离驱动

| 驱动 | a 新建后完成 | b 运行中取消 | c 复用 a 的会话 | d 原生审批 |
| --- | --- | --- | --- | --- |
| Codex App Server | 通过 | 通过 | 通过 | 通过，`approve_task` 单次允许，回执 `CONFIRMED` |
| Cursor ACP | 通过 | 通过 | 通过 | 未测，只读探针未产生原生权限请求 |
| Devin ACP | 通过 | 通过 | 通过 | 未测，只读探针未产生原生权限请求 |
| Claude SDK | 未测，原生端未登录 | 未测，原生端未登录 | 未测，原生端未登录 | 未测，原生端未登录 |

每轮在独立 HOME、临时 relay 与 kernel 用户作用域运行。实际任务从公开 MCP 进入，记录持久化检查为 `owner=kernel`。b 等到 `RUNNING` 才取消。Cursor ACP 完成了任务，虽然隔离环境的能力查询一度超时。Codex 隔离复测使用复制的已安装 netguard 角色和启动器，保留原生保护。Claude SDK 直接返回 `Not logged in · Please run /login` 和 `claude_authentication_failed`。原始原生配置和凭据文件摘要均未变。

| 驱动 | 影子差异 | 观察到的重复派发 | 唯一原生消息 ID | MCP 和 PWA 同 ID 的终态事件 |
| --- | ---: | ---: | ---: | ---: |
| Codex | 0 | 0 | 4/4 | 4/4 |
| Cursor | 0 | 0 | 4/4 | 4/4 |
| Devin | 0 | 0 | 4/4 | 4/4 |
| Claude | 未测 | 未测 | 未测 | 未测 |

三个已就绪驱动均用原始 `client_request_id` 重放，读回同一 Task。原生消息 ID 数包含一个审批探针。Codex 隔离轮比对了 18 个对象，Cursor 和 Devin 联合轮比对了 30 个对象。影子报告中各自的两侧对象数、席位占用及内容一致，终态事件由 MCP 拉取和签名 PWA WebSocket 分别收到。

本轮无原生驱动源码修改。新增两条灰度状态回归，覆盖 24 小时窗口、同一时间戳重写、按 owner 计数、归属缺失兼容和带传输及会话限定的原生消息冲突。全量 `npm run test:regression` 854 项通过、0 项失败。语法、导入、页面导出、协议、应用外壳和架构六项静态检查通过。

## 正式预检

- 正式 `remote-agent.service` 在 3939 端口继续运行。PID `3846473`，systemd 启动代次 `b2145e0c3eff4fdf90226ad3700e5bb2`，`NRestarts=0`。未安装 `ra-kernel.service`。
- 只读记录了 22,696 个账本文件的路径、字节数和 SHA-256。清单摘要为 `5da97345163880b17ca40e7820baa8ff9c450ac354df8953f7a51b5428abe989`。Operation 的归档索引和完整回执分别计为文件，状态命令按逻辑对象计数。
- 正式账本的归档索引 `ra-mcp-operations-archive-v1/f6/f6ccb325-1eaf-4851-a93a-c8897a86818a.json` 为 0 字节，配套 `.receipt` 为 305 字节。B2 读取索引时返回 `Unexpected end of JSON input`。当前持续影子检查会为这一 `invalid_operation_record` 发出 `kernel_shadow_difference` 诊断。该结果是预检发现的读取问题，尚无正式两进程对比样本。正式归档未改动。
- 常驻 OpenCode 1.15.5 的本地 Bonsai 后端在 `127.0.0.1:18080` 拒绝连接，其免费供应商调用返回 HTTP 426。已用 1.18.4 临时二进制和免费模型补齐原生冒烟前置验证，见下节。

正式切换、Codex 和 OpenCode MCP 冒烟、正式回退演练及正式 SIGKILL 恢复均未执行。NUC 和 sysu 未部署。

## OpenCode 免费模型补测

lihe 的历史验收记录使用过 OpenCode 1.18.4。此前验收产物目录已无该二进制，补测从官方发行包提取同版本，核对发布资产 SHA-256 `bab463c3fb3224d388bb7cfad63f38703df9cf0be2cfd2ce8cb49d886b53a174`。临时 HOME、临时 loopback API 与正式原生安装隔离。免费模型为 `opencode/big-pickle`。

在隔离 B2 切换后经 MCP 提交，三条 Task 由内核持有。新会话完成、复用同一原生会话再完成、观察到运行态后取消均通过。原始请求键重放读回原 Task。直接查询 OpenCode 原生消息历史，三条请求各出现一次。三对 MCP 和签名 PWA WebSocket 终态事件 ID 相同，13 个账本对象对比无差异。只读审批探针未触发原生权限请求。取消的初始操作回执为 `UNKNOWN`，随后读回原生中断确认及 `CANCELLED` 终态。

OpenCode 前置验证已通过。正式账本的历史归档索引仍会触发影子诊断，正式部署仍暂停。正式 relay 启动代次保持原值。补测证据为 `opencode-free-results.json`、`opencode-free-verified-progress.jsonl` 和 `opencode-free-verified-pwa.jsonl`。

## 灰度状态

在候选工作树执行 `npm run --silent kernel_gray_status`。命令只读 Task、Operation、请求键及最近的影子报告，查询 systemd 和 Unix socket `hello`，以 JSON 输出。可用 `node cli/kernel-gray-status.mjs --kernel-unit <unit> --socket <path>` 查询隔离服务。影子最近 24 小时次数按有差异的检查轮次计，`coverage_since` 和 `last_sample_at` 标明覆盖。重复派发统计将同一主机、驱动、传输、原生会话和消息 ID 被多个内核 Task 引用计为一次可观测冲突。若同一 Task 被重复发送且旧原生回执已不可见，该计数无法单独识别。重启次数取当前用户服务激活周期的 systemd `NRestarts`。

首次正式账本只读输出于 2026-12-07 20:46:21（UTC+8）取得。模式为 `relay`，`cutover_at=null`，kernel 不可用。relay 持有 Task 417、Operation 8,284、请求键 6,161，kernel 三类均为 0，所有驱动的内核 Task 均为 0。重复派发 0、原生 ID 样本 0，24 小时影子差异及 kernel 重启次数均为 `null`。发现一条 `invalid_operation_record`。

原始结果、回归日志、只读状态 JSON 和账本清单位于 `_shots/kernel-phase-b2-gray/`。驱动证据见 `first-results.json`、`driver-results.json` 及同目录的进度和 PWA 帧记录。状态及清单分别为 `first-gray-status.json` 和 `formal-ledgers-readonly-sha256.json`。
