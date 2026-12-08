# Remote Agent

> 开发进度与候选版本见[当前交接](HANDOFF.md)。

**在手机上管理电脑的 Agent、项目和终端。**

Remote Agent（RA）在自己的电脑上运行中继（relay），通过 App Server、SDK、ACP 或本地 API 连接原生 Agent。部分桌面会话可用独立的窗口传输。手机可查看流式回复、继续会话、回答提问、处理审批、编辑文件、操作独立终端和传输文件。Fusion 提供持续主工作台，由主 Agent 管理工作项并调用原生子 Agent。

手机端支持浏览器、渐进式网页应用（PWA）和 Android / iOS 原生壳。电脑需保持开机，所用 Agent 需完成原生登录。调试端口只用于支持桌面传输或侧边栏同步的应用。Agent 的账号、订阅和使用费用仍由你自行承担。

[安装与配对](#安装与配对) · [功能](#功能) · [Fusion](#fusion) · [MCP](#mcp) · [使用指南](docs/usage.md) · [安全说明](docs/security.md) · [English](README.en.md)

<p align="center">
  <img src="docs/screenshots/redacted/projects.png" alt="会话概览：电脑工具入口、Cursor 会话卡片及空闲和不常用分组，私有名称已遮挡" width="280">
  <img src="docs/screenshots/redacted/terminal.png" alt="RA 独立终端：真实初始提示符、终端列表、密码输入和命令输入区，身份及目录已遮挡" width="280">
</p>

上图为会话概览与 RA 终端初始界面。本文四张图片均采集于 **2026-11-05**，来自 Ubuntu 中继与既有配对 Chrome 的真实 `v411` 页面，视口为 402×874 CSS 像素、3 倍输出，已脱敏。后续源码已更换 Fusion 导航图标，图中仍为采集时样式。图片用于展示界面；未进行手机真机验收，终端图未演示命令执行。历史聊天与模型菜单图未作为当前界面展示，采集限制见[截图说明](docs/screenshots/README.md)。

## 安装与配对

### 准备环境

- **Node.js 22+**，原生任务另需安装并登录对应 Agent。Codex 用 App Server，Claude 用 SDK，OpenCode 用本机 API，Devin、Grok CLI 和 Antigravity CLI 用 ACP。
- 电脑安装 **Chrome、Edge 或 Chromium**，并有可用图形桌面，用于打开独立配对审批窗口。
- 手机使用支持 HTTPS 和设备密钥存储的浏览器，或原生壳。
- 使用下述公网快捷入口需安装 **`cloudflared`**；选择个人固定入口还需 **GitHub CLI（`gh`）**及自己的 GitHub 账号。临时隧道无需 GitHub 登录。`npm install` 会提示缺少的工具和对应系统的安装命令，仍可正常完成。使用 GitHub 登记的固定公网入口时，先运行 `gh auth login --hostname github.com`。RA 在发放配对码前同步 `url.json`，同步失败时终止本次配对。

```bash
git clone https://github.com/xrdiao/remote-agent.git
cd remote-agent
npm install
```

从源码运行时需有 Rust/Cargo 与本机 C 工具链。从仓库根目录构建匹配提交的 `ra-core`，并安装到默认位置。Windows 使用对应平台构建的 `bin/ra-core.exe`，也可将 `RA_RUST_CORE_BIN` 指向匹配提交的绝对路径。

```bash
cargo build --release --locked --manifest-path crates/ra-core/Cargo.toml
install -D -m 755 crates/ra-core/target/release/ra-core bin/ra-core
```

没有 `.git` 的发行包应由发布者在干净 Git 工作树运行 `scripts/deploy/build-rust-release.sh /绝对路径/ra-release.tgz` 生成。解包后保留 `ra-release.json` 与随包二进制，安装 Node 依赖后启动。Node 校验源码、清单和二进制摘要。详见 [Core 统一](docs/refactor/core-unify.md)。

Rust `ra-core` 持久化任务、原请求回执、席位调度和事件。Node 宿主提供 HTTP、WebSocket、OAuth、MCP v3、同源 PWA 和原生 Driver Host。Linux 使用私有 Unix socket，Windows 使用继承 stdio。`RA_DRIVERS` 可指定逗号分隔的已安装驱动，空字符串提供无执行驱动的宿主。见[驱动接入](docs/refactor/adding-an-app.md)与[文档索引](docs/README.md)。

### Ubuntu 快捷启动

在仓库目录运行：

```bash
./ubuntu_start/start-agents.sh
./ubuntu_start/pair.sh
```

第一条命令并行启动已安装的 Cursor、Devin、VS Code，跳过未安装的应用，并复用已经就绪的调试端口。也可以只启动指定应用：

```bash
./ubuntu_start/start-agents.sh cursor codex
```

需要桌面窗口传输时，已运行的应用需启用调试端口。Codex 对话可直接走 App Server，VS Code 侧边栏仅用于桌面同步。

第二条命令进入统一配对启动器：选择「固定入口」或「临时隧道入口」，检查或配置个人入口，后台启动或复用中继与隧道，再生成配对信息。固定入口使用自己账号下的 GitHub Pages 页面，创建新入口前会询问；隧道地址变化后，固定页面通过加密地址记录寻找电脑。关闭快捷配对终端不关闭已启动的后台中继和隧道。

### Windows 快捷启动

在安装依赖后，双击 `window_start/start-agents.exe` 或运行 `window_start/start-agents.cmd`；再双击 `window_start/pair.exe` 或运行 `window_start/pair.cmd`。这些入口使用仓库内的 PowerShell / Node.js 启动流程，同样支持固定入口和临时隧道。

只启动部分应用时，可在 PowerShell 中运行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\window_start\start-agents.ps1 -Apps cursor,codex
```

### macOS 与手动启动

只有使用桌面窗口功能时才需要以下调试端口。

| Agent | 默认端口 | 启动方式 |
|---|---|---|
| Cursor | 9222 | Linux：`cursor --remote-debugging-port=9222`；macOS：`./scripts/start-cursor.sh`；Windows 使用上述启动器 |
| Devin Desktop | 9223 | Linux：`./scripts/start-devin.sh`；其他平台为实际桌面可执行文件添加 `--remote-debugging-port=9223` |
| Codex（VS Code 插件） | 9224 | Linux / macOS：`./scripts/start-codex.sh`；Windows：`code --remote-debugging-port=9224`；启动后打开 Codex 侧边栏 |

已运行但没开启端口的应用，需要先保存工作并退出。**macOS 的 `start-cursor.sh` 会退出并重启 Cursor**。端口、可执行文件路径等配置见[安装教程](docs/getting-started.md)。

macOS 也可直接使用统一配对启动器，让它在后台准备中继和隧道：

```bash
node cli/desktop-pair.mjs
```

若希望在前台运行中继，使用：

```bash
npm run public
```

保持该终端运行，另开终端为本次 HTTPS 隧道生成配对信息：

```bash
npm run pair -- --temporary
```

已配置个人固定入口时，使用 `npm run pair`。`npm run setup` 是固定入口、可选二次验证等设置向导；它不代替启动桌面 Agent 和中继。

### 完成配对与日常连接

1. 保持电脑配对窗口打开，用手机扫描二维码，或打开配对链接；也可在对应入口输入完整手动配对码。配对信息有效期为 **3 分钟**，重新生成会作废上一条尚未过期的链接。
2. 对照手机与电脑配对窗口上的验证码，在电脑点击「允许连接」。开启二次验证时，还需输入 Authenticator 验证码。仅扫码不会直接获得控制权。
3. 连接后，从「概览」查看会话卡片，或从「项目」打开项目、新建或切换会话。电脑行提供打开项目、文件、RA 终端和文件传输入口。
4. 日后使用已授权的同一入口；iPhone 可在 Safari 中添加到主屏幕，Android 可安装 PWA。浏览器、PWA 与原生壳等入口使用各自的授权，可从已配对入口邀请添加，并核对验证码批准。

配对结束、关闭配对窗口或按 Ctrl+C，只停止本次配对，已批准的入口仍可连接。保留电脑上的 `~/.agent-remote/` 和手机入口的授权数据；临时隧道地址变化后需重新获取连接信息，固定入口则保持原地址。

`npm start` 只启动中继，不创建 HTTPS 隧道。**不能用普通 HTTP 局域网地址完成当前的设备密钥认证**；`npm run pair -- --lan` 也会拒绝普通 HTTP。需要局域网部署时应先提供 HTTPS 入口。网页麦克风、相机扫码、Web Push 与离线缓存也依赖安全上下文。依赖安装、HTTPS 部署与故障排查见[安装教程](docs/getting-started.md)。

## 原生 Agent 与默认连接

| Agent | 默认连接 | 桌面入口 |
| --- | --- | --- |
| Codex | 本机 App Server | VS Code 可同步会话目录 |
| Claude Code | Claude Agent SDK | 无需编辑器窗口 |
| Cursor / Grok | Grok CLI ACP（`app=cursor`） | 兼容旧 Cursor CDP，新版 Grok Build 编辑器会话不受管 |
| Devin | Devin Local CLI ACP | Devin Desktop CDP，按窗口与原生会话所有者附着 |
| OpenCode | 本机 HTTP API 与 SSE | 无需编辑器窗口 |
| Antigravity | Antigravity CLI ACP（`app=agy`） | 独立 Desktop CDP，CLI 与桌面分库 |

各传输的原生审批、问答、设置与会话管理以运行时发现的能力为准。接入边界和版本证据见[驱动契约](docs/refactor/external-contracts.md)。

## MCP

在目标 Relay 启用 HTTPS `/mcp` 后，可用现有 RA 配对通过 OAuth 连接支持远程 MCP 的客户端。`ra_read` 用于能力发现、会话与任务查询、文件搜索和资源诊断。`ra_control` 在控制授权范围内提交原生任务、处理精确请求、条件保存文件或执行短命令。工具和参数使用 `ra_read describe` 发现。配置及无状态 HTTP 的工具刷新规则见 [RA MCP 指南](docs/integrations/ra-mcp.md)。

## 功能

| 功能 | 当前可以做什么 |
|---|---|
| 会话概览 | 按电脑查看会话卡片及需要确认、运行、完成、空闲、不常用等状态；展开可读会话预览、查看工具进度与改动，并直接输入回复；进入完整对话继续操作 |
| 项目、收藏与批量管理 | 按项目浏览，打开或新建项目与会话；收藏会话，批量收藏或删除／归档；原生会话菜单还提供全部／常用筛选、设置常用等操作，重命名及删除／归档取决于 Agent 支持 |
| 对话与执行控制 | 查看流式回复、思考、工具执行和历史，复制内容；选择 Question 预设答案或填写自定义回答，处理执行审批；按 Agent 能力排队、编辑队列、立即追加或停止生成 |
| 模型、权限与用量 | 操作原生模型、思考强度、可用参数和权限菜单；原生提供时显示上下文占用、额度与模型价格 |
| Codex 容量重试 | 后台读取原生容量错误。自动重试默认关闭，可设置最多连续重试 1–5 次 |
| 文件编辑与预览 | 浏览项目文件，查看代码高亮、Git 标记及改动差异，在文件内搜索；编辑和保存已打开项目中的本地文本文件；预览图片、本机 PDF 和 MP4 |
| 图片与附件 | 上传手机图片和文档，批量附图、裁剪及标注；查看聊天原图，通过 `@` 或「添加电脑端文件」引用文件 |
| RA 独立终端 | 在配对电脑新建、切换和关闭交互式 Shell，输入命令、Tab 补全、调用历史和控制键；密码输入、复制／全选、调整逻辑尺寸；中继运行期间可在刷新或重连后恢复终端画面 |
| 文件管理与双向传输 | 跨目录多选下载，文件夹打包为 ZIP；批量上传文件及文件夹，显示进度、取消和重试失败项；同名可另存、跳过或覆盖；也可新建文件／文件夹、复制、剪切粘贴、压缩或解压 ZIP |
| 语音输入 | 按住说话、松开结束，中英混说转录插入草稿，不自动发送；可选电脑上的 Sherpa / Qwen，或手机系统识别 |
| 绘图与仿真画面 | Windows / Linux 上只读查看 Matplotlib、Isaac Sim、MuJoCo 等绘图或仿真窗口，选择窗口、缩放和刷新；Wayland 通过桌面授权选择共享窗口 |
| Fusion 协作 | 以原生主对话持续管理多个工作项，按任务依赖安排自己执行或子 Agent 执行，查看分工、原生内容、结果与验收证据 |
| 通知、连接与外观 | 任务完成和待确认通知，点击定位对应会话；多电脑切换、入口邀请与设备分组、可选二次验证；深浅主题、中英文、主屏幕安装 |

模型、权限、审批、会话操作和发送方式以对应 Agent、桌面版本与实际窗口能力为准。收藏与原生「常用」是不同入口；文件传输独立于聊天附件。终端由中继持有，重启中继不保留 Shell 进程，输出回看受终端缓冲区限制；文件夹上传取决于手机浏览器支持。

<details>
<summary>文件传输与语音界面</summary>

<p align="center">
  <img src="docs/screenshots/redacted/transfer.png" alt="文件下载页面：多选一个文件夹和一个文件，共两项，名称及目录已遮挡" width="280">
  <img src="docs/screenshots/redacted/voice.png" alt="语音菜单：实际安装的 Sherpa、Qwen 引擎和手机系统识别入口" width="280">
</p>

文件图展示多选下载页面，未实际执行传输；语音图展示已安装引擎，未录音或切换引擎。更多操作见[使用指南](docs/usage.md)。

</details>

## 可选能力与平台要求

| 能力 | 安装或运行要求 |
|---|---|
| RA 终端 | 使用电脑账号的 Shell，按 Bash 的 `--rcfile` 和 Readline 方式初始化。Ubuntu 与 Windows 已支持并纳入自动化测试：Windows 需安装 Git for Windows，仅支持 Git Bash，不支持 PowerShell／cmd；macOS 尚待验证。界面采图目前仍仅 Ubuntu。初始目录须为电脑本地目录 |
| Sherpa CPU 语音 | `npm run voice:setup`；Python 3.10+（Windows 通过 `py -3` 创建环境），模型约 615 MB，运行依赖另计；Windows 语音仅支持 Sherpa |
| Qwen3-ASR-1.7B 语音 | `npm run voice:setup -- --engine qwen`；当前安装入口要求 Linux / NVIDIA GPU，使用官方 vLLM 流式接口，模型约 4 GB，运行依赖另计 |
| 网页录音 | HTTPS 和麦克风权限；电脑需已安装所选引擎。选择引擎与打开麦克风是独立操作 |
| 手机系统识别 | 浏览器或原生壳实际支持系统识别；不经电脑语音引擎，是否联网由手机系统／浏览器决定 |
| Windows 解压 ZIP | 本机可用的 Python 3（启用 `py -3` 或将 `python.exe` 加入 PATH） |
| Windows 绘图／仿真画面 | 支持 `gdigrab hwnd=` 的 FFmpeg |
| Linux X11 绘图／仿真画面 | FFmpeg、`xprop`、系统 Python 3 |
| Linux Wayland 绘图／仿真画面 | 桌面共享授权、PyGObject、GStreamer / PipeWire |
| 通知 | 网页使用 Web Push；Android 壳使用通知事件流；iOS 壳使用 APNs 转发服务，具体可用性取决于权限、后台运行和服务配置 |

语音安装器会询问并创建独立 Python 虚拟环境，下载模型与依赖。本机引擎在电脑处理音频；Qwen 首次加载与就绪可能需要等待。详见[语音说明](docs/voice-input.md)。原生壳需要单独构建或更新，发布网页不会升级已安装的壳；iOS 推送部署见 [push-service/README.md](push-service/README.md)。

## OpenCode 本地 Agent

RA 可以直接连接 **OpenCode 的后台服务**（本轮原生验证使用 1.18.0），无需打开 OpenCode 桌面窗口或终端交互界面。OpenCode 负责模型调用、文件工具和命令执行，RA 提供手机端的项目与会话、流式回复、工具记录、审批及提问回复。

先在 OpenCode 中配置可用模型。例如本机 Bonsai 2 使用 `local-bonsai/bonsai2-27b`，推理接口为 `http://127.0.0.1:18080/v1`。保持模型服务运行，在手机菜单「Agent 管理」中勾选 OpenCode，点击「启动所选 Agent」，即可在电脑后台启动；也可以在电脑上执行：

```bash
./scripts/start-opencode.sh
```

手机和脚本使用同一启动逻辑：默认运行 `opencode serve --hostname 127.0.0.1 --port 4096`，服务已运行则复用。OpenCode 使用独立后台进程，不打开窗口，关闭启动终端或重启 RA 中继不会结束该进程；日志位于 `~/.agent-remote/start-opencode.log`。中继重启时手机会短暂重连，OpenCode 中正在运行的调用继续执行。

继续使用既有手机配对入口，在「切换 Agent」中选择 OpenCode，或从概览中的 OpenCode 项目进入会话。通过「项目/会话」可以选择本机目录、新建会话和加载原生历史；项目操作直接调用后台接口，不启动编辑器窗口。

RA 默认连接 `http://127.0.0.1:4096`；OpenCode 使用其他地址时，在启动中继时设置 `OPENCODE_URL`。模型和思考强度菜单读取 OpenCode 实际提供的候选，「默认（服务端）」保留服务端思考设置。

手机菜单「权限模式」可选择「手动审批」或「自动审批」。手动模式显示实际补丁或命令，由用户选择「允许一次」或「拒绝」；自动模式通过原生审批接口逐次批准当前会话已有及后续的工具请求，不改变 OpenCode 全局配置，也不影响其他会话。切回手动后停止后续自动批准；已发出的批准继续生效。模式按 OpenCode 服务地址和会话 ID 保存到 RA 的 `~/.agent-remote/state.json`，重启中继后保持退出前的设置，恢复自动模式后继续处理待审批请求；新会话默认手动。模型提问仍需用户回答。

顶部上下文显示最近一次有效模型调用的 token 用量占比，点击可看实际 token 数、模型上限、实际模型和调用时间。统计包含输入、输出、推理和缓存 token，不累计整个会话；生成期间保留上次调用数据，尚无统计时显示「尚未统计」及已知上限。本机 Bonsai 上限从 OpenCode 模型配置读取，为 131072 tokens（128K）。

文件预览与高亮、RA 独立终端沿用现有入口。OpenCode 支持普通会话和 Fusion 子 Agent；跨电脑派工使用单独授权的 RA Peer 工作区。原生审批、问题和会话数据以 OpenCode 后台为准。

OpenCode 聊天附件中的文本、代码文件直接读取；Excel（`.xlsx`）、Word（`.docx`）、PowerPoint（`.pptx`）和 PDF 通过 `officeparser` 提取文字，再以 OpenCode 原生文本附件输入。旧 Word（`.doc`）先由本机 LibreOffice 转换；使用该格式需安装 LibreOffice。解析失败时不会向会话写入附件，上传项保留，可移除或重试。扫描 PDF 没有可提取文字时会提示改为图片发送，不自动启用 CPU OCR。

PNG、JPEG、GIF、WebP 保留图片输入，需要 OpenCode 所选模型和推理服务支持视觉；本机 Bonsai 已加载配套视觉组件。上传新文件后，后续文字追问仍可读取其内容。已经存入历史的不支持二进制附件需单独移除，修复发送代码不会自动更改旧会话。

## Fusion

Fusion 是 RA 的持续主工作台。Codex、Claude、Devin、Grok CLI（RA 标识为 `cursor`）和 Antigravity CLI 可作为主 Agent 或子 Agent，OpenCode 可作为子 Agent。Fusion 全部使用后台传输，实际候选以执行电脑的原生能力和模型菜单为准。项目需由执行电脑直接访问。跨电脑派工使用已授权的 RA Peer 工作区。详见[当前交接](HANDOFF.md)。

### 开始使用

1. 从底部「Fusion」进入，选择执行电脑并打开或新建该机可访问的项目。其他机器上的项目请切换到目标机器的 Remote Agent。
2. 读取原生模型候选，选择主模型、实际可用的思考强度和成本偏好，点击「启用主 Agent」。启用时创建独立原生主会话。
3. 在主对话输入需求。主 Agent 可持续管理多个工作项；每项记录目标、范围、计划与验收标准。按项目规则和已有授权确认方案，已确认范围内的分工不重复请示。
4. 打开「Agent 关系与分工」或「任务与证据」，查看任务依赖、执行软件与模型、原生对话、执行记录、成本理由和逐项验收。可补充需求、回答问题、处理原生审批、停止任务，或核对状态后继续。

主会话使用普通对话的模型、权限、文件与终端入口。子会话会保留上下文，同一任务可继续调用，不按固定轮数在两个软件间轮流转发。主 Agent 也能登记后直接执行自己实际项目中的工作，其他项目可通过工作项委派。

### 分工、成本与权限

- **分工按依赖安排。**主 Agent 根据输入产出、共享文件与命令等资源决定串行或并行。同软件也可并行，不同软件也可串行；任务范围记录不等于文件锁，需要主 Agent 识别冲突。一个工作台明确归属执行电脑，手机可切换查看多台电脑的工作台。
- **成本偏好有省钱、均衡、性能三档。**决策比较自己执行、委派以及规划、评审、上下文传递和返工的预计总成本；候选模型与报价来自实际原生资料。可选预算必须有可核实的原生单位与报价，未知金额保留未知，账号总用量不等于单任务账单。
- **授权与原生审批分别处理。**项目的 `AGENTS.md`、用户确认范围和桌面 Agent 的权限审批继续生效。派工授权不会自动批准原生权限；Fusion 提示要求主、子 Agent 不另行嵌套派工、不创建 worktree、不自行合并、提交、推送或发布。
- **完成以证据为准。**执行结束后交由主 Agent 按验收标准评审，必要时续接返工；排队、原生接受、执行结束和验收通过分别记录。停止、失联、额度不足或结果未知不算完成，恢复时先核对原生执行状态。

实现和状态细节可参考 [Fusion Super Agent 文档](docs/baselines/07-fusion.md)；当前界面和可用操作以源码及实际运行结果为准。

## 原理与安全

```text
手机浏览器 / PWA / 原生壳
          │ HTTPS 固定入口或隧道
          ▼
    本机中继（默认 3939）
          ├── 后台：App Server / SDK / ACP / 本地 API
          └── 桌面：旧 Cursor CDP / Devin Desktop / Antigravity Desktop
              VS Code Codex 侧边栏刷新为可选同步
```

个人固定入口托管手机网页与加密的电脑地址记录，实际对话和操作由手机连接本机中继完成。RA 终端由中继创建本机伪终端（PTY），文件传输走独立 HTTP 接口；Fusion 的主、子 Agent 使用真实原生会话执行。

每个已授权入口持有自己的设备密钥，连接与操作需要令牌及密钥签名；单独复制连接令牌不等于迁移设备密钥。二次验证使用基于时间的一次性密码（TOTP），可按需开启：

```bash
npm run 2fa
npm run devices
npm run devices -- remove <设备ID>
```

RA 能操作当前电脑用户的真实文件与终端。只配对可信入口，保护 `~/.agent-remote/`、配对链接、手动配对码、令牌和调试端口；设备分组用于管理入口，各入口仍需认证。详见[安全说明](docs/security.md)。

## 文档与开发

[文档导航](docs/README.md) · [当前开发交接](HANDOFF.md)

| 文档 | 内容 |
|---|---|
| [安装教程](docs/getting-started.md) | 依赖、平台命令、固定入口、配对与故障排查 |
| [使用指南](docs/usage.md) | 项目会话、附件、终端、文件与画面操作 |
| [语音输入](docs/voice-input.md) | 引擎安装、切换与麦克风要求 |
| [安全说明](docs/security.md) | 连接、设备入口、配对和二次验证 |
| [截图说明](docs/screenshots/README.md) | 真实采集环境、脱敏与历史图片限制 |
| [功能基准](docs/baselines/README.md) | 功能与检查／修改导航 |
| [Fusion 功能基线](docs/baselines/07-fusion.md) | 主工作台、原生会话、任务与验收记录 |
| [已知问题与修复记录](docs/problem.md) | 问题背景与处理记录 |

详细文档与设计记录可能包含旧流程，当前入口和功能边界以本 README、源码及实际界面为准。

源码目录：`server/` 中继、应用适配与 Fusion；`app/` 手机网页；`lib/` 认证、文件、通知等公共能力；`cli/` 设置与配对工具；`ubuntu_start/`、`window_start/` 平台快捷入口；`android/`、`ios/` 原生壳；`push-service/` iOS 推送转发服务。

日常静态检查和配对浏览器验收使用各自入口。

```bash
npm run check                       # 静态检查
RA_CHECK_JOBS=4 npm run check       # 按宿主资源调整语法检查并发
npm run qa:browser -- --list         # 查看配对浏览器场景
```

独立开发和验收工作默认并行。执行模型分配文件、构建输出、配对入口和测试会话。已就绪的静态检查随修改执行，配对浏览器在对应构建冻结后验收。修改、验收和发布流程见 [AGENTS.md](AGENTS.md) 与 [浏览器验收指南](scripts/browser-tests/README.md)。

## 许可与致谢

[MIT License](LICENSE)。参考项目：[cursor-remote-lite](https://github.com/Suchenl/cursor-remote-lite)。
