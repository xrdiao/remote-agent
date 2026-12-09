# Fusion 开放式协作候选验收

开发工作区为 lihe 的 `/home/lihe/atest/ra-fusion-open-v611`，分支 `fusion/open-collaboration-v611`。正式基线为 `d5b270eb`，产品指纹见[审计](fusion-open-audit.md)。PWA 候选资源缓存升至 v612。验收使用临时项目、独立身份和隔离账本。各用例的时序、原生证据和工具回执位于工作区 `_shots/fusion-open/`。

## 协作原语

| 原语 | 接口 | 语义 |
| --- | --- | --- |
| 派发、续接、取消及交付 | 主 Agent 的 `ra_fusion` | 使用现有 Worker、任务、Attempt 和原生会话。增量派工与原生 session 互斥可同时成立。明确的既有活跃轮次和 UNKNOWN 拒绝重新提交。 |
| 完成事件 | 默认每项独立唤醒 | 到达时主控若空闲，沿同一会话唤起。活跃时进入事件队列，可从工具回执读到。显式 `batch` 仍支持聚合，`inline` 仍支持同调用短暂等候。 |
| 通信、进展、求助、引用、状态 | 主控 `ra_fusion(action=communicate, message={op:…})`，Worker `ra_fusion_collaborate(op=…)` | 同工作项消息，保存到 Rust workbench-v2 的 events。消息 ID 由 run、work、sender、稳定请求键确定。回执 `queued` 表示已保存等待输入，`received` 表示收到明确的工具、原生轮次或显式 ack 证据。是否使用消息由原生输出或后续操作证明。 |
| 原生运行中输入 | 可核验的 Provider 入口 | Codex 使用预期 turn ID 和原生消息 ID，失败则留 inbox。相同消息已预留在本轮输入时跳过 steer。转发的内容是带来源的协作数据，引用本身不授予权限。 |
| inbox 与续接 | 工具返回，或后续同工作项 Worker 轮次 | 读取返回最多 12 条。发送方按原键重试查回同一消息，改参冲突。消息体上限 4 KiB，最多 8 个引用。每来源 10 秒最多 6 条，同收件人队列设上限。主控空闲时才创建新的原生唤醒轮次。 |
| 可选任务与交付 | `required:false` | 终态探索结果可按需采用。未提交的排队探索随最终交付关闭。已开始、停机未确认或 UNKNOWN 的原生运行仍阻断交付。 |
| 外部调用与 PWA | `fusion_submit / fusion_status / fusion_update`，Fusion 工作台视图 | 原参数与状态等待语义保留。回执及 PWA 增加消息状态，PWA 不提供额外派工或消息写入口。 |

Worker 通道按 run、工作项、绑定、Attempt 和真实原生 MCP 调用身份授予，只有非派发协作原语。Codex Peer 工具仍可在已授权宿主执行文件和终端业务，具体读写权限取任务、调用方与对端授权的交集。Peer 目录移除了远端 Agent 和 Fusion 管理操作。宿主终端与各软件的内建工具遵循既有 OS 和原生权限边界。Fusion 的扁平调度约束通过工具授权及 Worker 运行说明共同实现。

## Provider 能力

| Provider | 主 Agent | Worker 运行中消息 | 运行中输入与降级 | 本次证据 |
| --- | --- | --- | --- | --- |
| Codex | 原生后台会话 MCP | 独立原生 MCP，可与授权 Peer 文件入口同挂载 | 精确 turn steer，或工具 inbox 和续接输入 | 真实原生、消息回执及消费、原生会话复用 |
| Cursor / Grok | ACP HTTP MCP | 已持久化会话可按绑定配置协作 MCP。新建 provisional 会话沿原生创建时配置，首轮使用任务输入 | 工具 inbox 与续接，Fusion steer 暂无证据 | 隔离派发返回 \`grok_acp_authentication_required\` |
| Devin | ACP stdio MCP | 按绑定配置协作 MCP | 工具 inbox 与续接，Fusion steer 暂无证据 | 隔离派发未返回 Devin 原生模型候选 |
| Claude | Agent SDK MCP | Agent SDK MCP，保留只读 Worker 本地工具限制 | 工具 inbox 与续接，Fusion steer 暂无证据 | 代码路径及回归。lihe 隔离环境报告原生认证不可用，待 Haiku 实测 |
| AGY | ACP 原生 MCP | 当前仅主控 MCP | 同工作项续接输入可带 inbox，原生 Worker 的只读沙箱仍受 Provider 限制 | 路径审计，待真实原生 |
| OpenCode | Fusion 主控当前未注册 | 当前无独立 Worker 协作 MCP | 新轮次输入可带同工作项 inbox。本机和远端由既有 OpenCode transport 启动 | 路径审计，待真实消息投递 |

## 实际注入对比

`_shots/fusion-open/actual-injection-comparison.json` 从隔离运行的 Codex App Server 线上 RPC 提取。保留了实际 profile 文本、逐轮输入完整文本、原生实际列出的工具描述与 schema，以及关联会话、消息请求 ID。原始记录见各实验目录的 `native.jsonl`。这是 RA 向 Codex 注入的内容，Codex 服务端内建提示词不在该接口的观察范围内。

| 位置 | 正式基线实际内容 | 候选实际内容 |
| --- | --- | --- |
| 主控 profile | 「一次 dispatch 派发所有独立子任务」，要求一次 deliver，含额外证据读取策略 | 「工作台提供原生资源和任务状态、派发、会话续接、消息、取消与交付。协作方式由你依据用户目标和项目说明决定。」 |
| 主控首轮 | 「直接执行用户目标。独立任务一次派发，已有资源如下。」 | 「用户目标与授权资源」及目标和能力数据 |
| 主控唤醒 | 「片段足够时直接核对，随后一次 deliver，否则补做。」 | 「Fusion 协作事件。以下为事件数据和结果引用。」及事件、任务结果和引用 |
| Worker 首轮 | 角色规则末尾含「逐项报告验收证据、未完成项和需处理问题，等待主控验收」 | 目录、读写范围、原生审批、派发权限和工作区纪律，另给用户目标与参数 |
| Worker 续接 | 「未列出的范围和完成标准保持，仅处理本次变化。」 | 「同一任务续接，以下包含本轮输入及变更字段。」 |
| 工具描述 | `Dispatch independent Workers in one call`，`Deliver once` | 描述动作和参数，提供可选 `wake` 与明确的通信回执语义 |

## 对照开销

同一工作目录模板、Codex GPT-6.2-Sol low、相同用户输入，以及相同外部状态观察方式。两次均独立核对并交付 124。下表从 `baseline-capture` 与 `candidate-capture` 的原生记录计算。

| 指标 | d5b270eb | 候选 |
| --- | ---: | ---: |
| 原生协作 MCP 工具调用 | 2 | 2 |
| 主控事件唤醒 | 1 | 1 |
| 外部带超时状态等待 | 2 | 2 |
| 主控重复 sleep / 轮询 | 0 | 0 |
| 较晚 Worker 结束到唤醒轮原生受理 | 2.524 s | 2.482 s |
| 提交到交付 | 29.666 s | 38.478 s |

候选的端到端样本多 8.812 s，主要差异发生在原生模型轮次，单次对照不能支持提速结论。长短任务非对称验收另给出更直接的协调时间证据。

## 真实验收证据

| 项目 | 可核验结果 |
| --- | --- |
| 1 短结果先反馈 | `messages2` 中短 Worker 结束后 2.495 s 主控的下一轮获原生受理，距离长 Worker 停止还有 32.377 s。 |
| 2 运行中追加派发 | 同一用例中长 Worker 停止前 24.174 s，主控追加了独立的 alpha 最小值任务。 |
| 3 Worker 求助及引用 | `QA_HELP` 来自正在执行的 beta Worker，携带 `beta.txt` 引用。 |
| 4 接收和使用回信 | 主控发出 `QA_REPLY=31`，Worker 原生轮次 `01a25a79-8d06-76d3-b908-46c7850c1589` 的 MCP 工具回执与最终结果均可核实。两条消息的 ID、收件人及收件原生轮次在 `messages2/final.json`。 |
| 5 原会话续接同任务 | 会话 `01a25a79-8c35-7a21-830e-4e690932ee7c` 在不同原生轮次内做了 alpha 小计及最大值复核。 |
| 6 原会话承担新任务 | 同会话另做最小值与计数任务，独立任务 ID，`session_route=reused`。 |
| 7 空闲唤醒 | `messages2` 主控退出首轮后由原生事件接续，空闲期间无主动轮询。 |
| 8 可选探索真实停止 | `optional/final.json` 记录必需结果、`cancel_task`、可选原生轮次终态与最终交付时间，停止先于交付。 |
| 9 跨机、权限、UNKNOWN | 本机原生接收回执故障注入见 `unknown-final`。原生断线后恢复同一个 Attempt、Thread 与 Turn。lihe 两个原生 Worker 通过隔离试验签名直连 sysu。读写边界、补丁、命令、原请求查回见下节。 |
| 10 原生完整注入 | `actual-injection-comparison.json` 包含双侧首轮、唤醒轮、续接轮、实际工具目录。代码另审计传统注入路径及 Provider 附加说明。 |

开放条件只提供读取两个项目文件、报告数字及总和的用户目标和授权资源。主控自主选择派两个 Worker，原生同一主控轮次完成交付，结果 124，耗时 30.050 s。验收按目标结果判定，无协作结构门槛。证据为 `open-ended/final.json`。

## lihe ↔ sysu 隔离签名直连

分离源和目标的 Relay、身份、授权根与账本。工作区以外路径返回 `relative_path_required`，只读 Worker 的目标写入和未授权目标各被拒绝。目标文件创建只发生一次，测试代理丢弃唯一成功回执，源端 Worker 收到 `UNKNOWN`。使用同一原请求 ID 查回目标操作 `182baa94-8e6b-4ceb-a40e-53bed9abdaaa`，继续按真实哈希补丁并执行 `cat proof.txt`。目标文件 SHA-256 为 `d9abb9bbe591cd0717d940f26a15c41777b72fa84ef204540086ac1de16c5af3`。拒绝用例未创建文件，根外哨兵保持原内容。源记录 `_shots/fusion-open/physical-verified/`，目标独立证据摘要 `_shots/fusion-open/sysu-peer-verification.json`。源端两 Worker 的原生轮次重叠 17.073 s，独立核对后于 79.68 s 完成交付，共 13 次 Worker Peer 工具调用。另在单 Worker 席位的隔离 Relay 实测，两项一次登记，第二项记录实际席位等待且在首项原生结束后才受理，见 `capacity/final.json`。Worker 管理动作拒绝另有回归门禁。

## 原生运行中 steer

`steer-final/native.jsonl` 记录 Worker 的求助在主控轮次 `01a25a7d-4636-7630-8b76-115f44f1331c` 运行时通过原生 `turn/steer` 受理。主控随后回复并追加派发。Worker 通过同轮 inbox 读取回信并在原生结果中引用原文。由于该用例未发送 ack，消息投影保持 queued，消费事实由原生工具和输出验证。在另一组 `messages2` 用例中，Worker 显式 ack 后投影为 received。 最终候选复测 `steer-worker` 的双向原生插话均获受理。主控轮次为 `01a25a7f-2278-75f2-bb78-f02197f2783e`，Worker 轮次为 `01a25a7f-5a07-7af2-b24c-30415791d3c3`。两条消息均有原生回执，Worker 最终结果使用了 `QA_REPLY=31`。

Cursor 和 Devin 的隔离能力探测均发现原生传输，但派发分别卡在认证和原生模型目录。两者未创建 Worker，详见 `acp-native/final.json`。AGY 和 OpenCode 在 lihe 隔离环境中的原生探测不可用。

## 自动化检查

Node 完整回归 657 项、契约 162 项、Rust 2 项、差分和静态门禁通过。具体日志见 `_shots/fusion-open/`。各 Provider 的原生支持以本次实测矩阵为准。
