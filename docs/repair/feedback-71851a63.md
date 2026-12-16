# 多机巡检与普通席位来源

2026-12-16，反馈 71851a63-d8d6-4f85-ba56-fc684226cdde。台账没有 DSH 署名。dev 候选，未加载到正式服务。调用示例见[多机巡检](../integrations/ra-mcp.md#多机巡检)。

在正式 Hub 只读复核时，lihe 的主机普通池为 2，当前调用者只有 1 个执行中任务，VPS 未声明 list_tasks。旧实现把共用配对设备的用量当成调用者用量。新版复用 Rust 席位去重集合及任务索引的归属规则，不改派发限额，不复制任务账本。Hub 使用已有签名快照，区分 Lite、任务接口支持和实际访问权限。MCP 授权挑战保留协议元数据，补充下一步提示。客户端尚未发出的请求无法由服务端诊断。

在 lihe 隔离 HOME 下运行 HTTPS Hub、独立 Relay 进程和真实 Rust Core。OpenCode 使用可控的原生协议测试服务。第二个控制身份读到空任务页及 other_tasks=1，任务发起者读到 caller_tasks=1，双方均只计一席。Lite 的巡检、任务不支持提示及下一步实调用通过。未调整正式授权，未发起付费模型请求。

静态检查通过，Core 单测 23 通过，契约 174 通过，完整回归 872 通过、0 失败，Linux 上跳过 Windows DACL 1 项。另行运行 Lite 集成 26 通过。原始证据在 `_shots/dsh/` 的 core-test、final-check、final-test:contract、final-test:regression、final-lite.tap。正式节点需要升级才能上报新增字段。
