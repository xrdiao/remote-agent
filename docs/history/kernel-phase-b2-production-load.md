# B2 正式部署追溯与压测（2026-12-07）

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](../refactor/core-unify.md) 与 [驱动接入](../refactor/adding-an-app.md)。

> 历史阶段记录。当前运行边界见 [Core 统一](../refactor/core-unify.md) 和 [内核契约](../refactor/kernel-contract.md)。

按顺序执行。第一步通过。第二步初测触发停止条件，lihe 按规则回退。用户确认这类跨时点席位差异可以继续核验，第二步补测已通过。第三步 NUC 正式灰度和两类原生回测已通过，sysu 未部署。下文保留初次停止、回退及复测的时间线。

## lihe 正式部署追溯

正式目录 `/home/lihe/adxr_ws/src/remote-agent` 已在空闲时干净检出 `672584091550542ec7adb749d1e13c53b450eeec`。2026-12-07 21:21:04.156（UTC+8）核验的产品 SHA-256 为 `54e975b023b57d1f10c12c56a6d3244d11aa177577123fbfdfa900eceb8353d2`，与候选冻结提交一致。

切换前产品 SHA-256 为 `f07ca147bf5e37af49e28bd2fc7941a35b68d13a402c695885189e2abd34ba9b`，差异涉及六个 PWA 样式和静态资源文件。旧工作区及暂存状态保存在 Git 引用 `refs/ra-deploy/lihe-pre-67258409`。relay 在零活动 Task 时重启，PID 变为 `4002040`，六项静态检查通过。kernel PID、启动代次和 cutover 状态文件保持一致，压测开始前为 kernel 模式。回退后正式目录仍为该提交，工作区干净。

## lihe 正式压测首轮

任务仅使用 `~/atest/ra-b2-readonly-load-20261207` 合成项目中的两个只读文件。文件清单及 SHA-256 前后一致。OpenCode 在无仓库元数据的目录中原生会话创建超时，给临时项目复制了另一合成项目的空 Git 元数据，并重新设为只读。OpenCode 后续实际使用 1.18.4 免费模型，独立临时服务已停止。

| 驱动 | 实际使用的模型和档位 | 已建 Task | COMPLETED | CANCELLED | FAILED | UNKNOWN | 原生消息 ID |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Codex | `gpt-6.2-sol` / `low` | 7 | 5 | 2 | 0 | 0 | 7 |
| Cursor | Auto，原生值 `default`，该模型无独立推理档位 | 5 | 3 | 0 | 0 | 2 | 3 |
| Devin | SWE-2，模型值 `swe-2-high`，独立 `thought_level=medium` 已原生读回 | 4 | 3 | 0 | 1 | 0 | 3 |
| OpenCode | `opencode/big-pickle`，免费 | 5 | 3 | 1 | 0 | 1 | 4 |
| 合计 | | 21 | 14 | 3 | 1 | 3 | 17 |

四个驱动均覆盖新建及复用。Codex 三个 Task 占满三席，另一 Task 排队，在重启后由原 ID 自动派发。Codex 实际产生只读 `cat corpus/detail.txt` 审批，停止条件触发时尚在等待，随后取消。OpenCode 运行中取消已确认。17 个有原生消息的 Task 绑定不同原生 ID，观察到的重复派发 0。本轮未达到每驱动 15 个、合计 60 个。

两条 Cursor `UNKNOWN` 均停在 `submit_preflight`，没有原生消息 ID。第一条填了标签 `auto`，第二条填了正确模型值 `default` 但追加了 Auto 未暴露的独立 Low 设置。OpenCode 一条 `UNKNOWN` 停在 `creating`，没有会话或原生消息 ID。Devin 第一次试填 `swe-2-medium` 被原生设置拒绝，之后改用实际模型值加独立推理设置。上述原始记录均保留，未按不确定结果重发。

| SIGKILL 场景 | 时间（UTC+8） | 到新 boot generation 的 `hello` |
| --- | --- | ---: |
| OpenCode 有 Task 在运行 | 21:27:45.905 | 1.238 秒 |
| Codex 三个席位运行，第四个 Task 排队 | 21:28:22.266 | 1.376 秒 |

两次恢复期间 relay PID 和切换状态均未变。

## 首轮影子差异与回退

21:30:02.243（UTC+8）的自动影子检查中，两侧各有 15,119 个对象，账本读取错误为 0。唯一差异为 Devin Task `9a9b4e06-d0d7-4df3-94ba-4617ba8df2df` 的席位占用。内核盘点把它记为 `RUNNING` 并占席，relay 的即时席位视图已无该 Task，总占用为 4 对 3。Task 的完成更新时间比报告时间早 143 毫秒，状态诊断记录的完成转换比报告早 40 毫秒。时间线符合任务结束跨过两个采样点的情况。该解释保留为待复现假设。

护栏于 21:30:02.299 暂停新建，停止提交。合并因仍有活跃 Task 暂时阻塞，随后仅取消两条本轮合成 Codex Task，均收到原生中断确认。21:30:47.473 回退完成，逐条核验导出合并的 22 条 Task、25 条 Operation、25 条请求键均完整并归 relay 所有。22 条 Task 包含压测前仍由 kernel 持有的一条灰度冒烟 Task。没有重新切换。

回退后首个 `kernel_gray_status`（21:31:42.492 UTC+8）显示 `mode=relay`、`cutover_at=null`、kernel 可用。relay 持有 Task 443、Operation 8,407、请求键 6,283，kernel 三类均为 0。最近 24 小时影子差异 1，重复派发计数 0，kernel 当前用户服务激活周期重启 3 次，其中两次来自本轮。各驱动 kernel Task 均为 0，账本读取问题为 0。NUC 压测与灰度未启动，没有采集 NUC 状态。

证据在 `_shots/kernel-phase-b2-gray/load/`，包括 `checkout.log`、`sigkill-running.json`、`sigkill-queued.json`、`failed-shadow.json`、`safety-stop.json`、`lihe-task-summary.json`、`divergence-and-unconfirmed-traces.json` 和完整 `lihe-final-status.json`。

## lihe 正式续测

首次恢复后又捕获一条 Devin Task 跨时点差异。先读到的 relay 账本为 `RUNNING`，后读到的 kernel 账本已经为 `COMPLETED`，最终两侧席位相同。该 Task 更新时间早于报告 249 毫秒，稳定复读两侧一致。第二次保护回退校验合并 4 Task、5 Operation、5 请求键。在核验该差异属于同类采样后，21:40:19.506（UTC+8）重新切换。仅在观测到明确状态转换、同一记录稳定复读无差异时，才将样本归为采样差异。不能解释的差异和重复派发仍触发回退。

| 驱动 | 原生模型和档位 | 有效 Task | COMPLETED | CANCELLED | 唯一原生消息 ID |
| --- | --- | ---: | ---: | ---: | ---: |
| Codex | `gpt-6.2-sol / low` | 15 | 13 | 2 | 15 |
| Cursor | Auto，原生值 `default` | 15 | 15 | 0 | 15 |
| Devin | SWE-2，独立原生推理值 Medium | 15 | 15 | 0 | 15 |
| OpenCode | 免费 `opencode/big-pickle` | 15 | 14 | 1 | 15 |

每个驱动均核对了一次原生会话复用。Codex 单次批准 `cat corpus/detail.txt`，原生回执 `CONFIRMED`，任务完成。OpenCode 15 条原生用户消息和对应 Prompt 在实际历史中各出现一次。合计 64 条账本记录，包含上表 60 个有效 Task，以及上文已对账、无原生消息的 4 个前置失败或未确认记录。没有新遗留的未确认派发。两次 SIGKILL 用例沿用首轮已验证的 1.238 秒和 1.376 秒。

最终稳定盘点两侧各 15,314 个对象，席位 0 对 0，差异 0，观察到的重复派发 0。只读项目两份文件的路径和 SHA-256 完整保持。临时 OpenCode 后端已经停止。

21:47:38.285（UTC+8）的 lihe 状态为 `kernel` 模式，relay 持有 447 Task、8,437 Operation、6,313 请求键，kernel 三类各 39。kernel Task 按驱动为 Codex 6、Cursor 11、Devin 11、OpenCode 11。原始 24 小时报告保留 2 次采样差异，最新采样零差异，账本读取问题 0。重启计数 3，含上次灰度的 1 次及本轮 2 次。

原始证据在 `_shots/kernel-phase-b2-gray/load/resume/` 与 `resume2/`。续测验收文件为 `resume2/lihe-acceptance.json` 和 `resume2/lihe-final-kernel-status.json`。

## NUC 首次部署验证与恢复

切换前 NUC 原 relay 为 `ra-nuc-relay-v590-fixed.service`、PID 1533571、启动代次 `9d4da914267149e89a6a570c555be797`。Claude SDK 认证就绪，AGY ACP 能力探测显示可创建会话。按用户更新，本轮 NUC Claude 用例上限为 5 个，AGY 沿用现有原生模型。

通过配对传输取得 `672584091550542ec7adb749d1e13c53b450eeec` 对应的浅工作树，包 SHA-256 `83686f39687a568a94eeb163cb8a6f65710d422eb914127fc1d484a0504075bd`。预检产品指纹与 lihe 相同，六项静态检查通过。部署前账本文件 4,898 个，清单 SHA-256 `324fed58c7bb49d3dbe0c6bad5465334083b4f9bc6c38214065a7240194fd232`；可盘点对象 3,331 个，读取问题 0。NUC 原证据目录为 `/home/oem/atest/ra-agent-workspace/ra-b2-nuc-gray-20261207/`。

独立 systemd 用户部署任务停止旧 NUC relay 后，其进程以状态 143 退出。systemd 保留了失败的 transient unit，部署脚本等待单元进入 `not-found` 超时，自动恢复也卡在同一条件。新工作树始终在 staging 目录，原正式目录未被替换。故障期间 NUC MCP 和外部健康检查返回 HTTP 502。

用户在 NUC 本机启动同一旧单元后，于 2026-12-07 22:02:21（UTC+8）核验本机与外部健康检查均成功，正式 MCP 读回 NUC 设备。旧 relay PID 1625291，启动代次 `1fc467e4fdec459cbab2300e489a6859`，kernel 单元未安装，cutover 状态文件不存在。NUC 停在已恢复旧服务，不重新部署；未执行正式回退演练和 Claude、AGY 任务测试。lihe 保持内核写权，sysu 未部署。

## NUC 重试、切换与验收

2026-12-07 22:04:54.991（UTC+8）完成部署。重试脚本以 3939 停止监听作为切换前置条件，原 transient unit 仍加载时直接用 systemd 启动同一单元，保留旧源码目录供部署失败时恢复。正式 MCP 与外部健康检查返回正常。源码为干净的 `672584091550542ec7adb749d1e13c53b450eeec`，产品指纹 `54e975b023b57d1f10c12c56a6d3244d11aa177577123fbfdfa900eceb8353d2`，与 lihe 相同。中继 PID 1626651、启动代次 `ab12a77993204b09bfbb0e8b2fdf3c80`。本次部署前账本文件 4,914 个，清单 SHA-256 `81effe77b3870bad94653fdf28d00c1b3b05f248c8200af5c126ccb91bea378b`。

安装 `ra-kernel.service`，`Restart=always`、`RestartSec=1s`，socket 权限 0600。22:05:36.460 首次切换，Claude 和 AGY 各实际完成一条只读冒烟。22:06:39.516 执行回退，合并 2 Task、2 Operation、2 请求键。前后均为 3,357 个对象，所有 ID 一致，正式 MCP 单独读回两条已完成 Task。22:06:53.165 再切回 kernel，最终 kernel PID 1627161，systemd 重启计数 0。上述时间为 UTC+8。

| 驱动 | 实际模型和档位 | 有效 Task | COMPLETED | CANCELLED | 已覆盖 |
| --- | --- | ---: | ---: | ---: | --- |
| Claude | Haiku 5.5 / low | 5 | 4 | 1 | 新建、复用、只读命令单次原生审批、等待审批时取消 |
| AGY | 原生 Gemini 4 Hydrogen，默认档位 | 10 | 9 | 1 | 新建、复用、只读命令单次原生审批、运行中取消 |

Claude 完成任务的模型由 Agent SDK 回执读回；Haiku 5.5 符合低成本要求。AGY 沿用原生唯一模型，没有改登录或原生配置。一个 Claude 运行中取消尝试与原生完成竞争，任务最终完成；第五条任务在等待审批时确认取消。两类审批均为 `once`，原生回执均为 `CONFIRMED`。只读项目哈希完整保持。

15 个原生消息 ID 均唯一，无重复派发或未确认派发。终了两侧各 3,416 个对象、席位 0 对 0，稳定和后台采样影子差异均为 0。两个冒烟 Task 经回退已由 relay 持有，其余 13 个 Task 仍由 kernel 持有。

两机 `kernel_gray_status` 摘要。对象数顺序为 Task、Operation、请求键，采集时间分别为 lihe 22:12:28.503、NUC 22:12:07.032（UTC+8）。

| 机器 | relay 对象 | kernel 对象 | 最近 24 小时原始影子报告计数 | 观察到的重复派发 | 内核重启 |
| --- | --- | --- | ---: | ---: | ---: |
| lihe | 447/8454/6330 | 39/39/39 | 2 | 0 | 3 |
| NUC | 96/1703/1568 | 13/18/18 | 0 | 0 | 0 |

lihe 的两条历史原始报告为已核对的跨采样点差异，最终稳定对比零差异。lihe 在本轮两次 SIGKILL 中分别用 1.238 和 1.376 秒恢复 `hello`；NUC 未另做 SIGKILL。两台保持内核写权，sysu 未部署，未进入 B3。

NUC 证据保留于 `/home/oem/atest/ra-agent-workspace/ra-b2-nuc-gray-20261207/`，验收、回退和完整状态输出副本同步到 lihe 的 `_shots/kernel-phase-b2-gray/load/resume2/`。该目录也包含 lihe 与 NUC 并行期间的完整状态输出。
