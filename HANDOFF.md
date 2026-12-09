# Remote Agent 当前交接

## 唯一正式主线

`v611` 是唯一开发和发布主线，工作树为 `/home/lihe/atest/ra-core-unify`。运行版本为 `ae24bde0529723c348bf6a93c7573fbd7353ed11`，产品指纹为 `15202297033cbd8418cc4dc1c3862107c70096ee55fd68ddbbd311a29a3ad553`。历史分支按归档使用。后续版本从同一工作树、当前主线串行接续，正式目录只加载冻结制品。长期约定见 [AGENTS](AGENTS.md)。

## 正式运行

| 设备 | 版本 | Node / Rust PID | 2026-12-09（UTC+8） | 核对 |
| --- | --- | --- | --- | --- |
| lihe | v611 / `ae24bde0` | 471860 / 471879 | 14:11:51 | `NRestarts=0`，线上 Fusion 两个原生结果经主控核对后交付 124 |
| NUC | v611 / `ae24bde0` | 2113955 / 2113978 | 14:15:44 | `NRestarts=0`，MCP 写入、读回和回执通过，保护摘要 4/4 |
| sysu | v611 / `ae24bde0` | 93765 / 93788 | 14:16:56 | `NRestarts=0`，MCP 写入、读回和回执通过，OpenCode 独立用户单元 |
| Windows DXR | v611 / `ae24bde0` | 25540 / 53596 | 14:18:48 就绪，14:19:44 确认 | Rust stdio，MCP 创建、哈希补丁、读回、回执通过 |
| rong Linux Lite | v611 / `ae24bde0` | 隔离容器 | 本轮 | x86-64、1 核、512 MiB，OAuth 实际配对、文件、命令和回执测试通过 |
| rong Android | 原生调试包 1.4.1 / v611 PWA | API 30 x86-64 模拟器 | 本轮 | APK 构建、安装和冷启动通过，Android 客体通过正式 HTTPS 读到 v611 应用壳 |

rong 的发布范围是边缘和安卓测试环境。Android 验收覆盖模拟器，实体手机与手机原生控制权限待实机验证。lihe 正式同题的端到端耗时为 143.77 s。两项原生执行受两个历史 MCP 席位占用影响先后完成。隔离同题耗时 28.35 s，执行区间重叠 5.10 s。

## Fusion Peer 候选

同一 `v611` 工作树已修复 Git 根目录授权、原提交回执恢复、跨机写入的签名文件回读及审批路径展示。候选产品指纹为 `ec19fbfe3226ab3c18f462952af6460e3bca68e23a93c41897abd40dc09c7f65`。正式服务仍使用上表提交。

- lihe 隔离 Relay 的 Codex 主控经签名 Peer 派出 sysu 上的 OpenCode。测试丢弃一次有效提交回执。在原 Attempt 上用 `op=reconcile` 恢复，经单次审批后执行一次编辑。主控用签名回读核对内容和 SHA-256，34.76 s 内完成派工到交付，控制动作是 `dispatch`、`deliver`。lihe 的同名对照文件保持原值。
- 实机拒绝未授权工作区与越界 scope。原生消息缺失或输入摘要不符时，回归验证保留 `UNKNOWN`。
- lihe 证据目录 `_shots/v611-fusion-peer/`，含 `second-result.json`、`second-signed-evidence.json`、`second-sysu-native-evidence.json` 及 `rejected-scope.json`。sysu 原始签名链路日志与 OpenCode 轮次在 `~/atest/ra-agent-workspace/v611/fusion-peer-qa/`。隔离服务已停止。扩大范围前逐台核对 Peer 工作区授权和目标原生支持。

## 证据与维护

静态门禁通过，Node 回归 647 项通过，Unix socket 与继承 stdio 各 162 项契约通过，Rust 单元 2 项通过，差分为 0。融合、普通 MCP、签名 PWA、原生会话读回、审批、失败提问与原 Attempt 对账均有隔离证据。

lihe 候选证据在 `_shots/v611/`，正式验收在 `~/atest/ra-agent-workspace/v611/cut-r2/`。NUC、sysu 的本机证据在各自 `~/atest/ra-agent-workspace/v611/`，Windows 在 `%LOCALAPPDATA%\RemoteAgent\ra-v611\`，rong 在 `~/atest/ra-agent-workspace/_shots/v611/`。详细修复、切版过程和回退入口见 [v611 发布记录](docs/repair/v611-unified-release.md)。

外部接口沿 [RA MCP](docs/integrations/ra-mcp.md) 和 [Fusion Agent](docs/integrations/fusion-agent.md) 使用。实机和生产证据不互相替代，后续先检查目标机联机状态和实际在途任务。
