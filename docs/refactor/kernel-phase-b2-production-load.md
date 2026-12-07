# B2 正式部署追溯与压测（2026-12-07）

按顺序执行。第一步通过。第二步触发影子差异停止条件，lihe 已回退为 relay 写权。第三步未开始，NUC 和 sysu 未部署。

## lihe 正式部署追溯

正式目录 `/home/lihe/adxr_ws/src/remote-agent` 已在空闲时干净检出 `672584091550542ec7adb749d1e13c53b450eeec`。2026-12-07 21:21:04.156（UTC+8）核验的产品 SHA-256 为 `54e975b023b57d1f10c12c56a6d3244d11aa177577123fbfdfa900eceb8353d2`，与候选冻结提交一致。

切换前产品 SHA-256 为 `f07ca147bf5e37af49e28bd2fc7941a35b68d13a402c695885189e2abd34ba9b`，差异涉及六个 PWA 样式和静态资源文件。旧工作区及暂存状态保存在 Git 引用 `refs/ra-deploy/lihe-pre-67258409`。relay 在零活动 Task 时重启，PID 变为 `4002040`，六项静态检查通过。kernel PID、启动代次和 cutover 状态文件保持一致，压测开始前为 kernel 模式。回退后正式目录仍为该提交，工作区干净。

## lihe 正式压测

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

## 影子差异与回退

21:30:02.243（UTC+8）的自动影子检查中，两侧各有 15,119 个对象，账本读取错误为 0。唯一差异为 Devin Task `9a9b4e06-d0d7-4df3-94ba-4617ba8df2df` 的席位占用。内核盘点把它记为 `RUNNING` 并占席，relay 的即时席位视图已无该 Task，总占用为 4 对 3。Task 的完成更新时间比报告时间早 143 毫秒，状态诊断记录的完成转换比报告早 40 毫秒。时间线符合任务结束跨过两个采样点的情况。该解释保留为待复现假设。

护栏于 21:30:02.299 暂停新建，停止提交。合并因仍有活跃 Task 暂时阻塞，随后仅取消两条本轮合成 Codex Task，均收到原生中断确认。21:30:47.473 回退完成，逐条核验导出合并的 22 条 Task、25 条 Operation、25 条请求键均完整并归 relay 所有。22 条 Task 包含压测前仍由 kernel 持有的一条灰度冒烟 Task。没有重新切换。

回退后首个 `kernel_gray_status`（21:31:42.492 UTC+8）显示 `mode=relay`、`cutover_at=null`、kernel 可用。relay 持有 Task 443、Operation 8,407、请求键 6,283，kernel 三类均为 0。最近 24 小时影子差异 1，重复派发计数 0，kernel 当前用户服务激活周期重启 3 次，其中两次来自本轮。各驱动 kernel Task 均为 0，账本读取问题为 0。NUC 压测与灰度未启动，没有采集 NUC 状态。

证据在 `_shots/kernel-phase-b2-gray/load/`，包括 `checkout.log`、`sigkill-running.json`、`sigkill-queued.json`、`failed-shadow.json`、`safety-stop.json`、`lihe-task-summary.json`、`divergence-and-unconfirmed-traces.json` 和完整 `lihe-final-status.json`。
