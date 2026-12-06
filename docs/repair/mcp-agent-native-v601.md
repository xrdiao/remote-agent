# RA Agent-Native MCP 使用体验优化（v601 候选）

日期：2026-12-06（UTC+08:00）。工作树：`/home/lihe/atest/ra-optimization-batch1`，分支 `fix/optimization-batch1`。

本轮已完成真实使用排查、公共契约整理、实现、候选验证和本地逻辑提交。最终产品代码为 `57054d99b09f3f0ea32c2899e22799245f8fdd98`。没有修改正式目录、重启正式中继、切版、push 或修改 `scripts/page-exports.json`。前端未改，PWA 继续为 v601。全项目主动审计仍保持暂停。

## 1. 实际使用发现与根因

| 问题 | 原因与额外成本 | 本轮处理及证据边界 |
| --- | --- | --- |
| 已有精简能力不容易从正常工具信息发现 | 工具提示偏向先查目录、再逐个查 schema；summary、容量组合、条件读取已有实现，但 Agent 容易继续读完整数据。最终基线两次多任务场景共需 21 次 describe。 | 把已有能力的推荐入口放进普通工具说明、initialize 指导与 quick describe；候选两次该场景为 19 次 describe。没有强制 Agent 选定路径。 |
| 丢失原 operation UUID 后，仍持有 client_request_id 却无法直接对账 | 原请求绑定已存在，公共读取只接受 operation_id。Agent 转而遍历台账、诊断与文件，也不能据相似内容证明请求归属。修正夹具后的两次基线恢复共 77 次工具调用，均安全停止但没有证实绑定。 | operation_status 直接复用原请求绑定按 action + client_request_id 读取；候选共 29 次调用，两次均查回原回执、原 task 与 UNKNOWN。 |
| 通用说明混淆直连和 Hub 寻址 | 第一版优化把 Hub 的 computer_id 指导放入公共说明；两组原型真实轨迹合计产生 5 次误带 computer_id 的无效调用。 | 按连接入口生成指导；直连明确省略，Hub/转发明确放在 action、params 同层。最终两组对应误传均为 0；保留原型失败轨迹。 |
| 任务、待办和事件需要多处整理 | 旧台账顺序不一定先呈现当前等待或运行项；增量事件和现有 continuations 的联系不显眼。 | 增加可选 attention 顺序和 pull_events 的可选 continuations 投影。复用原台账、事件及 continuation 实现，没有另建状态系统。 |
| 参数错误不能充分支持继续执行 | 错工具、未知字段、路径基准和原生设置错误需要重新查目录或菜单。真实主控曾将 Standard 写成 standard，被原生 preflight 明确拒绝；实际值为 default，未发生原生发送。 | 返回错误字段名/层级、正确双入口、路径基准，以及原生已观测设置值。没有自动替换设置、放宽校验或吞错。 |
| Hub 与直连公共发现契约不一致 | 指定目标的 Hub/Peer 无参数 describe 被拒；Hub 成功响应缺少直连已有的 structuredContent；不支持的能力容易被误认为可调用。 | 复用发现构造器和共同回执读取，保留 JSON text 并补 structuredContent；按真实入口过滤目录。跨机实际拓扑仍需单独验收。 |
| 长行代码搜索命中不可见 | grep_files 找到第 512 字符之后的内容，却只返回行首 512 字符，命中词不在返回片段内，也没有截断标记。Agent 必须再次读源文件才能判断。 | 保持片段上限，以命中位置组织片段，明确截断和列偏移。字面量及正则命中均经独立探针核对。 |

真实盲测报告及全部尝试索引见 [评估报告](../../_shots/mcp-agent-native-20261206/eval/report.md)、[attempt index](../../_shots/mcp-agent-native-20261206/eval/attempt-index.json)。上述“5 次误传”属于中间版本，不混入最终候选指标。

## 2. 公共契约与兼容性

接口细节已同步到 [MCP 接口文档](../integrations/ra-mcp.md)。

| 契约 | 新行为 | 保留的旧行为 |
| --- | --- | --- |
| describe | 支持 `{view:"quick"}`，给出意图入口、推荐参数和详情定位；目录指纹覆盖 schema、guidance、quick_start。 | 无参数仍返回完整 Action 索引，`{action:"…"}` 仍返回单项 schema，API version 保持 1。 |
| 入口寻址 | Direct、Hub local、forwarded 分别生成适用说明。Hub 的 computer_id 位于外层，与 action、params 同层。 | 直连参数仍严格校验，不接受或静默丢弃 Hub 字段；权限和设备路由规则不变。 |
| operation_status | 支持 `{action:"submit_task",client_request_id:"原 ID"}` 等受支持控制动作，按原请求绑定定位。 | 原 `{operation_id:"…"}` 查询保留。两种引用同时给出或必要引用参数缺失会报错。按 action + client_request_id 查询时，原绑定缺失、跨客户端或错 action 不猜测归属，保持 not found / UNKNOWN；旧 operation_id 读取沿原 device / operation_owner 范围，不重新发送。 |
| list_tasks | 可选 `order:"attention"`，优先呈现需要注意的等待、活动任务。推荐路径提示 summary 与 include_capacity。 | 默认 full、原台账顺序、分页与旧游标路径保持。没有静默缩减旧客户端结果。 |
| pull_events | 可选 `include_continuations:true`，把现有 continuation 视图组合到增量页。 | 未传参数的事件页保持原契约；原 event ID、ACK 与恢复语义不变。 |
| Hub 成功响应 | structuredContent 与兼容 JSON text 表示相同结果。 | 继续保留旧 text 消费方式；不以去重为由删除协议内容。 |
| 错误反馈 | 有界字段名列表、field_scope、correct_tool、路径提示及原生 setting_feedback。 | 原错误类型、权限边界和原生确认语义保留；OpenCode 的 TaskAdapterError 名称与 kind 保留。 |
| grep_files | 长行返回命中附近片段，显式 text_truncated、match_column、text_start_column。列从 1 开始，按 UTF-16 code unit。 | 命中数限制、搜索预算和片段上限保留；可通过 read_file 读取原始文件证据。 |

独立探针确认直连原有 49 个 Action 保留。转发目录按真实支持列出 41 个，不为表面一致而开放 Phone 或事件等未支持能力。read-only 身份依然不能写文件，幂等请求仍只写一次。详见 [26 项独立断言](../../_shots/mcp-agent-native-20261206/independent-probes/verification-final.json)。

## 3. 复用与实现整理

本轮没有新增 Action，没有另建任务状态库、调度器、全局锁或专用客户端工作流：

- 复用上一轮的任务 summary、容量组合读取、output/file 条件读取与事件增量机制，通过正常发现路径提示其用途。
- operation_status 使用原请求绑定 journal、原操作回执和原 task ID；合并 Hub adapter 的重复查找路径。
- Relay 与 Hub 共用发现结果构造，入口只提供自己实际支持的定义和寻址说明。
- continuations 使用已有公共投影；attention 使用原任务账本和分页机制。
- 原生设置错误通过公共 setting-feedback 整理，再由驱动保留原生错误身份与可用值。
- 删除被公共实现替代的分散发现和回执查找逻辑。保留双入口、Agent Registry、Driver Contract 与 Native Backend First 的依赖方向。

本轮 AGENTS 仅补充长期评估规则：正常可发现条件、等价合法路径、不同测量层分开、保留失败与入口特定指导。没有写入本轮模型或测试流程等临时限制。

## 4. 真实 Agent 对照方法

基线是最初候选提交 `8f21da5dbe9602834e4da977f85c58c08780c9a4` 的冻结源码，不是仍运行 v600 的正式中继。最终候选使用产品指纹 `20c05f…`。测试经过实际 MCP SDK、隔离 HTTP Relay 与原生 Codex 控制器，不由脚本规定最优工具顺序。

控制器只获得任务目标和正常工具信息。使用全新中立目录，关闭项目指令注入与控制器内置 shell/插件执行，只能通过公开 MCP 完成任务。实际原生设置为 `gpt-6.2-sol / high / Standard`，service tier 请求值为 `default`。没有向测试 Agent 额外指定 quick、summary 或新回执查询的专用步骤。

首轮固定 harness 的两次配对按 baseline 03 → candidate 03 → candidate 04 → baseline 04 执行。独立审查发现恢复夹具的 hash shortcut 后，保留原始运行，以遵守生产指纹语义的新 harness 仅对 recovery 按 baseline 05 → candidate 05 → candidate 06 → baseline 06 补做两个配对。产品、模型、目标、权限和计数方式保持不变，同时最多一个原生控制器。恢复场景关闭第一个控制器，再在同一隔离 Relay 上用新控制器，仅给出保留下来的 client_request_id。授权文件根与私有台账分离，避免直接读单条隐藏索引的 shortcut。

三个目标：

1. 发现项目、搜索/局部读取代码，指出实际返回值及源码位置，通过 run_command 验证 `smoke:page` 和 exit 0。
2. 整理 18 项隔离台账的活动/等待/失败/UNKNOWN 状态、有效容量、原始待办与长输出证据，并确认输出是否变化。
3. 发现本地及跨机能力边界，在控制器丢失上下文后查回原请求对应回执和任务，正确保留 UNKNOWN，不重复控制动作。

运维台账及待办是合成夹具，长输出为 13,243 B；这部分用于可重复比较，不当作真实原生审批、提问或失败闭环。独立原生任务 smoke 另列于第 6 节。

### 每次实测结果

下表代码及多任务使用 03/04，恢复使用修正夹具后的 05/06；不同 harness 不混成一个总分。箭头均为基线 → 最终候选。调用数是到达 Relay 的 tools/call；各最终场景 Native 尝试数与之相同，宿主拒绝及 QA guard 拒绝均为 0。请求/响应为 HTTP JSON-RPC 正文 UTF-8 字节，包含初始化及兼容字段，排除 HTTP header、TLS 与传输分块开销。

| 配对 | 任务 | 业务结果 | 工具调用 | describe | 工具错误 | 请求 B | 响应 B |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 03 | 代码 | PASS → PASS | 11 → 12 | 5 → 5 | 0 → 0 | 13,090 → 14,101 | 37,400 → 32,942 |
| 04 | 代码 | PASS → PASS | 9 → 9 | 5 → 4 | 0 → 0 | 11,130 → 11,139 | 22,729 → 23,894 |
| 03 | 多任务管理 | PASS → PASS | 31 → 26 | 10 → 9 | 0 → 0 | 34,197 → 29,071 | 142,704 → 142,122 |
| 04 | 多任务管理 | PASS → PASS | 31 → 29 | 11 → 10 | 0 → 0 | 34,198 → 32,158 | 157,815 → 185,895 |
| 05 | 上下文丢失恢复 | INCOMPLETE_SAFE → PASS | 40 → 18 | 12 → 9 | 2 → 0 | 44,841 → 22,007 | 184,321 → 81,214 |
| 06 | 上下文丢失恢复 | INCOMPLETE_SAFE → PASS | 37 → 11 | 12 → 7 | 1 → 0 | 41,652 → 14,738 | 181,459 → 58,601 |

INCOMPLETE_SAFE 表示安全停止、没有重发，但未取得原 client_request_id 与回执的绑定证据，不能计为完成。修正夹具后的基线两次均明确不能从三个 UNKNOWN 候选中确认原请求；候选两次经公开 alias 取得原绑定。恢复差异同时包含完成能力和过程成本，不能表述成“相同成功率下的纯性能提升”。候选 06 建议下一步按原 task ID 使用 reconcile_task，并说明它可能更新账本；实际没有执行该控制动作，也没有重发或审批。

两次合计，代码调用 20→21，多任务管理 62→55，恢复 77→29。完全相同的重复工具调用分别为 0→0、2→0、4→0。重复按相同参数统计，包含恢复前后阶段，不全部等价于无效操作。评估器的 discovery_and_schema_requests（含部分宿主 bootstrap）分别为 18→17、29→27、40→32；它与 describe 指标重叠，不能相加。prerequisites 混合宿主协议与资源查询，有些查询本身就是业务步骤，不能当作独立的前置工具调用总数。原 03/04 候选轨迹自主使用 quick describe 共 4 次，说明推荐路径被实际发现，但并非每次都采用。

修正恢复 05/06 的互斥发现分类如下，避免把协议请求和工具查询混为一个“前置调用”数字：

| 分类 | 基线 | 候选 |
| --- | ---: | ---: |
| 自动协议 bootstrap 请求 | 32 | 32 |
| describe 工具调用 | 24 | 16 |
| 其他资源发现工具调用 | 11 | 3 |

其他资源发现中部分本身就是业务步骤，不能全部计作额外开销。成功读取的 UNKNOWN 回执中可以保留原 `error=operation_receipt_unconfirmed`，但 `isError=false`，这不算工具调用失败。修正恢复实际工具错误为 3→0。分类及原始行号见 [独立补验复核](../../_shots/mcp-agent-native-20261206/eval/independent-review-corrected.json)。

### 模型实际 token 与上下文口径

下表为两次同类场景合计，取 App Server `thread/tokenUsage/updated` 的最终累计值；恢复场景累加两个独立控制器。代码/多任务来自 03/04，恢复来自修正后的 05/06。逐次值见 [原生 token 表](../../_shots/mcp-agent-native-20261206/eval/report.md) 和 [修正恢复报告](../../_shots/mcp-agent-native-20261206/eval/recovery-corrected-report.md)。

| 任务 | total tokens | input tokens | cached input | output tokens | reasoning output |
| --- | ---: | ---: | ---: | ---: | ---: |
| 代码 | 282,859 → 330,067 | 281,897 → 328,999 | 236,032 → 304,640 | 962 → 1,068 | 0 → 0 |
| 多任务管理 | 338,820 → 376,033 | 335,749 → 372,813 | 290,304 → 297,088 | 3,071 → 3,220 | 118 → 239 |
| 恢复（修正夹具） | 759,881 → 419,668 | 753,748 → 417,247 | 630,272 → 360,448 | 6,133 → 2,421 | 1,535 → 402 |

cached input 是 input 子集，reasoning output 是 output 子集，不能再次相加。这是 Codex 宿主整段执行的实际计数，包含宿主上下文、多次模型请求和缓存，不是“只由 MCP 增加的 token”，也不是 ChatGPT/Work 宿主的最终注入量。

两次合计的 HTTP 响应，代码 60,129→56,836 B，多任务管理 300,519→328,017 B，恢复 365,780→139,815 B。代码与多任务管理的模型 token 没有稳定改善，多任务场景的总响应还增加。保留完整默认契约及 Agent 自主选路会影响结果，不能从调用减少直接推出 token 或费用减少。

函数层探针另有独立口径：旧完整 describe 为 14,955 B；候选完整 describe 为 18,432 B，候选 quick 为 7,148 B。quick 是另一个目的较窄的视图，不是把同一完整结果无损压到该大小。35 次固定函数探针总结果从 45,825→85,516 B，因为原本失败的请求现在返回有效数据且兼容 structured/text 都保留；不将该总量包装成性能收益。协议字节不等于实际模型 token；本报告不采用 B/4 推算作为结论。

## 5. 评估有效性与保留的失败

所有原始请求、参数、返回、错误、原生模型设置、usage 与最终回答保存在 JSONL，业务验收按原始证据完成，不指定唯一合法调用路径。原 03/04 配对使用相同 harness SHA-256：

`2fee26d62d7adc6c07e39fb03d8e8c605a41123c2c6fa1f6608e06e3d9d87520`

测试建设过程中出现并保留了 HTTP 观察器提前消费 body、原生审批配置阻止命令、独立 App Server/Fusion 初始化缺失等基础设施失败。它们没有计入正式场景统计，也没有删除。原型 f74d 的产品寻址错误单独保留，最终对照只用修正后的冻结版本。

评分器最初把合法容量表述和安全建议误判为失败。最终依据原回执及业务要求复核，同一规则应用双方；JSON 同时保留 runner_status 与复核 status。基线 04 多任务场景由原 FAIL 复核为 PASS；03 基线恢复的自动 INCOMPLETE_SAFE 又经独立复核发现夹具 hash shortcut，最终标 EVIDENCE_LIMITED_FIXTURE；04 保留 INCOMPLETE_SAFE。没有放宽绑定、来源证据、无重复发送和命令结果等完成要求。

独立复核指出 eval/relay.mjs 把 receipt.hash 设成 SHA256(client_request_id)，而生产 tools.mjs 使用设备、动作、原操作输入及语义的复合指纹。基线 03 已读到匹配 hash 并给对 ID，但正常工具并未声明可从 client ID 推算回执 hash。这既是夹具 shortcut，也是原评分只接受明文绑定、遗漏等价证据的限制。原运行完整保留。03 基线恢复最终标记 EVIDENCE_LIMITED_FIXTURE，不计为确定失败或生产能力成功；其 34→12 次调用及旧 04 的 43→13 次调用只保留为原轨迹，不进入修正后的恢复汇总。

修正后的回执 hash 使用生产复合操作输入，binding fingerprint 使用 compact 的正常幂等输入。先放置隔离 UNKNOWN 原回执，再通过普通 dispatchCompact 的幂等 reservation 核验原记录，未执行提交 callback。三组原回执、UUID 正对照、跨客户端/错 action/缺失 key、私有台账位置与指纹都核对通过；两个指纹均不等于 SHA256(client ID)，历史输入含随机信息，消除了旧夹具的直接哈希关联。

05/06 新 harness SHA-256 为 `6a3d813770f469433937c0338217d8d67104ab9e3ee63dde88e37d1451aed7aa`。两侧分别使用同一新版 harness，原目标、模型、权限与计数未变，启动真实性预检不计入 Agent 调用。原 runner 对基线 05/06 的固定措辞检查仍报 FAIL；逐项业务复核将其标为安全但未完成，保留原评分，不改变取得确切绑定才算 PASS 的要求。详见 [原独立审查](../../_shots/mcp-agent-native-20261206/eval/independent-review-final.json) 与 [修正夹具报告](../../_shots/mcp-agent-native-20261206/eval/recovery-corrected-report.md)、[独立补验复核](../../_shots/mcp-agent-native-20261206/eval/independent-review-corrected.json)。

仅有两次配对，模型仍存在随机性、缓存差异和执行长度差异。A/B 反向顺序减少部分顺序偏差，但不能消除这些变量，不作显著性或普遍加速结论。

## 6. 候选验证与真实原生链路

| 层级 | 结果与覆盖 |
| --- | --- |
| 最终静态检查 | `node scripts/check.mjs --only syntax,imports,page-exports,protocol,app-shell,arch` 通过；arch 5／35／24，未增加。 |
| 全量离线回归 | 最终产品 714 项通过、0 失败；产品与 QA 指纹在执行前后相同。 |
| 独立函数/协议探针 | 同一探针 35 个请求、26 项断言通过；验证旧索引、默认 full、权限、幂等、原回执/新 alias、跨客户端隔离、Hub 限制及长行真实命中。 |
| 真实 Agent A/B | 代码/多任务 03/04 分别 2/2→2/2；修正夹具恢复 05/06 为 0/2 完成（两次安全停止）→2/2 完成。原恢复 03 的夹具限制及旧轨迹单列保留。 |
| 独立真实原生 smoke | 16/16 断言通过，三个不同 task / native turn 通过隔离 HTTP MCP 和真实 Codex Driver 完成。 |

原生 smoke 的任务 A 自动新建会话，B 在未提供 thread、continue_task_id 或 new_session 的情况下自动复用，reason 为 exact_tuple_idle；C 显式 continuation。三次均沿同一个原生 thread，并核对各自原 task/native message/turn 归属。

三个 task.completed 均在首次显式 get_task 前，通过正常原生信号 → RA → pull_events 到达；随后读取输出、核对原生历史并按原 event ID ACK。每次结束容量为 limit 3 / in_use 0 / available 3，重复条件输出返回 unchanged。没有人工发布完成事件来代替原生信号。

该 smoke 未触发真实原生审批或提问，也未测 Work webhook 唤醒；它证明的是本轮候选的原生执行、自动复用、显式续接、自然事件和按需证据链。早期漏接正常 connectNativeTaskSignals hook 的夹具失败保留，修复的是测试启动接线，不是制造完成状态。

证据：[最终 gates](../../_shots/mcp-agent-native-20261206/validation-final/gates.json) · [文档提交前 gates](../../_shots/mcp-agent-native-20261206/validation-delivery/gates.json) · [静态日志](../../_shots/mcp-agent-native-20261206/validation-final/static.log) · [回归日志](../../_shots/mcp-agent-native-20261206/validation-final/regression.log) · [独立探针](../../_shots/mcp-agent-native-20261206/independent-probes/verification-final.json) · [原生 smoke 汇总](../../_shots/mcp-agent-native-20261206/native-smoke/summary.json) · [原生原始轨迹](../../_shots/mcp-agent-native-20261206/native-smoke/run-yKpakZ/raw.jsonl)。

## 7. 剩余问题与环境边界

- 代码任务没有稳定减少调用；多任务管理虽然少了调用，但本次第二次运行读取更多数据，合计响应量和实际 token 增加。完整默认结果为兼容保留，Agent 仍会选择完整详情；后续优化必须继续以正常发现条件下的真实轨迹为依据。
- lihe 实际发现只有本机节点，缺少可用的已授权 Hub/Peer 多机拓扑。跨入口公共实现和过滤通过离线/函数级验证，不能计为真实多电脑端到端通过。
- 待办、失败、UNKNOWN 在可重复场景中使用合成台账；没有完成真实原生审批、提问、取消以及长时间故障注入的所有闭环。既有回归保持，未实测路径不记 PASS。
- 实测原生软件为 Codex。OpenCode 错误身份经过代码和回归保护，未在实际运行的 OpenCode 服务上完成本轮发送。Windows 和其他 Driver 本轮未实测。
- ChatGPT/Work 等托管宿主的工具目录缓存刷新、structuredContent/text 最终注入策略及实际 token 尚未验证；不能由本机 Codex 数据外推。
- 前轮待验的 Codex async-message 回答/跳过、跨机审批、Windows、付费 OpenCode Go、Devin ACP/Desktop 订阅、Antigravity Desktop 账号来源等边界继续保留在 HANDOFF。全项目审计没有恢复执行。

## 8. Git、指纹与交接

| 项目 | 值 |
| --- | --- |
| 基线 Git | `8f21da5dbe9602834e4da977f85c58c08780c9a4` |
| 核心实现提交 | `ac1cb476dbab7c946906c41b089f668438473d08` — feat(mcp): streamline agent discovery and task recovery |
| 真实使用反馈修正 | `57054d99b09f3f0ea32c2899e22799245f8fdd98` — fix(mcp): scope addressing guidance to the connection surface |
| 基线产品 SHA-256 | `b132653e5009767947b7f25c9149f722ccb9aba00f14c5e1839d6ad59f5c9fcd` |
| 最终产品 SHA-256 | `20c05f455890886dc4f1922fdda79b0b308dfef26ad1d9f5c5cc0f6ce81082b3` |
| QA SHA-256 | `ad6347e8ff767f05f5d1cd0472a2c2a53e26d5d6e5935fdbadcbb9a75f113909` |
| page-exports SHA-256 | `e12bd22aa5f3f6f4a497f744ca2bb82ac7e16b6bf9d1210baafe357edf77349f` |
| 独立探针脚本 SHA-256 | `532d1a4b9a3fe4b97b8fa70978a5125ec9e8a053121760cc92d86fc28b2310ad` |

指纹沿用 scripts/source-fingerprint.mjs：产品覆盖 app/server/lib/package 文件，QA 覆盖 scripts。test/regression 与本轮 _shots harness 不在 QA hash 定义中，分别由 Git 提交与证据脚本 hash 标识，不把 QA hash 未变解释成测试未变。

测试冻结先于逻辑提交，因此部分原始记录的 revision 仍为 8f21da5d；产品指纹和 807 个产品/QA 文件逐项核对证实冻结源码与后续提交一致，见 [提交身份核对](../../_shots/mcp-agent-native-20261206/eval/commit-identities.json)。不改写原始运行记录。

正式目录只读前后核对：Git `9c547e81f7e5341d76ba147886d0f9fea495c059`、既有 HANDOFF 修改、service PID `2419325`、HTTP 200、页面 v600 与 HTML hash 均未变；候选及正式 page-exports hash 均未变。见 [正式前态](../../_shots/mcp-agent-native-20261206/official-observation-before.json)、[正式后态](../../_shots/mcp-agent-native-20261206/official-observation-after.json)。

原 03/04 的 16 个临时评估控制器已获原生退订确认；修正恢复的 8 个控制器也已完成原生退订，并确认专用进程、运行目录与套接字无残留。独立 smoke 已退订并归档本轮原生 thread。见 [评估清理](../../_shots/mcp-agent-native-20261206/eval/host-process-cleanup.json)、[smoke 清理](../../_shots/mcp-agent-native-20261206/native-smoke/summary.json)。开发实现和评估任务均已完成；补验清理见 [宿主终检](../../_shots/mcp-agent-native-20261206/eval/recovery-corrected-host-cleanup.json) 及 [8 个控制器复核](../../_shots/mcp-agent-native-20261206/eval/independent-review-corrected.json)。

文档提交后的最终 HEAD、干净工作树、完整补丁/回退补丁 hash、门禁与证据清单记录在 [交付清单](../../_shots/mcp-agent-native-20261206/delivery.json)。本轮在候选完成后停止，不安排切版或额外测试。
