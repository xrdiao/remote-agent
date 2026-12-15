# AF627 原生 Agent 与异常恢复验收

2026-12-14，北京时间。开发基线 ac186a39。所有发消息和取消均指向独立测试会话。早期受限执行环境无法监听端口，最终通过 RD 在隔离目录运行本地 HTTPS Hub 与 Relay。未重启正式服务。

## lihe

| 软件 | MCP 调用 | 响应体字节 | 整套耗时 | 重启及查回 | 证据目录 |
|---|---:|---:|---:|---:|---|
| Codex | 26 | 36692 | 15.145 s | 33 ms | run-Gf74Iz |
| Grok (cursor) | 27 | 40311 | 35.550 s | 38 ms | run-Gf74Iz |
| Devin | 25 | 35288 | 8.705 s | 29 ms | run-PsVJ4i |

原始日志在 _shots/af627/native/ 对应目录的应用名.log、应用名.metrics.json。数字包含能力查询、提交、原键查回、主动取证、订阅和事件拉取、第二轮随机标记回忆、另开任务取消、取消查账。每个应用派发和重启后查回各 1 次调用。单次样本无法证明时延提升。Codex 显式 mini 型号未获本机支持，成功轮用 low effort。Devin 和 Grok 使用原生默认。OpenCode 1.15.5 的真实本地服务通过健康、建会话与读取校验。四个免费模型的独立短请求均返回 APIError，其中三个明确 HTTP 400 Model is unavailable。不能把已连接 provider 计作可用推理。见 _shots/af627/oc{,2,3,4}.run 指向目录的 opencode.log。

Devin 初始中断回执为 UNKNOWN，原任务随后为 CANCELLED。修复前查账仍为 UNKNOWN。修复后原操作 a407059a-eef0-42f8-af6d-4b00496f56a1 以同一 task_id 和 cancel_operation_id 核对原生取消，查账为 CANCELLED，同时保留原始 stop_unknown。错误轮次被拒，原中断不重发。事件读取需推进 cursor，重复读取同一页不是多次投递。

## NUC

/home/oem/atest/af627 中使用 v626 隔离副本、独立数据目录和已有受保护启动器。Claude 请求 haiku，AGY 请求 gemini-4-hydrogen 与独立 effort=low。两者完成双轮随机标记、重启查回与同会话接续，Claude 16.94 s、AGY 15.44 s。见 claude.log 和 split.log。原先将 AGY 合并参数传入 model 的独立试验 416e47c2-e4ec-4b0b-8387-104cd1de979d 缺少原生回执，沿原 ID 核实仍为 UNKNOWN，无重复提交。

替换三个模型发现模块后，原发行 Core 正确拒绝来源不匹配。直接用隔离驱动复验新目录查询，见 agy-driver.log 和 claude-driver.log。AGY 返回 1 款模型、4 档推理，Claude 返回 14 条，原 Hub 快照两者都为 unobserved。未在 NUC 加载完整新 Core，未验证计费记录。

## Windows

D:/jupyter/remote-agent/rd-qa-af627 内使用 v626 源文件副本叠加 dev 的 C# 文件助手变更。系统 PowerShell 首次超出 10 s，单独将测试子进程超时调到 30 s 后通过 DACL 保持及过期哈希拒绝。见 acl-recheck.log。
