# AF627 文件操作与跨节点传输

## 变更

- Hub 的 `transfer_file` 在未知节点、离线和策略拒绝时沿用原错误码，增加 `diagnostic.endpoint`。Relay 对源文件或源路径父目录缺失返回 `transfer_source_not_found`，对目标父目录缺失返回 `transfer_destination_parent_not_found`。后续 dev 已允许新文件自动建立接收端父目录，显式 create_parents=false 可要求目录预先存在。覆盖文件必须已有目标且摘要匹配。首次创建仅在源端探测、操作身份持久化与当前授权复核之后执行。Linux 逐级通过打开的目录描述符创建和核对，拒绝符号链接。恢复沿用已保存的目录身份。后续传输失败时不删除已经创建的目录。
- 文件操作区分父目录缺失、路径缺失、父路径为普通文件和符号链接。并发提交相同文件写入时沿用已建立的原回执。竞争者在主操作仍未落终态时可收到同 ID 的 `UNKNOWN`，随后通过 `operation_status` 读取原终态。不同输入复用同一请求键仍冲突。
- Core 在原租约记录中保存请求路径。父目录在租约期间被移走时，仍可用原项目、原路径和租约 ID 释放自己的租约。同一释放请求重放返回原回执，其他主体或旧租约 ID 无法释放新租约。旧账本在打开时补列。旧租约的规范路径仍可释放，旧租约经符号链接获取且原别名已消失时可能要等原租约过期。
- 已建立回执的传输重放使用原文件绑定，源文件移除后仍能读回已完成结果。源探测的暂时断线允许沿同一初始请求键重试。已建立检查点的传输继续使用原传输 ID，续验再次中断时保持暂停和已核验偏移。提交阶段结果未确认时保留临时文件，供原操作核验。

## 隔离验收

| 状态 | 范围 | 证据 |
| --- | --- | --- |
| PASS | 4 项新增独立测试。覆盖真实 Rust Hub 路由、Core 旧表迁移和租约释放、文件写入并发，以及两个隔离工作区之间的检查点和续传 | [independent.tap](../../_shots/af627/file-verification/independent.tap) |
| PASS | 10 项既有文件与 MCP/PWA 版本回归，2 项传输分块重试回归，2 项平台能力回归 | [mcp-efficiency.tap](../../_shots/af627/file-verification/mcp-efficiency.tap)、[transfer-blocks.tap](../../_shots/af627/file-verification/transfer-blocks.tap)、[platform.tap](../../_shots/af627/file-verification/platform.tap) |
| PASS | 隔离构建 Rust Core 和 Hub Node 模块，文件分工涉及的 JS 语法及 `git diff --check` 通过 | [Core 构建](../../_shots/af627/file-verification/core-build.log)、[Hub 构建](../../_shots/af627/file-verification/hub-build.log)、[构建摘要](../../_shots/af627/file-verification/build-sha256.txt)、[静态检查](../../_shots/af627/file-verification/static.log) |
| PASS | 后续 lihe 独立 HTTPS/WSS Hub、双 Relay 集成 31 项。包括断线与接收进程重启后从 8 MiB 继续、源变化、授权变化、丢失回执、缺失父目录、覆盖摘要和原请求重放。 | _shots/af628/filetest.run 与对应 mcp-agent-transfer.tap |
| 部分验证 | Windows 文件助手独立验证了补丁与权限保持。跨节点二进制实测使用同一 Linux 主机的两个隔离节点。 | [平台验证](af627-native.md) |

续传用例在磁盘检查点和临时文件各核对了 `8,388,608` 字节的已写前缀。恢复后的首个源读偏移为 `8,388,608`，最终发布 `8,400,953` 字节，目标 SHA-256 为 `9a8a4c7d7f6d6fea3254a9410f277a28075f18fe7cd194d17807b8d52b27bb64`。数据面测试使用两个本地工作区和进程内传输适配器注入断线，Hub 策略测试使用独立 Rust Hub 数据库。测试使用干净的临时 HOME。
