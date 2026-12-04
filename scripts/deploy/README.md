# Linux 用户中继切换

`deploy.mjs` 在目标机把一次切换交给独立的 systemd 用户单元。运行前暂停新的任务派发，保留预先加载的目标 Git 对象和依赖。本工具在本机操作指定中继。整个流程需要该服务当前正在运行。

## 准备部署单

使用 Node 22、Git、GNU tar、curl、systemctl 和 systemd-run。临时服务重建另外用 ss。部署单使用 JSON，路径均填写绝对路径。下面是补丁模式示例。占位符需要替换。

```json
{
  "mode": "patch",
  "worktree": "/absolute/path/relay-worktree",
  "service": "remote-agent.service",
  "port": 3939,
  "fromVersion": "v566",
  "toVersion": "v566",
  "fromFingerprint": "<旧运行时 SHA-256>",
  "toFingerprint": "<新运行时 SHA-256>",
  "forward": { "file": "/absolute/path/forward.patch", "sha256": "<正向补丁 SHA-256>" },
  "rollback": { "file": "/absolute/path/rollback.patch", "sha256": "<回滚补丁 SHA-256>" },
  "confirmSeconds": 1800
}
```

在修复仓库用真实旧产品提交和已冻结目标生成两份补丁。旧产品提交可和正式 Git HEAD 不同。保留完整路径，按当次交付范围排除文档。确认排除项不影响运行时内容。

```bash
git diff --binary OLD_PRODUCT NEW_PRODUCT -- . ':(exclude,glob)**/*.md' > /absolute/path/forward.patch
git diff --binary NEW_PRODUCT OLD_PRODUCT -- . ':(exclude,glob)**/*.md' > /absolute/path/rollback.patch
sha256sum /absolute/path/forward.patch /absolute/path/rollback.patch
```

用修复仓库的 `scripts/source-fingerprint.mjs` 对目标机当前工作树和候选检出分别计算 `diffSha256`。例如在修复仓库运行以下命令，把路径替换为对应工作树。

```bash
node --input-type=module -e 'import { sourceFingerprint } from "./scripts/source-fingerprint.mjs"; console.log(await sourceFingerprint(process.argv[1]))' /absolute/path/worktree
```

NUC 检出模式将 `mode` 改为 `checkout`，去掉 `forward` 和 `rollback`，添加完整的 `fromCommit` 和 `toCommit`。把 `worktree` 设为本机检出路径，`service` 设为对应的用户单元。提前在该仓库准备候选提交和依赖。工作树的受跟踪文件和索引必须干净。切换使用 detached HEAD，回滚恢复原提交及原分支。保留现有状态目录、原生软件数据和 node_modules。

若 NUC 仍使用临时单元，在部署单加 `transient`，填写 `node`、`launcher`、`environment` 的绝对路径和布尔值 `tunnel`。`launcher` 指向本仓库 `service-env.mjs`，`environment` 指向只含白名单变量的 JSON。指定单元停止、释放端口且被 systemd 回收后再重建。已有常驻模板时，省略 `transient`，使用指定服务的 `restart`。

## 发起、观察和确认

```bash
node scripts/deploy/deploy.mjs start /absolute/path/deployment.json
```

上面的命令完成排程后打印单元、证据目录与日志位置。查看 `~/.agent-remote/deploy/release-*/switch.log` 或用 `journalctl --user -u <unit>`。单元在后台工作，调用者断开不会结束切换。

切换核对旧指纹、服务身份、实际 PID 和 InvocationID，并检查当前中继的任务账本。补丁模式先核对两份 SHA-256，以及正向补丁和逆向回滚补丁在当前源树的适用性。(账本包含旧版的 STARTING、CREATED 和 SUBMITTING，以及 ACKNOWLEDGED、RUNNING 和 WAITING。) 保存源树补丁、索引、未跟踪文件和数据目录备份后，再核对在途、写入源码、验证新指纹和回滚补丁、执行六项 check。重启前再查一次在途。账本只覆盖中继登记的任务。在跳过 MCP 验收时，仍须人工核对 PWA、Fusion 或原生客户端中未登记的会话。

重启后检查新 InvocationID、HTTP 应用版本、MainPID 与 NRestarts 稳定性。日志出现 `WAITING_CONFIRM` 后，核对隧道和项目订阅，再将目标完整指纹写至同目录的 `confirm`，用临时文件再重命名。创建 `rollback` 表示明确回退。默认等待 1800 秒，可调整 `confirmSeconds`。部署失败、运行验收失败、显式回退和确认超时均触发回滚，日志会给出 `ROLLED_BACK` 或 `ROLLBACK_FAILED`。自动补丁回滚用已应用正向补丁的精确逆操作。另备的回滚补丁在切换前后核对适用性，可供人工恢复。回滚恢复源码和服务，保留已产生的任务与状态审计，数据备份用于有证据的人工恢复。硬杀切换单元或机器断电后，先查日志和备份，再决定回退，避免在未知源树上重跑。

## 启用 MCP 核心验收

向部署单加入以下可选字段。使用私有 token 文件，在部署单选择固定的 `releaseId`，预先为 `pre-<releaseId>` 和 `ra-<releaseId>` 准备验收应用所需的隔离项目和窗口。无桌面前置时可只选可用的软件。

```json
{
  "releaseId": "relay-v567-20261203",
  "acceptance": {
    "runner": "/absolute/path/to/scripts/acceptance/run.mjs",
    "target": "https://relay.example/mcp",
    "computerId": "<原配对电脑 ID>",
    "apps": "codex",
    "project": "/absolute/path/_shots/deploy-acceptance",
    "tokenFile": "/private/path/access-token",
    "cases": "new,continue,cancel,history",
    "core": "codex.new,codex.continue,codex.cancel,capacity",
    "beforeCore": "codex.new,capacity",
    "timeout": 150,
    "phaseSeconds": 1800
  }
}
```

切换前执行基线用例，再用 `before-restart` 和旧 InvocationID 保存账本检查点。重启后先用 `after-restart` 和新 InvocationID 回读原任务和容量，再用另一组 run-id 执行候选核心验收。两次验收的原始报告在 `acceptance-baseline/` 和 `acceptance-candidate/`。退出码 0 才允许进入下一阶段。核心 FAIL、核心 BLOCKED 或运行器错误都终止切换流程。旧版基线门禁失败时源码尚未切换。

重启核对须沿用同一个可访问的 MCP 端点、电脑与已配对身份。若临时隧道在重启时换域名，应使用稳定入口或省略自动验收，改用既有手工确认流程。详见 [MCP 原生实机验收](../acceptance/README.md)。


## 常驻用户服务模板

补丁模式和检出模式共用 `systemd/remote-agent.service` 模板。OpenCode 使用 `systemd/opencode.service`。两者均需要 Node 22.15 或以上，由当前 Node 和仓库位置发现启动器，实例可显式覆盖绝对路径。渲染输入是本机私有 JSON。relay 输入示例为 `{"worktree":"/absolute/path/worktree","config":"/absolute/path/relay.json","tunnel":true}`，OpenCode 只需 `config`。本机已有服务名由输出文件名保留。

```bash
node scripts/deploy/render-service.mjs relay /absolute/path/relay-unit-input.json > /absolute/path/remote-agent.service
systemd-analyze verify --man=no /absolute/path/remote-agent.service
```

渲染和验证不安装或启动服务。将生成的单元安装到 `~/.config/systemd/user/`，并让渲染输入中的路径指向本机实际 Node、启动器与服务 JSON。服务 JSON 权限为 0600。中继内容可以从 `{"environment":{}}` 起步，按原服务设置选择性填入 CDP、OAuth 和隧道参数。OpenCode 服务配置示例为 `{"executable":"/absolute/path/opencode","port":4096,"environment":{}}`，默认只监听 loopback。

模板先清空继承环境，只传递用户运行目录和用户总线，launcher 从选定 JSON 读取每个软件的白名单变量。可显式配置 `PATH`、代理和所需的桌面会话变量。relay 的 `environment` 允许后台的 `CODEX_BIN`、`RA_CLAUDE_BIN`、`CLAUDE_BIN`、`RA_DEVIN_BIN`、`RA_CURSOR_BIN`、`RA_AGY_BIN`，以及编辑器的 `CODE_BIN`、`CURSOR_BIN`、`DEVIN_BIN`。编辑器覆盖用于对应的 Windows 或 POSIX 窗口启动器。显式指定值须为该平台的绝对可执行路径。未指定时由运行时发现。未知项直接报告变量名。Node 以目标原生程序替换自身，systemd 的 MainPID 就是实际服务。机密配置仅保存在私有文件或原有登录状态中。

在另行授权的维护窗口，核对备份、旧进程身份、配置和监听地址，再执行 `systemctl --user daemon-reload` 和 `systemctl --user enable --now <service>`。NUC 临时单元与同名系统文件要在同一维护窗口交接，先确认旧单元已停止并被回收，再启动常驻单元。若要求机器重启后在用户登录前就启动，按系统权限启用该账号的 linger。
