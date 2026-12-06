# 分区配对浏览器检测

用例编号及历史覆盖标记见 [当前覆盖表](COVERAGE.md)。运行 `npm run qa:browser -- --list` 核对当前用例，其 refs 字段保留 F、R、X、S、W、M 编号映射。编号表示关联范围。完整主动审计的范围与证据规则见 [全项目主动审计](../../docs/testing/full-project-audit.md)，功能预期见 [功能基准](../../docs/baselines/README.md)。

候选入口使用 `scripts/paired-browser.mjs` 和已有 Chrome 注册文件。正式入口 `scripts/browser-tests/official.mjs` 复用同一个 runner 和已登记的正式 QA 专用配对。操作通过页面点击、输入和文件选择完成，回读页面和目录接口核对原生身份及回执。

本轮实际检查与已发现失败见 [VALIDATION.md](VALIDATION.md)。

## 按改动快速检查

日常按 `git diff` 确定受影响的软件和 `--case`。静态检查和源码修改交叉并行，配对浏览器在必要检查覆盖最终源码并冻结构建后执行。共享流程变动才扩展到其他应用，未受影响的通过项沿用原证据。完整套件用于发布或明确要求的验收。

```sh
# 读取相对 HEAD 的暂存、未暂存、未跟踪变更并建议场景，无浏览器连接
npm run qa:browser -- --suggest-from-diff

# 在修改期间执行已就绪的检查
npm run check -- --only syntax,app-globals --changed

# 最终需要完整静态和可交付指纹时
node scripts/check.mjs --freeze > _shots/qa-freeze.json

# 示例：只检查 Devin 草稿和跨项目流程
npm run qa:browser -- --suite workflow --case composer.drafts,sessions.project --apps devin

# 示例：只读检查四应用会话打开与模型数据
npm run qa:browser -- --case overview.card,conversation.body,models.read --apps codex,cursor,devin,opencode

# Claude 使用独立 QA 配对与 targets.claude.A 专用种子会话
npm run qa:browser -- --registry <QA注册文件> --targets <目标文件> --suite full --apps claude --case claude.session,claude.native-next --jobs 1 --expect-source <冻结产品指纹>
```

`claude.native-next` 在本轮独立项目内发起只读 Bash 命令，等到该命令的单次批准边界后点击追加。成功须有同一个原生 result UUID，同时包含原消息与追加消息 UUID。原生自然落到下一轮时保留其回执并标为未达同轮判据。现有四应用场景维持原覆盖范围。

`npm run check` 默认执行 `syntax,protocol,page-exports,imports,app-shell,app-globals`。`--only` 按名称选择，`--changed` 仅缩小逐文件语法范围，删除文件无需做语法检查，其他所选检查保持全量依赖。语法并发默认由系统可用 CPU 决定，可用正整数 `RA_CHECK_JOBS` 调整。`app-globals` 检查 HTML 实际执行的脚本及跨文件名称引用，能区分初始化和延后调用，属于静态名称解析检查。`--freeze` 要求完整范围，并核对工作树与暂存区差异和场景清单。成功时用标准输出返回单行 JSON，诊断写到标准错误。

冻结 JSON 的 `diffSha256` 是 `app/`、`server/`、`lib/` 及包声明的实际文件内容指纹，涵盖未跟踪的非忽略源文件，和旧正式记录中的 `sourceDiff` 各自保留。`qaSha256` 核对 `scripts/`。运行前给 `--expect-source` 传入冻结 JSON 的 `diffSha256`。两个入口在连接前核对，并在汇总时重新读取。运行期文件通知可用时，源码区域变更会停止新 Task 并使报告失效。文件通知受操作系统限制，首尾指纹相同只证明两个时点一致。

执行模型给每个 Worker 分配一个独立配对的浏览器配置。并行命令也各自使用不同入口。中断后先核对进程和本轮 `resources.json`，再清理登记的专用资源。

`--mobile` 会核对正在执行的网页版本、当前 Service Worker、应用作用域内的缓存及入口文件哈希，并将取证写入 `results.json` 的 `candidateCache`。候选中继启动后也要核对它的进程和源码来源。更换候选中继后，使用同一专用配对身份重新验证受影响场景。

同一会话的创建、草稿或发送前置条件失败后，后续依赖它的场景立即记录 `blocked`，保留首次失败，不重复等待 20 秒；其他会话及独立的菜单、文件等检查继续执行。草稿显式拒绝立即报错。每项结束关闭遗留文件预览、取消未处理的确认框，遗留遮挡计入脚本错误，原始产品错误不被收尾错误覆盖。不会自动确认未知操作。

`fold/models/commands/terminal` 复用本轮 A 会话，A/B、队列、生成、问题和文件修改按各自用途隔离。只读长历史和工具样本通过 `--targets` 登记并跨轮复用；真实问题没有产生时明确记录缺样本，模型已结束便停止等待。缺少长历史的会话不能代替长会话验收。

OpenCode 显式新建会话通过原生接口立即取得 ID，空会话无需发送标记消息即可检查；仅打开尚无会话的项目仍可保留未创建入口。`sessions.native-created` 检查四应用空会话的原生持久记录和电脑端目录，`sessions.id-read` 使用 `--targets` 中的 `devin.cold` 样本检查未在桌面展开的会话。`workflow` 不发送消息补造 ID。

生成场景只审批本轮隔离会话中含本轮标记的测试命令，使用手机卡片的单次允许按钮；不改变用户已有会话或全局审批设置。原生模型明确返回 API 无法连接时记录环境受阻，同批次后续生成不重复尝试。停止检查会展开输入区；收尾先停止仍在运行的测试会话，再按原生能力删除或归档。

常驻模拟测试、单元测试和通用夹具已删除。功能验收仅使用本目录的配对浏览器场景；精确时序／协议验证需要本轮临时夹具，放在 `_shots/`，用后删除。静态语法、协议和 page exports 检查继续保留。当前范围见 [COVERAGE.md](COVERAGE.md)。

## 批次修改与并行增量验收

正常验收使用会话级动态任务池。rong 默认 4 个 Worker，可按实际独立配对资源用 `--jobs` 调整。lihe 由执行模型使用 `--jobs 1` 逐软件验收，完成收尾再继续。实际共享目标由执行模型安排序列。历史分波和租约报告保留其原始证据。

### 修改与验收的固定批次流程（2026-11-28 用户确认）

与仓库根目录 `AGENTS.md` 的「修改与验收流程」一致。

1. **并行修改与静态检查**：按 Git 差异、覆盖矩阵及原始失败确定影响范围。执行模型按实际读写范围并行安排分析、修改、子 Agent 和已就绪的独立检查。检查结果直接反馈修改，后续改动影响原结果时仅补对应检查。`npm run check` 包含语法、协议和导出检查，可用 `RA_CHECK_JOBS` 调整语法检查并发。差异与场景目录由实际需要单独检查。
2. **冻结待验构建**：确认相关修改完成，汇总覆盖最终源码的必要静态结果，补齐缺失或失效的部分，记录 Git 和构建指纹。冻结后进入对应的配对浏览器验收。
3. **统一加载与版本核对**：同一批测试使用同一待验构建，核对前端、Service Worker、缓存字节、后端进程及目标电脑。正式中继仅经授权按已验证的保活和回退流程必要时重载，保留 MCP、原域名、OAuth、配对及回执；测试运行时禁止修改或重载任何相关 Worker 的构建。
4. **集中动态验收**：通过静态门禁后启动真实配对浏览器。Worker 完成当前工作流的原生回读和清理后动态领取下一项。共用前置条件探测一次，同会话操作按实际依赖复用。执行模型安排共享资源操作先后，独立分区继续。优先复验 FAIL、受影响的 PASS、前置已解除的 BLOCKED/NOT_TESTED。
5. **动态失败后的批次循环**：收集原始失败、回执和影响范围。共有前置失败时记录依赖项 BLOCKED 并收尾受影响的执行器，独立任务继续。同一构建的浏览器验收收尾后开始下一批修改与静态检查，再冻结并定向复验。验收期间保持对应源码、构建和运行环境稳定。
6. **统一交付**：保留可证明未受影响的既有 PASS 及对应构建、证据与沿用理由；汇总各 Worker 的退出码、独立用例状态、原生回执、耗时、日志、截图、资源清理及残余问题，更新 HANDOFF/STATUS/REPORT/coverage matrix。业务增量沿用已通过的真实并发门禁。Codex 完成单机基础功能后，ChatGPT 进行最终独立集成验收。

若用户明确要求紧急定向验收，可限定范围例外；仍不得伪造通过、混用版本或误操作现有用户资源。正常不要求用户亲自操作手机来替代配对浏览器验收，原生硬件和其他平台独立记录。

### 并行调度

```sh
# 仅查看上次报告里仍需增量核对的场景，不连接任何服务
npm run qa:browser -- --list --recheck _shots/mobile-v533-official/coverage-matrix.json

# 使用已有的四条独立正常配对，资源不足时调低 --jobs 并保留实际配对
npm run qa:browser -- --mobile --jobs 4 --registry _shots/qa-a.json \
  --worker-registries _shots/qa-b.json,_shots/qa-c.json,_shots/qa-d.json \
  --suite workflow --scheduler pool --duration-history _shots/previous/results.json \
  --case composer.drafts,models.change --apps cursor,opencode
```

`--recheck` 仅选择报告中的失败、受阻和未执行项。用现有 `--case` 追加约束，复验明确受本次变更影响的既有通过项时，单独用 `--case` 运行。按 Ctrl+C 停止后续场景，当前原生回读和专用资源收尾继续。每个 Worker 和总汇报告分别记录耗时与退出状态。

每个实际 Worker 建立一次浏览器连接，记录当时的视口、栏目、草稿及会话和配对状态。后续 Task 复用该连接，各用一个 Context、资源清单和独立清理。Worker 结束时恢复现场再关闭连接。各 Task 的 `results.json`、`progress.jsonl`、`resources.json` 和截图在唯一的 Task 子目录，Worker 报告记录一次预检和恢复的耗时。连接不可恢复或清理未能确认时退出相关 Worker，其他可用 Worker 继续。只查原 operation ID 确认 UNKNOWN。

- `--apps`、`--blocks`、`--case` 配合 `--jobs N` 筛选。默认 4 个 Worker，按宿主负载和实际可用配对增减，`--jobs 1` 串行执行。长工作流优先使用相同阶段的实测开销，`--duration-history` 可传入多份 JSON 报告。纯读取、独立文件操作可作短任务接力。
- 不同会话默认并行，同软件也适用。每个 Worker 使用独立的正常配对 Chrome profile/registry、CDP 端口、测试项目、会话、终端及输出目录。生成、排队和限流由原生 Agent 调度。记录实际限流和原生回执，以便定位对应请求。
- 执行模型判断是否会同时写同一会话、切换同一桌面视图或占用同一系统通知入口，并显式排列这些操作。生成等待、精确目标读取和独立文件工作可同时执行。记录本轮必要顺序的实际原因。调度器按可用 Worker 和真实用例前置动态派发。
- 每轮统一核实目标电脑、运行中后端、前端版本、Service Worker、源码/缓存哈希；每个 Worker 起测独立回读，发现版本混用停止相关 Worker，不混合 v530/候选版等不同构建证据。正式环境测试必须经用户授权；候选隔离环境仍保留现有安全要求。

### 工作流复用与依赖

- 同一 Agent 共享一次前置探测：版本、登录、运行时 capability、可用原生会话、模型、生成条件。每个前置条件失败保留一次真实失败/阻塞证据和依赖列表，相关用例直接 BLOCKED，不逐个等待相同超时；其余独立用例继续。解除前置阻塞后只重跑相关依赖，不将未执行项记为通过。
- 将可共用状态的用例组织为真实工作流，例如：创建专用会话 → 发送并核对原生 ACK → 运行状态/用量 → 队列/Steer → 停止与原生状态回读 → 再发验证恢复；问题卡片、权限、长历史等共享符合条件的真实样本。每个功能仍保留自己的断言、用例 ID、原生身份及结果。一个步骤失败时仅阻断依赖它的后续步骤。
- Codex 或 Cursor 同时选择 `execution.generating-navigation` 和 `execution.live-stats` 时，二者复用同一次真实生成、专用会话与最终清理。统计面板与采样、导航与正文分别保存断言并引用同一原生消息。排队、追加与停止各可使用独立测试会话。
- 只读观察可安全并行，实际 UI 写操作必须走真实配对浏览器。原生只读回读用于证据，不用直接调用产品写接口、模拟 DOM、伪造 ACK 或假数据代替操作。设置单场景与工作流期限；超时记录根因，不用盲目延长等待掩盖故障。

### 增量复验、汇总与交付

- 按 Git 差异及真实依赖选择检查和用例。已就绪的静态检查随修改并行，冻结前核对证据是否覆盖最终源码。适配器变更覆盖对应 Agent，共享协议、调度、认证或状态变更覆盖受影响的 Agent 与跨模块用例。
- 优先重新运行 FAIL、前置条件已解除的 BLOCKED、以及因本轮修改失效的 PASS。其他已通过且可证明未受影响的原始证据可沿用，报告注明版本、哈希、证据路径与沿用理由；不能沿用旧版失败作为新版结论，也不能把未重新执行写成新 PASS。
- 统一调度报告合并各 Worker 的用例 ID + Agent + 版本/构建标识、结果、前置失败、failureKind、原生回执、日志、截图及清理状态；用 run ID/Worker ID 唯一标识输出，避免并发报告覆盖。保留各 Worker 原始 results/progress/resources，汇总 PASS、FAIL、BLOCKED、UNSUPPORTED、NOT_TESTED/manual，按最严重结果返回退出码，不能吞掉失败或漏记未运行项。
- 每个 Worker 清理自己登记的资源。若某 Worker 超时或崩溃，独立任务继续，按原生身份核对并清理受影响的专用资源。正常配对身份可跨轮复用。
- 沿用已通过真实门禁的会话级核心架构。业务批次沿用并发证据。调整 Worker 数量时按原数量和目标数量做必要的同构建同覆盖验证，记录真实并发、资源等待、原生回执和清理。会话级调度语义须经用户明确批准才可变更。
- Codex 负责修改、静态检查及手机版单机基础功能的配对浏览器验收；ChatGPT 负责最后独立集成验收。浏览器通过不等于 Android/iOS 原生硬件或 Windows 实机通过。

## 执行

在仓库根目录运行，无额外依赖：

```sh
# 离线查看场景、软件、写入级别和原文档编号
npm run qa:browser -- --list

# 默认只读：连接、主页、打开已有会话、摘要、历史、工具、模型菜单、统计
npm run qa:browser

# 指定区块或精确用例，只跑本次修改影响的功能
npm run qa:browser -- --blocks overview,conversation --apps codex,cursor
npm run qa:browser -- --case overview.card,conversation.body --apps codex
npm run qa:browser -- --suite workflow --case files.invalid-path,files.operations --apps cursor

# 工作流：包含独立测试项目、草稿、重命名、模型切换、文件落盘、终端
npm run qa:browser -- --suite workflow --blocks sessions,composer,terminal --apps codex

# 完整自动化：额外发送真实消息、使用模型额度、排队、停止、问题与 Fusion 子任务
npm run qa:browser -- --suite full --apps codex,cursor,devin,opencode

# 手机版单机验收，使用已经正常配对的隔离候选配置
fingerprint=$(jq -er '.diffSha256' _shots/qa-freeze.json)
npm run qa:browser -- --mobile --suite full --registry _shots/isolated-registry.json \
  --apps opencode --expect-source "$fingerprint"

# 经授权的正式只读 smoke，使用该主机已登记的配对证明
node scripts/browser-tests/official.mjs --jobs 4 --suite smoke \
  --case connection.ready,client.version,overview.levels --expect-source "$fingerprint"

# 经授权的正文与概览定向生成验收，沿用四个正式配对
node scripts/browser-tests/official.mjs --jobs 4 --suite full --apps codex,cursor,opencode \
  --case conversation.generated-images,conversation.rich-rendering,overview.live-transitions,conversation.tasks \
  --expect-source "$fingerprint"

# 重复导航与菜单读取；--max-open-ms 为可选的 P95 门限，不设置则仅记录速度
node scripts/browser-tests/official.mjs --jobs 4 --suite stress --apps codex \
  --case stress.open,stress.menus --iterations 20 --max-open-ms 1500 \
  --targets _shots/browser-targets.json --expect-source "$fingerprint"

```

`--suggest-from-diff` 合并同一路径的功能映射，按用例支持的软件选择 `workflow` 或 `full` 等套件。无可靠映射的源码列入 `unknown`。RA 自动容量和提交边界需要独立证据。

套件互相明确区分：`smoke` 只执行 `read`；`workflow` 执行 `read/write`；`full` 执行 `read/write/generate`；`stress` 只执行重复压力用例。未选中的写入／生成用例保留为 `not-run`，不会被算成成功。按 `--case` 筛选也需选对套件。

- `conversation.body` 检查实际正文归属，并在 `#items` 检查坏图、意外 HTML 标签文本及页面横向溢出。
- `conversation.generated-images` 在专用项目里要求模型优先使用原生图片工具。没有原生图片工具时，模型用代码工具现场生成 PNG，再以 Markdown 引用。记录来源、签名响应、DOM 解码、文件哈希、去重、放大和路径。原生工具确有输出时检查工具行对应的独立图片。最终图与工具图各自断言。
- `conversation.rich-rendering` 核对同一轮的原生 Markdown 和实际表格、代码复制控件、KaTeX、HTTPS 链接及可用的思考控件。两个生成渲染场景都先回主页，再抛开浏览器缓存刷新，确认原配对和精确线程的原生回读后复验。
- `overview.live-transitions` 使用真实专用会话观察卡片、运行计数、完成未读排序和重开后已读。`overview.status` 仍检查既有会话状态保存与恢复。
- `conversation.tasks` 优先读取 `--targets` 登记的 `tasks`、`A`、`long`，核对原生进度、展开项和同会话重新进入后的折叠状态。Codex 在 `full` 缺样本时走专用项目，要求模型现场调用原生计划工具。`smoke` 和 `workflow` 只读。

参数：`--registry PATH` 指定既有配对配置，`--computer ID` 核对执行电脑（需先在浏览器选择该电脑），`--timeout 20000` 控件和导航超时，`--generation-timeout 120000` 原生生成超时，`--fusion-app codex|cursor|devin` 指定主 Agent。Devin 沿用本机网络配置，脚本不设置代理。OpenCode 服务及本地模型需提前启动；脚本不会启动、下载或替换模型。

`stress.last-target` 每个阶段受 `--timeout` 限制，整组受 `--stress-timeout 180000` 限制。终端显示轮次，`stress-progress.jsonl` 记录各阶段起止及最后失败位置，`results.json` 记录该场景的导航代次、原生连接回执和首屏发布。

检测进程必须运行在**配对执行电脑本机**，以便创建隔离目录、核对真实文件、驱动本机浏览器。不能用当前电脑的文件系统核对第二电脑。

`--mobile` 使用 390×844 手机视口和 CDP 触控，要求 `isolated: true`、独立回环端口、同一 `ra-mobile-qa-*` 目录下的候选 HOME、数据目录及 Chrome profile。先在候选中继走现有验证码和机主批准流程，完成单独配对，再传入 `--registry`。执行器会检查已签名的 `/api/hub` 响应为 `disabled`。测试会话和项目放在候选 HOME 内。运行报告记录签名连接、真实发送回执和原生会话身份。外部 Hub、跨设备和真机硬件能力另行验收。

正式入口读取本机 `_shots/mobile-v533-official/` 的 `cutover.json`、原 OAuth 连续性回执、既有 registry 和签名身份文件。可用 `RA_QA_OFFICIAL_EVIDENCE_DIR` 指向本机实际登记目录，用 `RA_QA_IDENTITY_FILE` 指向已核对过的既有身份文件。正式运行核对监听 PID、工作目录、页面版本、活动 Service Worker、缓存字节、设备签名、手机视口和实际 Hub 状态。推送脚本的缓存键取自冻结 Service Worker 的导入和预缓存声明。测试范围用 `--case` 明确指定。

总览状态检查看[功能入口与正式命令](../../_shots/rong-v543-overview-status-20261129/RECHECK.md)。同一原生状态比较器供主输入、卡片发送、外部 MCP、桌面和本机 API 用例复用，各入口分别保存回执。外部 OAuth 只使用当前进程收到的机主授权，不读取浏览器身份文件或凭据库。待真实失败、停止、未知、问卷或审批需有对应原生样本，再按应用及入口分别登记结果。

本机扩展场景按[正式命令与样本](../../_shots/rong-v542-single-host-full-browser-cases-20261129/RECHECK.md)选择。正式压力套件同样要求明确 `--case` 和原 Worker 签名/缓存校验。选用多个 Worker 时为各用例保留各自真实项目、线程、标签与 PTY。双标签、窗口捕获、全局机主临时窗口及两个 Fusion 子任务按实际资源清单分配。缺少长会话、原生问卷、过程帧、旧缓存、重启前快照或已启用的 2FA 时结果单列。Chrome 视口执行范围与 Android/iOS 真机范围分别登记。

`connection.pairing-device` 的正式验收需明确授权和本轮 `--targets` 配置。已登记 QA Worker 负责机主侧操作，临时浏览器上下文走验证码和机主批准。签名读取、同一临时签名再次读取的拒绝、撤销及原设备清单回读分别记录。2FA 按服务实际配置单列，正式环境的全局策略保持原值。

## 长会话样本

默认只读用例选择各软件的空闲会话。历史和工具用例需要有对应内容的真实样本，可在 `_shots/` 写 JSON 后通过 `--targets` 指定：

```json
{
  "codex": { "A": "真实会话ID", "long": "包含分页历史和工具的真实会话ID", "tasks": "包含原生任务的真实会话ID" },
  "cursor": { "long": "真实会话ID" },
  "devin": { "long": "真实会话ID" },
  "opencode": { "long": "真实会话ID" }
}
```

```sh
npm run qa:browser -- --blocks conversation --targets _shots/browser-targets.json
```

指定样本不存在、没有更早历史、没有工具、模型没有产生原生问题等情况记录 `blocked`，报告缺少什么样本。脚本不会拿空会话替代长历史并计为通过。

Cursor 的 `conversation.history` 单独记录本地缓存展开，随后以同一线程的远端游标请求原生页。报告核对当前选择、请求 ID、WebSocket、返回页游标和消息 ID，并检查合并后 ID 增长、首屏保留及去重。

## 区块与断言

| 模块 | 原文档 | 自动化检查内容 |
| --- | --- | --- |
| `connection` | F01/F02/F21，R12 | 原配对认证、WebSocket、设备管理、主动重连后会话与草稿、未授权目录请求 |
| `overview` | F03/F04/F05，R01/R02 | 栏目切换、折叠打开与展开摘要、600 字／3 工具限制、展开 A 打开 B、收藏恢复、原生运行与完成未读迁移 |
| `sessions` | F04/F05/F09，M02/M03/M05 | A/B 独立项目真实路径、新建、切换、重命名原生回读、Codex 分叉与权限、批量选择取消 |
| `composer` | F06/F11，R10 | 正文／卡片草稿共享与隔离、真实发送回执、清空重进、后续草稿、输入历史、横竖屏折叠、长文本和斜杠、纯图片缩略图、队列修改删除／Devin 取回。Codex 另验三图排队、取消指定图、真实 `@` 文件引用及明确发送失败后的草稿保留 |
| `execution` | F06/F08/F16/F17，R05/R06/R11 | 队列自然发送、队列立即发送、停止、生成中 A/B 导航、统计采样、原生斜杠菜单和 compact 候选 |
| `conversation` | F07/F18，R06/R07/R08/R10 | 正文与摘要身份、渲染健康、生成图片和富文本冷回读、原生任务清单、历史 ID 去重和增长、工具详情展开收起、横竖屏范围、OpenCode 空助手条目 |
| `models` | F08，S02 | 原生模型／强度／权限菜单、Codex 三种权限、切换回读恢复、百分比有效值及长小数 |
| `questions` | F09 | 本轮原生问题产生、A/B 切换保留、通用请求或 OpenCode 问卷回答回执 |
| `files` | F04/F10/F12 | 隔离中文文件预览编辑与落盘字节、错误目录重试、隐藏开关、复制/移动及同名处理、中文 ZIP 与空目录往返、真实上传／浏览器下载和 SHA-256 |
| `terminal` | F13，R03 | 独立 PTY、真实 cwd、命令输出、列表身份、终端→主页→B、输入折叠和保留命令 |
| `fusion` | F19，X01/X02/X03/X04/X05/X07/X08/X09/X10/X11/X12 | 目录及主会话身份、新项目配置、普通会话往返、关系面板、重命名和收藏恢复、主 Agent 直接回复、单子任务派发审阅交付、停止、清理。`fusion.advanced.parallel`、`fusion.advanced.dependencies` 和 `fusion.advanced.rework-reuse` 使用各自的专用工作台核对原生运行、审阅、交付及主控终态 |
| `client` | F14/F15/F20 | 版本、PWA 清单、缓存信息、主题／语言切换恢复；设备专属项保留待验 |
| `stress` | F16，S01/S02/S03/S04/S07/S08 | 重复打开关闭、交替长会话、A/B 切换、模型菜单读取、逐次时延与中位数/P95/最大值 |

这些是实际代码断言的边界。例如队列“立即发送”不代替输入框的“立即追加”，统计对象存在不代替速度准确性，工具展开不代替所有文件差异、文件哈希不代替所有媒体格式。以下条目列出还需按实际入口补验的证据。自动化场景及其最新结果见当前覆盖矩阵。

- F02/F21：目录包含 `connection.pairing-device.2fa`，通过条件包括真实启用的第二因素。越权多目标另取证。
- F05/F06：批量实际归档删除、原生桌面双向编辑竞争、延迟发送回执覆盖新草稿、IME、其他应用的 `@` 文件引用及输入框立即追加仍需对应场景。清理优先执行原生删除，没有删除入口时执行归档并记录。Devin 云端归档需单独验收。
- F07/F09：搜索／定位／复制全部分支、每种应用的折叠审批与过期问题、容量错误手动 retry、子 Agent 导航。原生模型未产生问卷时必须补样本。
- F10/F11/F12：图片编辑、原生引用和断点恢复已有专用场景。普通 ZIP 往返和同名另存/跳过/覆盖已进入 `files.operations`。PDF/音视频、文件引用高亮、目录上传、符号链接、失败回滚和平台命名边界需要定向浏览器场景或本轮临时夹具验收。
- F13/F14/F15：终端 Tab／历史／密码不回显／直接选择复制、音频／屏幕权限、系统键盘、真实前后台挂起、自然断线、推送、原生壳安装更新。
- X04–X12：Fusion 已登记原生单次审批、预算来源、隔离和重启回读场景。完成记录回读、在途、等待、审批及 UNKNOWN 恢复各自取证。
- S03/S05–S10：第二电脑、媒体、10 分钟资源稳定性、20 次工具详情、Fusion 面板压力及语音真机压力。默认 20 次导航不等于文档全部压力场景。
- W01–W15/M01–M07：平台专属启动、盘符/UNC、不同 Shell、PTY 恢复、双窗口与跨电脑；在 Ubuntu 执行不能记为 Windows 通过。

## 证据、清理与退出码

每次输出 `_shots/browser-tests/<时间>-<平台>/`：

- `report.md`：每个用例／软件的结果、原因和清理情况。
- `results.json`：版本、Git 基线、产品差异摘要哈希、断言、点击步骤、网络耗时和浏览器异常。
- `progress.jsonl`：逐项执行记录，中断也保留已完成证据。
- `resources.json`：本轮会话、终端、工作台身份，清理失败后便于定位；禁止按名称批量删用户资源。
- 失败截图：对正文、问题、输入框和摘要做遮挡；截图不上传。

状态为 `passed / failed / unsupported / blocked / not-run / manual`。`unsupported` 用于已知原生能力缺失，缺环境、凭据或真实样本归为 `blocked`。存在真实失败或清理失败退出 **1**；存在缺环境、人工待验或未执行退出 **2**；其余选中适用范围全部实际通过退出 **0**。

失败另外记录 `failureKind`：`product` 为直接观测的产品异常或原生拒绝，`automation` 为脚本操作或收尾问题，`environment` 为执行环境问题，`prerequisite` 为前置条件／样本不足，`undetermined` 表示尚未定位。原始失败数量不等于产品缺陷数量。草稿回执证据只记录选择身份、版本号和成功标志，不记录草稿正文。

写入和生成只面向本轮 `_shots/` 项目和登记的测试会话。`finally` 清理本轮会话、终端、工作台并恢复原会话、栏目和视口。失败会留资源身份并报告。强制终止进程无法保证收尾，需按 `resources.json` 手动清理。跨项目操作可能由原生应用创建项目窗口，当前脚本不自动关闭原生窗口，需在验收后手动关闭测试项目窗口。浏览器开始时的已有草稿不会被保存进报告。正式预检和冷回读刷新已登记的 QA 标签，继续使用既有配对和正在运行的 relay。

手机版 PWA 的单机基础验收由 Codex 使用真实配对浏览器、手机视口及触控完成，最终独立集成验收由 ChatGPT 完成；**本机自动 Chrome 通过不等于原生手机硬件、系统能力或另一平台实机验收通过**。配对浏览器不能精确构造的乱序回执、存储损坏、原生协议、权限和平台边界，仅在本轮需要时使用临时夹具验证；缺少样本或未执行的普通流程仍明确列为待验。

## 临时 Office 文档

`files.office-preview` 和 `files.native-references` 使用运行时 `--targets` 配置，不生成或依赖仓库内的固定文档夹具。配置示例：

```json
{"documents":{"pdf":{"path":"_shots/current/example.pdf"},"docx":{"path":"_shots/current/example.docx","contains":["验证文字"]},"pptx":{"path":"_shots/current/example.pptx","contains":["第二页"]},"xlsx":{"path":"_shots/current/example.xlsx","contains":["第二张表"]}}}
```

原文件只读，场景复制到本轮临时目录；运行结束后清理临时副本。缺少文档时记为 blocked。临时文档的原始夹具也由本轮工作结束时清理，报告和截图可保留。
