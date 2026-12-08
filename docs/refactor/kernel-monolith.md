# RA 单进程内核

候选分支 `refactor/kernel-monolith` 从两台正式服务共同使用的 `0a56b177bddfec02cf6a337dbef5f6a1d15e2b58` 派生。`ra-kernel.service` 启动 `server/kernel/index.mjs`，持有 3939 的 HTTP、WebSocket、OAuth、MCP 和 PWA 服务。各入口沿用原有认证、协议投影与 Driver 接口。Claude SDK Host 继续独立运行。

任务、操作和请求键由同进程直接写盘。已有存储代次和历史归档路径继续使用，既有记录保留原字节，持久记录沿用原 JSON 格式。新建与派发边界同步写盘，返回不确定结果时只从原任务及原生证据恢复原回执。席位通过同一个活动、排队登记处检查并同步发布占用，事件继续沿原有事件 ID、MCP 投递和 PWA 帧分发。

本轮移除了双进程的账本 worker、阻塞桥、影子对照、跨进程席位报告与此前的双写者切换命令。旧测试转为直接账本、单进程 HTTP、席位共用、原回执和重启行为测试。Linux Lite 独立部署配置继续提供原有有限能力。

## 验收与部署

- `npm run test:regression` 为 878 通过、0 失败，六项静态检查通过。
- lihe 隔离压测采用之前的 OpenCode 回环接口夹具。30 次提交 P95 247.794 ms，100 次列表 P95 2.129 ms，三次空闲 RSS 最大 121,124 KiB。运行中 SIGKILL 到 HTTP 恢复 1,276.085 ms，原任务按同一 ID 对账完成。32 次原生发送的 ID 全部唯一。
- 正式验收记录和原生测试各动作详见后续交接。原始材料位于 `_shots/kernel-monolith/`，NUC 原生记录位于 NUC 对应隔离树的同名目录。

## 快照与回滚步骤

切换在独立的 systemd 用户单元中执行。先核对旧提交、产品指纹、正反补丁和空闲状态，保存旧服务配置。停止两个旧进程后，归档旧提交为 `source-before.tgz`，归档当前账本为 `ledger-before.tgz`。逐个验证归档条目对上 `ledger-before.sha256`，另生成 `snapshot.sha256` 验证交付包完整性。快照限定为账本及恢复所需配置，原生下载缓存和用户项目留在原位。

灰度确认前遇到失败，由切换单元回滚。手动操作顺序一致。

1. 在独立的 systemd 管理单元中，等待现有在途任务结算，停止新的 `ra-kernel.service`。
2. 将代码切回已冻结的 `0a56b177`。把交付目录 `units-before/` 中的旧 kernel 单元和 drop-in 还原。lihe 同时还原并启用 `remote-agent.service` 与其 drop-in。NUC 沿用原来的 `ra-nuc-relay-v590-fixed.service` 启动参数和原环境 JSON。
3. 运行 `systemctl --user daemon-reload`，先启动旧 ra-kernel，再启动旧 3939 服务。核对 HTTP、原账本代次和原任务回执。代码回滚沿用同一份现行账本，可以保留切换后写入的回执。
4. 如遇账本文件损坏，先校验归档 SHA-256，把快照解到单独的恢复目录，再核对原请求键、任务和操作记录。保留切换后的记录作为对账依据，确认恢复方案后再替换实际账本目录。
