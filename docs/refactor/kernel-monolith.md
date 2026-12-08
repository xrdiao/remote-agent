# RA 单进程内核

> **历史记录。** 当时的实现、流程与验收留存于此。现行规范见 [Core 统一](core-unify.md) 与 [驱动接入](adding-an-app.md)。

> 历史阶段记录。当前运行边界见 [Core 统一](core-unify.md) 和 [内核契约](kernel-contract.md)。

`refactor/kernel-monolith` 从正式部署的 `0a56b177bddfec02cf6a337dbef5f6a1d15e2b58` 派生。lihe、NUC 部署 `aa3c37e7cfc0e96b0c3e243237857695a501e76d`，产品 SHA-256 为 `a1df2140bfb5663d7331f25919e50527e4ad8e2a08139acac6ec27d98002978c`。

`ra-kernel.service` 启动 `server/kernel/index.mjs`，持有 3939 的 HTTP、WebSocket、OAuth、MCP 和 PWA。任务执行、账本、席位、Driver 接入和事件分发在同进程通过函数调用完成。Claude SDK Host 继续独立运行。

内核直接使用现行存储代次和历史归档。存量记录仍可读取，持久记录沿用原 JSON 格式。写盘后的派发边界固定原任务、操作、请求和原生 ID。遇到不确定结果时沿这些 ID 对账。席位由同一份活动与排队登记计算，事件沿用原有事件 ID、MCP 投递和 PWA 帧。四种能力配置下的 MCP v3 动作目录、描述和参数声明均与基线相同，`app/` 无差异。

移除旧 3939 进程与服务单元、IPC 桥、双写者分支、影子比对、账本 worker 和 `Atomics.wait`。按 `server/ lib/ cli/ schemas/ scripts/deploy/` 的 Git 重命名统计，删除 4,080 行，新增 419 行，净减 3,661 行。旧回归改为覆盖单进程的等价路径。

## 隔离验收

`npm run test:regression` 为 **878 通过、0 失败**，六项静态检查通过。实机用例使用各驱动的原生接口，测试项目与正式项目隔离。

| 主机 | 驱动 | 新建 | 复用 | 运行中取消 | 原生审批 |
| --- | --- | --- | --- | --- | --- |
| lihe | Codex | 通过 | 通过 | 通过 | 通过 |
| lihe | Cursor | 通过 | 通过 | 通过 | 通过 |
| lihe | Devin | 通过 | 通过 | 通过 | 通过 |
| lihe | OpenCode | 通过 | 通过 | 通过 | 通过 |
| NUC | Claude | 通过 | 通过 | 通过 | 通过 |
| NUC | AGY | 通过 | 通过 | 通过 | 通过 |

六个驱动共核对 26 条任务、26 个唯一原生消息 ID，重复派发为 0。Cursor、Devin、Claude 各包含一条补测任务，AGY 的新建任务本身触发并完成了审批。Cursor、Devin、Claude 的审批另用能触发原生权限请求的隔离探针。OpenCode 运行 1.18.4 的 `opencode/big-pickle`，四条原生记录分别核对到一次用户消息和一次原提示词。旧 OpenCode 验收脚本末尾仍检查已移除的影子报告，整脚本因此非零退出。四个动作的结果、终态事件、派发记录和原生 transcript 已单独校验通过。

性能按 lihe 隔离环境的 OpenCode 回环接口夹具复测。

| 口径 | 实测 | 上限 |
| --- | ---: | ---: |
| `submit_task` 到 ACKNOWLEDGED P95，30 次 | 186.249 ms | 320 ms |
| `list_tasks` P95，100 次 | 2.562 ms | 5 ms |
| 空闲 RSS，三次采样最大值 | 140,600 KiB | 276,000 KiB |
| 运行中 SIGKILL 到自动重启、3939 HTTP 可用 | 1.307 s | — |

恢复后使用原请求查到同一操作，原任务完成。32 次原生发送、32 个唯一消息 ID、0 次重复派发。峰值 30 个活动席位与夹具一致。

lihe 隔离原始记录在 `_shots/kernel-monolith/`。NUC 原生记录在 `/home/oem/atest/ra-agent-workspace/ra-monolith-isolated/src/_shots/kernel-monolith/`。

## 正式上线

时间为 UTC+8。两台正式工作树均为干净的 `aa3c37e7`。`ra-kernel.service` 配置为 `Restart=always`、`RestartSec=1s`，持有 3939。

| 主机 | 接管 3939 | 验收确认 | MCP | PWA | 快照清单 |
| --- | --- | --- | --- | --- | ---: |
| lihe | 2026-12-08 10:49:07.603 | 10:54:37.098 | Codex 任务完成，按原操作读回 `MONOLITH_LIHE_OK` | 浏览器实配、签名 WS、`sessionLibrary` 读回 | 34,324 文件 |
| NUC | 2026-12-08 10:54:54.703 | 10:55:59.079 | Claude Haiku 任务完成，按原操作读回 `MONOLITH_NUC_OK` | 浏览器实配、签名 WS、`sessionLibrary` 读回 | 6,928 文件 |

PWA 冒烟使用独立配对设备，检查保留既有设备并撤销两台的临时验收设备。正式 MCP 测试会话已归档。两台另从切换前的账本快照各选一个 Task，用正式 MCP 按原 ID 读回。lihe 的原记录仍为 UNKNOWN，NUC 的已完成记录读回 COMPLETED。首轮 lihe 浏览器探针试图订阅另一设备的 MCP 任务，触发了沿用的按设备事件过滤。重新用各入口自己的身份核验，PWA 与 MCP 均通过。原生任务事件在隔离验收中另有同一身份的签名 WebSocket 记录。

Core 统一收尾时，两台在线服务和部署模板的 Description 统一为 `Remote Agent single-process daemon`。在线修改只重新加载 systemd 单元配置，进程 PID 保持，3939 健康检查通过。

正式证据与备份位于两台的 `~/atest/ra-agent-workspace/ra-monolith-prod-20261208/`。其中包括部署日志、原服务配置、快照、校验清单和浏览器结果。

## 快照与回滚

部署在独立的 systemd 用户单元中执行。先核对旧提交、产品指纹、正反补丁和任务空闲状态。两个旧写者停止后，归档旧提交为 `source-before.tgz`，归档账本为 `ledger-before.tgz`。逐文件核对 `ledger-before.sha256`，另写入 `snapshot.sha256`。两台已实测 `sha256sum -c snapshot.sha256` 全部通过。

确认前切换单元会在失败或超时后自动回滚。确认后手动回滚使用以下步骤。

1. 在相应主机进入证据目录，执行 `sha256sum -c snapshot.sha256`。确认无在途任务，用独立 systemd 用户单元执行后续步骤。
2. 停止 `ra-kernel.service`。在对应正式目录核对工作区干净，执行 `git switch --detach 0a56b177bddfec02cf6a337dbef5f6a1d15e2b58`。旧产品 SHA-256 应为 `5dd2594959b6aea3cd330ede69fbc15c3f31c3a0bfcee9399154e33d7127ffa5`。
3. 将当前 `~/.config/systemd/user/ra-kernel.service` 及其 drop-in 移到证据目录，再从 `units-before/` 还原旧 kernel 单元及其 drop-in。lihe 还原 `remote-agent.service` 及其 drop-in。执行 `systemctl --user daemon-reload`，先启动旧 `ra-kernel.service`。
4. lihe 执行 `systemctl --user enable --now remote-agent.service`。NUC 执行下方命令，恢复原 transient 单元与环境。
5. 检查 `curl --noproxy '*' -fsS http://127.0.0.1:3939/url.json` 返回 `{"self":true}`。核对旧服务、存储代次及原请求回执。代码回滚沿用现行账本，可以保留切换后写入的回执。
6. 账本损坏时，把 `ledger-before.tgz` 解到独立目录，核对 `ledger-before.sha256`，结合切换后的记录对账后再恢复实际目录。

```bash
formal="$HOME/atest/ra-v590-sync-20261205/candidate"
node="$HOME/.nvm/versions/node/v22.23.5/bin/node"
systemd-run --user --collect --unit=ra-nuc-relay-v590-fixed.service --working-directory="$formal" --property=UMask=0002 \
  /usr/bin/env -i "XDG_RUNTIME_DIR=/run/user/$(id -u)" "$node" \
  "$formal/scripts/deploy/service-env.mjs" relay "$HOME/atest/ra-v573-r2-switch/relay-v573.json"
```
