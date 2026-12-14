# RallyDeck（RD）内部试用版

在有仓库读取权限的浏览器里打开 [下载页](https://github.com/xrdiao/rd-release/releases/latest)。Windows x64 下载 zip，Ubuntu 22.04 及更新的兼容 x64 Linux 下载 tar.gz。请选 RD 开头的安装包，忽略 GitHub 自动生成的 Source code。无需安装 Node、Rust 或创建 RD 账号。

从 Remote Agent v625.3.1 升级到本次更名版，可在旧启动命令后加 update，或直接安装 RD 包。安装目录和配对身份沿用原设置。

## 第一次使用

1. 在电脑上安装并登录你想使用的原生 Agent，例如 Codex。先在普通终端确认它能正常工作。可先不装 Agent 体验文件功能。Windows 交互式终端另需 Git for Windows 的 Git Bash。
2. 核对下载页的 SHA-256，Windows 用 PowerShell 的 Get-FileHash，Linux 用 sha256sum。完整解压到短路径。Windows 双击 RD.cmd，Linux 在解压目录运行 `bash RD.sh`。等待校验与安装完成。
3. 确认允许操作的工作目录。直接回车会新建空目录。工作区用于限定 MCP 文件访问和任务选择，终端与原生 Agent 拥有当前系统用户的权限。只给信任的客户端配对。
4. 入口选 quick 由内置 cloudflared 临时转发到本机。临时地址重启会变化，届时需要更新连接。选 local 只供本机测试。已有固定域名时填 HTTPS 源地址，如 https://rd.example.org ，将该域名反向代理到 127.0.0.1 的所选端口并保留原始 Host。默认端口 13939，无需开放本机入站端口。
5. 保持启动窗口打开。将窗口显示的完整 MCP 地址（以 /mcp 结尾）复制到支持远程 MCP、OAuth 动态注册和 PKCE 的客户端，选择 OAuth，点击申请授权。在电脑端核对入口、名称和验证码，确认属于本人申请再输入 y。三分钟过期后另开终端执行下方 pair 命令。遇到未确认公网可达，先检查网络与转发。
6. 向客户端发送「列出这台电脑的工作目录文件，再用 list_app_capabilities 查看可用 Agent」。确认目标电脑和服务可用后，可让它在已授权项目中调用指定 Agent。若显示不可用，检查原生 CLI 登录、安装位置及启动窗口的 PATH，重启后再查。原生 Agent 的订阅与权限沿用本机设置。

连接后刷新 MCP 工具目录，读取使用 `rd_read`，控制使用 `rd_control`。原有 HTTP 客户端可继续调用旧名称，升级无需重新配对。若宿主只支持主动查询，用原任务 ID 和 `get_task` 接回进度。

## 再次启动与管理

Windows 在用户目录的 .ra-trial 下双击 RD.cmd。Linux 用 `~/.ra-trial/RD.sh`。以下参数加在启动命令后，Windows PowerShell 示例为 `& "$HOME\.ra-trial\RD.cmd" pair`。

| 参数 | 功能 |
| --- | --- |
| pair | 在另一终端开启三分钟登记窗口 |
| devices | 查看已配对设备 |
| devices remove 设备ID | 撤销该设备 |
| config | 停止后重新配置入口、端口、工作目录 |
| verify | 复核本版文件 |
| update | 停止当前实例后自动下载、校验、安装新版。需要已登录、有本仓库读取权限的 GitHub CLI 及系统 tar |
| install | 仅安装或升级，暂不启动 |

## 升级与卸载

查看 [最新清单](https://github.com/xrdiao/rd-release/blob/main/latest.json) 和下载页版本记录。等任务结束，用 Ctrl+C 停止。下载新包、核对哈希、解压到新目录，再像首次安装一样运行。新版本校验完成才会切换入口，保留用户目录 .ra-trial 下的设置、身份及工作数据。不要覆盖解压旧目录或把数据目录发给他人。旧版程序保留在 versions 内。升级失败时从原有入口重启，若已发生数据库迁移，请先恢复升级前备份。

卸载时先停止，备份所需文件，删除用户目录内的 .ra-trial 和下载的安装包。原生 Agent 和其他 RD 实例不受影响。

此包用于单机 MCP，手机端的系统自启管理、微信通道、屏幕采集、语音模型及独立 Hub 部署不在本次交付范围。
