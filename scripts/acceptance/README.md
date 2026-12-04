# MCP 原生实机验收

用已配对且有 `ra:read` 和 `ra:control` 的授权调用实际中继。适用于 Codex、Cursor、Devin、Claude、OpenCode、Antigravity CLI（`agy`）。OpenCode 不声明任务排队时，该项为 BLOCKED。原生不可用、无可匹配的隔离窗口或会话不支持归档也单独记录。

在目标机的配对文件根下创建 `<project>/<run-id>/<app>`，并在各隔离目录初始化独立 Git 根。agy 要求目标机的项目父目录为 `~/atest/agy-accept/` 下的新目录（用绝对路径传参），完成后通过 ACP 关闭会话。runner 用只读文件接口核对目录路径。桌面软件需把本轮项目打开在可供原生创建的独立窗口。保留原窗口和用户会话。脚本操作时绑定指定电脑 ID，以及由本轮新建的会话。

```bash
node scripts/acceptance/run.mjs \
  --target https://relay.example/mcp --computer-id 9c2edc937b8afeb7 \
  --apps codex,cursor,devin \
  --project /home/lihe/atest/ra-repair/_shots/mcp-acceptance \
  --run-id delivery-567-lihe --output /tmp/delivery-567-lihe \
  --timeout 150 --token-file /private/path/ra-mcp-access-token
```

`--timeout` 是每项上限秒数。Bearer 可由 `RA_MCP_ACCESS_TOKEN` 环境变量提供。远程端点使用 HTTPS。loopback 可使用 HTTP。连接使用仓库现有 MCP SDK。脚本沿用现有授权，不进行配对或令牌签发。报告仅写关键回执和本轮标记，输出路径必须新建。在同一 PC 上执行多个测试时，应使用不同 run-id 和项目。

每次控制写入前，在 `journal.json` 记录稳定的 `client_request_id`、`operation_id` 和输入摘要。超时和 UNKNOWN 读取原操作与原任务轨迹。用相同参数加 `--resume` 可补完中断的报告。恢复时只查已登记的操作，即使网络调用发生在写入 journal 前后的不确定窗口。实际复跑使用新的 run-id。归档前先读取本轮账本并收尾精确绑定的在途任务。原生不能确认归档或发送时，保留回执供原 ID 核对。

审批夹具只申请脚本生成的只读 `printf` 或 Python `sleep/print`。脚本只批准原任务当前 pending 中可逐字核对的夹具命令，并且只选 `once`。原生自动放行时，审批用例会明确显示没有真实 WAITING。队列要求确认原回合仍在运行、第二个任务实际排队、同一会话内分别得到原生消息 ID。设置选择一项可切换且可恢复的候选，读回验证并恢复。历史按唯一标记核对，有原生消息 ID 时须同时一致，容量保留其它已绑定且有新鲜证据的用户任务。需要定向复测时可用 `--cases new,settings` 指定在新隔离会话执行的用例。清理和容量核对总会执行。

agy 的脚本验收按 `native_submit_observation.receipt_id_kind=acp_request` 识别回执 ID 类型。历史没有可直接比较的原生用户消息 ID 时，核对唯一 QA 标记。模型回复与资源回放的能力边界见 [agy 接入调研](../../docs/refactor/agy-integration.md)。实际运行这套脚本需要目标 Relay 已加载 agy 驱动。

### Codex 双传输取证

现有新建用例走 `codex:app-server`。验收编辑器持有的线程时，先在隔离窗口创建，再按原生线程 ID 和项目核对 `list_sessions`。其中 `transport=codex:cdp`、`route_reason=native_window_writer` 说明当前由编辑器持有，后续发送、停止或应答沿已核验的窗口地址。用 `read_session` 核对持久消息 ID。后台地址收到明确的 writer 冲突时，保留原操作回执，禁止自动换地址重投。runner 将原生回执的 `transport`、`route_reason` 和 `status_known` 写入验收证据。未验证的实时状态以 `status_known=false` 记录。

### 通过已配对连接器运行

如授权由另一个 MCP 客户端管理，用 `--bridge /tmp/new-private-bridge-dir` 替代 token。把 `--target` 设为目标连接器名称。该目录由 runner 创建，权限为 0700。每次读取新出现的 `00001.request.json`，核对其中的 `target`，严格调用一次指定连接器的 `ra_read` 或 `ra_control`。把 MCP 响应对象以 `{"id":"00001","packet":{…}}` 写入临时文件后原子改名为 `00001.response.json`。失败可写 `{"id":"00001","error":true}`。经纪人不向另一个目标转发，也不代替 runner 重发请求。每次启动使用新 bridge 目录。

### 部署门禁和重启核对

- `results.json` 是完整结果、耗时、关键回执和判定。 `report.md` 是摘要。 `journal.json` 保存操作归属和重启检查点。将这些材料保存到部署证据目录。
- `--core new,continue,queue,approval,cancel,settings,history,capacity` 为普通运行默认值。可用 `--core codex.new,codex.continue,capacity` 分软件指定，或加入 `cleanup`。核心项之外的结果仍会写入报告。
- 退出码 **0** 为配置的核心项均 PASS，**1** 为核心用例 FAIL，**2** 为至少一个核心项 BLOCKED，**3** 为 CLI、连接、身份或运行器故障。部署脚本根据自己的确认规则处理 2。只有明确允许阻塞项时才能保留版本。1 和 3 走失败路径。
- 用原 run-id、output 和 `--cases` 参数加 `--phase before-restart --boot-id <旧 systemd InvocationID>` 保存 QA 原任务终态，并核对中继无在途名额。由正式部署脚本按现有流程切换和重启后，传 `--phase after-restart --boot-id <新 systemd InvocationID>`。核对实际启动代际不同、电脑和配对身份一致、原任务 ID、会话、原生消息、结果和终态一致，以及容量。两阶段默认核心项为 `restart`。
- 两阶段的启动代际以部署进程在目标机查询到的 `systemctl --user show remote-agent.service -p InvocationID --value` 为准。runner 只执行核对。正式部署脚本仍负责全量在途台账、版本指纹、系统稳定性和回滚条件。
