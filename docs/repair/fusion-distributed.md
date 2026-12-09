# Fusion 集中调度与运行中协作候选

lihe 正式基线为 v612 `7986d392792f229cd23ce4a0ac35a315435a585d`，产品指纹 `a57e4608da1d9b40fdcbb610d1f85edafb3c9db038ae15f648361215f380eaaf`。本轮源码、验证项目和 Relay 数据均在独立范围。PWA 候选资产版本为 v613。

## 改动与契约

- Worker 的任务输入带自身 ID 和同工作项的任务简表。协作工具返回目标摘要、原生软件和宿主。主控的续接输入分两段呈现新事件及相关工作项的活跃与近期任务，原任务全文仅在首轮进入上下文。唤醒输入及 PWA 对已回报结果使用中性状态，既有账本状态与外部 API 状态字段兼容。
- `communicate` 和 `ra_fusion_collaborate` 共用消息 schema，新增可选 `kind`。历史记录和省略字段均解析为 `info`。`help`、`proposal` 在主控唤醒输入中前置。接收方、原任务、消息 ID 与引用用于回复和归因，提议的处理由各 Agent 自主决定。
- Codex 的 `turn/steer` 以同工作项、同接收方及已核验轮次为边界，合并最多 6 个待发消息。一份工作台 effect 保存整批 ID，原生可确认后一起登记接收。冷却或待回执的主控工具触发一次延迟重扫，工具完成后沿原事件路径复扫。提交结果不明的批次保留原 ID 和 inbox 状态。
- 带 Peer grant 的本机 Worker 在原生目录同时获得授权 Peer 文件工具及协作工具。远端 `binding.remote` 的 OpenCode Peer 协议只有签名任务打开、提交、状态与控制，缺按会话挂载协作工具和运行中消息通道。主控能力说明标为 `next_turn_inbox`。后续提交按现有 16000 字节边界选择 inbox 消息，只有纳入且获原生受理的消息才结算。其他支持协作工具的本机非 Codex 驱动采用工具收件箱或后续任务输入。
- 派发、续接、任务取消与最终交付继续经过原主控鉴权、统一并发席位和 Rust 账本。Worker 协作工具只有 `read` 和 `send`。跨机文件读写沿原配对与授权边界。原生会话互斥、稳定请求键及 UNKNOWN 原 ID 核对沿用。

## ACP 根因与修复

真实认证的 v612 隔离复现显示，两驱动在启动前均返回 `native_setting_not_available`。原生模型目录与配置回执见 `baseline-trace-cursor` 和 `baseline-trace-devin`。旧路径将目录推导出的模型 `default` 或 `adaptive` 写入，然后将原默认模型的 effort 候选写入实际菜单已变化的会话。模型写入成功后的 ACP 回执中已没有可用的 thought-level 选项。候选只应用显式设置，原生支持的默认值保持原样。

自动轮次借用已绑定的 ACP 主控上下文，工具连接和原生轮次引用同一授权绑定。Grok 的工具事件采用 `use_tool` 包装，按精确工具名、参数和原生轮次核验。Devin 的原生工具身份来自初始 ACP tool call，后续进度更新保留这份身份以核对原始调用。Devin 的会话创建和续载保留同一受限 stdio MCP 配置，回环桥通过直连 HTTP 回执。

## 验收证据

以下路径相对于候选工作区的 `_shots/distributed/`。

| 验收项 | 实测结果与证据 |
| --- | --- |
| 队友发现与点对点 | `distributed/final.json` 中 A 用同工作项队友信息寻址 B。B 的原生轮次 `01a25ab4-1b27-7dc0-ad2b-e19137b444e2` 由 `turn/steer` 收到并回报 `PRIVATE_PEER_731`。 |
| 连续求助与提议 | `HELP_731` 和 `PROPOSE_731` 在同一主控原生轮次 `01a25ab4-492c-7e92-a754-25a8eaa50f48` 获确认，主控收到提议后发出第二次 `dispatch`。批量 steer 与延迟重扫另在真实逻辑的定向回归验证。 |
| 唤醒原输入 | `verification.json` 包含 3 次真实唤醒输入。均含新事件和任务简表，省略原任务全文和重复 UUID，结果状态用 `reported`。 |
| 管理边界 | `backend-audit-fusion` 和 `fusion-peer-tools` 回归覆盖原生身份绑定、Worker 管理调用拒绝及 Peer Agent 管理动作过滤。真实 Codex 原生回读的 Worker 协作目录只含 `ra_fusion_collaborate`。 |
| lihe → sysu | `physical-final/final.json` 按原生 Worker Attempt 保存两次 Peer 读取工具回执及回报消息，签名远端 `seed.txt` 返回 `SYSU_PEER_CONTEXT_6124`，主控确认并交付。sysu 隔离 Relay 已停止。 |
| Cursor/Grok 主控 | `verify-cursor/final.json` 中 `acp/grok/c3a0b6a6-4038-4700-935d-94d448b47fd8` 真实 dispatch Codex Worker，再登记交付 51。原生 ACP 权限请求按实际工具调用审批。 |
| Devin 主控 | `provenance-devin/final.json` 中 `acp/devin-cli/darkened-decision` 使用真实原生默认模型，派发 Codex Worker 后交付 51。ACP 工具调用与正常原生审批见同目录 `acp-devin.jsonl`。 |

659 项 Node 回归、162 项契约测试、差分与静态检查通过。分类、队友列表、批量确认与具体调用的证据分别落在真实轨迹和回归用例。
