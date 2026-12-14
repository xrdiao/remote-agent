# RallyDeck（RD）内部试用发行

原产品名为 Remote Agent（RA）。从 v625.4.1 起，新安装使用 RD.cmd 或 RD.sh。保留 .ra-trial 数据目录、MCP 接口与现有认证标识。先前持有 RA.cmd 或 RA.sh 的安装升级后，旧入口也会转向新版。v625 更名版同时分发内容相同的 RA 前缀包，供 v625.3.1 的旧更新器按文件名查找。两个私库已更名为 rd-core 和 rd-release。

更名对应 [双平台构建与验收](https://github.com/xrdiao/rd-core/actions/runs/49202380292)。此版本仅更新内部试用发布，不改变现网或已安装手机端的版本。

## 两个私库

开发工作树保留在本机 dev。原公开 origin 不作为私有发布目标。xrdiao/rd-core 的 dev 从受控文件清单生成独立 Git 历史，保留桌面与移动端源码、构建、测试、架构检查基准和本说明。主项目的历史提交、验收原始数据、私人配置不进入该历史。首次试用采用已验收的 v625 运行代码，叠加 dev 发行工具。对照源提交和私库快照时按树比较，二者提交 ID 不同。

xrdiao/rd-release 的 main 仅维护 README.md、latest.json 以及 versions 目录。安装包在 GitHub Releases。仅向试用用户开放发行仓读取权限。终端用户可全程通过浏览器下载，不依赖开发机凭据。访问两个仓库沿用 GitHub 授权，MCP 授权沿用设备 OAuth。

## 运行边界

发行构建在 GitHub 的 ubuntu-22.04 和 windows-2022 x64 执行，使用 Node 22.23.3、Cargo.lock、npm ci、esbuild 与固定哈希的 cloudflared。产物保留驱动清单、内核契约、浏览器必需资源、第三方依赖和启动脚本。RA 服务端模块使用 V8 缓存字节码，发布机不提供原始模块文本或源码映射。字节码不能保证防逆向，浏览器资源可以查看。版本切换使用独立用户目录和单版本文件校验。外层包的可信校验值取自发行仓。试用数据不随升级删除。

## 发布主机

用户级 ra-trial-publish.timer 每五分钟调用同名 service。service 工作目录为本地 dev 工作树，运行安装在 ~/.local/state/ra-trial-publisher/publish.py 的脚本副本。只读取正式 Relay 的进程与发行清单。每次检查要求运行提交对应一个 v数字 标签，已进入 main 且 main 存在 docs/repair/v数字-live-release.md。完成实际验收后才提交对应记录。正式服务无需重启，自动发布依赖发布主机能访问 GitHub、用户级计时器运行且 gh 已获得两个私库的写权限。

首次安装在用户单元目录放置下述服务和计时器，将 WorkingDirectory 调整为 dev 绝对路径。更新发布控制脚本时重新安装经过审查的脚本副本。脚本不在 Actions 内访问发行仓。

```sh
install -Dm700 scripts/trial/publish.py ~/.local/state/ra-trial-publisher/publish.py
systemctl --user daemon-reload
systemctl --user enable --now ra-trial-publish.timer
systemctl --user start ra-trial-publish.service
journalctl --user -u ra-trial-publish.service -n 30
```

```ini
# ra-trial-publish.service
[Unit]
Description=RA private trial package synchronization
[Service]
Type=oneshot
WorkingDirectory=%h/atest/ra-dev
ExecStart=/usr/bin/python3 -B %h/.local/state/ra-trial-publisher/publish.py
TimeoutStartSec=45min
UMask=0077
```

```ini
# ra-trial-publish.timer
[Unit]
Description=Check accepted RA versions for private trial distribution
[Timer]
OnBootSec=3min
OnUnitInactiveSec=5min
Unit=ra-trial-publish.service
[Install]
WantedBy=timers.target
```

## 验收与排障

构建作业解压成品到带空格的临时目录，配置新工作区，通过本机 HTTP 测试 OAuth、PKCE、手动批准入口、MCP 文件读取和驱动能力查询。拒绝故意损坏的清单后，使用模拟新版切换，复核配对与工作区。CI 的合成授权只对临时空白账户生效。公网临时隧道单独验收。

成功作业的两份包及平台回执由发布主机取回。核对构建提交、包名、版本、大小及哈希后，先上传草稿，再验证 GitHub 的资产哈希，最后发布与更新清单。任一平台失败时从 rd-core 的 Actions 查看失败步骤。修复构建脚本后在 dev 重建，网络中断可重启同一服务。已发表版本记录写在用户状态目录 published.json，已完成的旧版本自动跳过，不覆盖正式运行业务。

## v625 首次验证

私库构建提交 cb965adc，工作流运行 [49198479555](https://github.com/xrdiao/rd-core/actions/runs/49198479555)。两个平台均从空白用户目录通过真实安装、OAuth、PKCE、MCP 文件读取、六类驱动能力查询、损坏检测与模拟版本切换，未向用户已登录的 Agent 派发任务。Linux 隔离实例另通过公网临时隧道完成配对与读取。运行代码与 v625 的 app、server、lib、crates、cli 对照无差异，试用差异仅在构建阶段应用。静态检查覆盖 727 个文件，架构基准通过，MCP 验收回归 3 项通过。

发布主机的服务单元沿用其已有本机 HTTPS 代理，地址只保存在主机单元中。换机时按本机网络环境配置。若私库 dev 已独立更新，先在主开发树协调修改，避免下一次正式快照覆盖私库独有改动。
