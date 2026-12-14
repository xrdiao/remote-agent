# 阶段 B2 灰度验收（2026-12-07）

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](../refactor/core-unify.md) 与 [驱动接入](../refactor/adding-an-app.md)。

> 历史阶段记录。当前运行边界见 [Core 统一](../refactor/core-unify.md) 和 [内核契约](../refactor/kernel-contract.md)。

分支 `refactor/kernel-phase-b2-gray` 基于 B2 `f8158e4f32ed561c5f857fc1ce9adfd4fd8a8536`。lihe 已就绪的真实原生驱动通过隔离验收。正式单机灰度已完成，新增 Task 由 kernel 持有写权。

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

## 正式预检记录

- 正式 `remote-agent.service` 在 3939 端口继续运行。PID `3846473`，systemd 启动代次 `b2145e0c3eff4fdf90226ad3700e5bb2`，`NRestarts=0`。此时尚未安装 `ra-kernel.service`。
- 只读记录了 22,696 个账本文件的路径、字节数和 SHA-256。清单摘要为 `5da97345163880b17ca40e7820baa8ff9c450ac354df8953f7a51b5428abe989`。Operation 的归档索引和完整回执分别计为文件，状态命令按逻辑对象计数。
- 正式账本的归档索引 `ra-mcp-operations-archive-v1/f6/f6ccb325-1eaf-4851-a93a-c8897a86818a.json` 为 0 字节，配套 `.receipt` 为 305 字节。B2 读取索引时返回 `Unexpected end of JSON input`。当前持续影子检查会为这一 `invalid_operation_record` 发出 `kernel_shadow_difference` 诊断。该结果是预检发现的读取问题，尚无正式两进程对比样本。正式归档未改动。
- 常驻 OpenCode 1.15.5 的本地 Bonsai 后端在 `127.0.0.1:18080` 拒绝连接，其免费供应商调用返回 HTTP 426。已用 1.18.4 临时二进制和免费模型补齐原生冒烟前置验证，见下节。

以上为当次正式预检记录。完成灰度见后文。

## OpenCode 免费模型补测

lihe 的历史验收记录使用过 OpenCode 1.18.4。此前验收产物目录已无该二进制，补测从官方发行包提取同版本，核对发布资产 SHA-256 `bab463c3fb3224d388bb7cfad63f38703df9cf0be2cfd2ce8cb49d886b53a174`。临时 HOME、临时 loopback API 与正式原生安装隔离。免费模型为 `opencode/big-pickle`。

在隔离 B2 切换后经 MCP 提交，三条 Task 由内核持有。新会话完成、复用同一原生会话再完成、观察到运行态后取消均通过。原始请求键重放读回原 Task。直接查询 OpenCode 原生消息历史，三条请求各出现一次。三对 MCP 和签名 PWA WebSocket 终态事件 ID 相同，13 个账本对象对比无差异。只读审批探针未触发原生权限请求。取消的初始操作回执为 `UNKNOWN`，随后读回原生中断确认及 `CANCELLED` 终态。

OpenCode 前置验证通过。补测当时正式归档索引问题仍在，relay 启动代次保持原值。补测证据为 `opencode-free-results.json`、`opencode-free-verified-progress.jsonl` 和 `opencode-free-verified-pwa.jsonl`。

## 正式单机灰度结果

2026-12-07，时间为 UTC+8。按用户授权删除一个零字节归档索引，未备份该空文件。配套 305 字节 `.receipt` 字节未改，旧 writer 与 B2 读回同一条 `SUCCEEDED` Operation，正式全量盘点读取问题为 0。部署前重新记录 22,830 个账本文件，清单 SHA-256 为 `d1c3b66ffaf0a78ac3bcd2b831a13140d256625178472e4f5126dbace5f98b7b`。

沿用 lihe 的 systemd 用户服务部署方式。relay 仍监听 3939，部署前 PID `3846473`，部署后 PID `3991611`、启动代次 `8719867abc8d497f98216cf37dfd75ad`。正式工作树部署指纹为 `f07ca147bf5e37af49e28bd2fc7941a35b68d13a402c695885189e2abd34ba9b`。安装 `ra-kernel.service`，`Restart=always`、`RestartSec=1s`，socket mode `0600`。正式六项静态检查通过，后台影子对比使用默认 60 秒。

| 验收 | 结果 |
| --- | --- |
| 首次切换 | 21:05:27.319，进入 kernel 写权 |
| 正式 MCP 冒烟 | Codex 完成一条，OpenCode 1.18.4 使用免费模型完成一条，并在运行中取消另一条。OpenCode 两条原生输入在原生历史中各出现一次。14,980 个对象影子差异 0 |
| 回退演练 | 21:06:29.604，合并 3 Task、4 Operation、4 请求键。前后各 14,980 个对象，ID 全量一致，正式 MCP 逐条读回三个终态 |
| 再次切换 | 21:07:12.750，恢复 kernel 写权 |
| SIGKILL | 1.371 秒恢复 `hello`，阈值 2 秒。kernel PID 从 `3992260` 到 `3993266`，NRestarts 从 0 到 1。relay PID 保持 |
| 恢复验证 | 预先新建的 relay OpenCode Task 在 SIGKILL 前后都为 `RUNNING`，原生消息 ID 保持，随后完成。恢复后的正式 MCP 新提交 Codex Task 由 kernel 持有并完成 |
| 持续影子对比 | 重启后实际自动采样时双方各 14,988 个对象，占用 1/1，差异 0。收尾对账双方各 14,994 个对象，占用 0/0，差异 0，观察到的重复派发 0 |

OpenCode 1.18.4 通过 4096 上的临时 loopback 服务执行正式冒烟和存量探针，任务结束后已停止。原生安装和用户配置未改，NUC 和 sysu 未部署。正式状态保持 kernel 写权，未开始 B3。

首次启用灰度后的状态中，relay 持有 421 Task、8,347 Operation、6,223 请求键。kernel 三类各 1，Task 属于 Codex。观测窗口内影子差异 0，重复派发 0，内核重启 1。窗口从 21:05:53 开始覆盖，最新自动样本为 21:07:53。

正式证据位于 `_shots/kernel-phase-b2-gray/formal/`，包括 `predeployment-ledger-sha256.json`、`rehearsal.json`、`sigkill.json`、`automatic-shadow.json`、`final-formal-shadow.json` 及 `active-gray-status.json`。

## 灰度状态

在 lihe 的正式工作树 `/home/lihe/adxr_ws/src/remote-agent` 执行 `npm run --silent kernel_gray_status`。命令只读 Task、Operation、请求键及最近的影子报告，查询 systemd 和 Unix socket `hello`，以 JSON 输出。可用 `node cli/kernel-gray-status.mjs --kernel-unit <unit> --socket <path>` 查询隔离服务。影子最近 24 小时次数按有差异的检查轮次计，`coverage_since` 和 `last_sample_at` 标明覆盖。重复派发统计将同一主机、驱动、传输、原生会话和消息 ID 被多个内核 Task 引用计为一次可观测冲突。若同一 Task 被重复发送且旧原生回执已不可见，该计数无法单独识别。重启次数取当前用户服务激活周期的 systemd `NRestarts`。

切换前的正式账本只读输出于 2026-12-07 20:46:21（UTC+8）取得。模式为 `relay`，`cutover_at=null`，kernel 不可用。relay 持有 Task 417、Operation 8,284、请求键 6,161，kernel 三类均为 0，所有驱动的内核 Task 均为 0。重复派发 0、原生 ID 样本 0，24 小时影子差异及 kernel 重启次数均为 `null`。发现一条 `invalid_operation_record`。

原始结果、回归日志、只读状态 JSON 和账本清单位于 `_shots/kernel-phase-b2-gray/`。驱动证据见 `first-results.json`、`driver-results.json` 及同目录的进度和 PWA 帧记录。状态及清单分别为 `first-gray-status.json` 和 `formal-ledgers-readonly-sha256.json`。
