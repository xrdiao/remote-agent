# Feedback 批次 490afcfc

lihe dev 运行源码指纹 `d7fbc3d6e834128ff37edce4f068ea38b51d4203463851e49d16cc500f0c9450`。本批定向回归 41 项及六项静态检查通过。固定 Hub 仍运行 v624。未改动科研工作项、正式订阅、Claude 主体或现有节点授权。

| 原反馈 | 本次核实与交付 |
| --- | --- |
| `490afcfc` | 实读原 E3 复验 JSON 及 sysu 正式 Hub 的 `authority.mjs`。原工作项的跨机命令成功，文件预检返回 `transfer_authorization_lost`，查原键没有操作回执。生产 v624 的传输策略仍包含旧检查，上一批修复只在 dev。原工作项现为 completed/delivered，本次未重新执行。旧工作项的线上复验仍待候选上线。 |
| `8b690f2f` | 原派发回执 `e9c3ddc2-4924-4f5d-b367-bac18ed5ddce` 确认 work、run、attempt。Fusion 返回匹配的主终态订阅参数，工作项仍在进行。原 Work 返回创建前通用校验错误，无订阅 ID。10:52–10:56 UTC 的正式 Hub 日志没有可关联的注册阶段，缺少对应请求的宿主校验记录。当前 Work 实际收到 `feedback.batch_ready`。原 `fusion.main_terminal` 的唤醒仍待核实。 |
| `3af9518c` | 正式 `describe(transfer_file)` 仍要求配对接收节点，当前 Work 不在可选接收端中。Work 文件保存能力需要先有本地文件。保留现已交付的 ZIP 和摘要。本批未找到原生、授权的远端二进制接收端，直接交付仍待宿主支持。 |
| `114cbfe3` | 修复现有 `/home/lihe/atest/ra-runtime-dist-v624/build-runtime.mjs`，为三条配对 CLI 生成自加载入口，保留 Fusion stdio 入口。以冻结 v624 重建清单和匹配的 Rust Core。解包后独立 CLI 打开隔离窗口，`ubuntu_start/pair.sh → desktop-pair --ready → devices pair` 在真实子进程中打开窗口，两条流程均收到隔离 OAuth 申请。桌面测试使用本机隧道夹具。dev OAuth 页面补充 Hub 与 Relay 的开启步骤。候选尚未安装到 rong。 |
| `ac9904a7` | 节点详情 `peer_targets` 对受限主体输出授权可见的节点 ID，Fusion 再按工作项授权过滤。简版发现与机主原配置视图保持。回归覆盖指定目标、批量目标、详情、委派和工作项范围。正式 Hub 未切换，保留临时授权配置。 |

配对候选位于 `_shots/feedback-490afcfc/ra-v624-linux-x64-runtime-pairing-candidate.tgz`，SHA-256 为 `a96e042dc8d83ebbb8a5905970d7afd3e410ddca4259107fde8ca21af7bfda11`。运行清单 SHA-256 为 `58259147c4338bab5729b0bfa860a3a74b36de0e2cbf5e42c2a8ad4913f7dc0b`。验证记录包括同目录 `runtime-qa.log`、`runtime-pairing.tap`、`router-before.tap` 和定向回归日志。
