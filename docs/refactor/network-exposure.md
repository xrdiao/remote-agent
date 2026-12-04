# 中继网络暴露面

本次以修复工作树的入口代码和 NUC 已有启动脚本为证据。下表覆盖中继端口 3939 的 HTTP 路由和 WebSocket 升级。Hub 通常在独立进程监听。NUC 的本轮读取通过已配对入口完成，没有对公网域名执行未认证探测。

## 无需设备证明的 HTTP 入口

| 入口 | 方法 | 访问要求与返回内容 |
| --- | --- | --- |
| 任意路径的 OPTIONS | OPTIONS | 匿名预检。仅允许同源或配置的应用来源，返回 CORS 能力或 403。 |
| /、/index.html、/js/<文件>、/markdown-it/<文件>、/vendor 下白名单资源、/pdfjs 下白名单资源、/katex 和 /katex/fonts 下资源、app 根目录的允许类型文件 | GET | 匿名 PWA 和静态资源。路径、类型受白名单约束，资源会公开前端版本与代码。 |
| /url.json | 任意 | 匿名，返回 self 标志。 |
| /api/me | 任意 | 匿名可读取电脑 ID、名称和是否启用 TOTP，以及未配对状态。带有效设备证明时返回本设备状态。旧手工配对会核对此 ID。 |
| /api/pair | POST | 初始请求可匿名。有效配对码及相应 TOTP 才能发起申请，机主仍需批准。已有设备验证走设备证明。 |
| /api/entries/join、/api/entries/status、/api/entries/cancel | POST | 使用邀请或申请查询秘密。配对完成须经机主批准。无长期设备凭据也能访问这些提交路径。 |
| /api/approval/info、/api/approval/requests | GET | 需要短期机主审批凭据 Authorization: Approval。 |
| /api/approval/close、/api/approval/next、/api/approval/decide | POST | 同一短期机主审批凭据。 |
| /api/video/<ticket>、/api/pdf/<ticket> | GET、HEAD | 签发时绑定文件和已配对设备，使用时检查已签名 ticket、期限和设备有效性，支持 Range。拿到链接即可在期限内读取相应文件内容。 |
| /api/transfer/get/<ticket> | GET | 短期随机下载 ticket，关联已配对设备并再次验证授权，检查文件身份和 Range。持有链接可下载该票据绑定的文件或压缩包。 |
| /api/peer-task、/api/peer-workspace | POST | 使用 peer 请求签名、目标/grant 绑定和重放防护。引用 peer 工作区时，文件和终端能力由该 grant 决定。 |
| /.well-known/oauth-protected-resource、/.well-known/oauth-protected-resource/mcp、/.well-known/oauth-authorization-server、/.well-known/openid-configuration | GET | 启用远程 MCP 时公开 OAuth 元数据。有配置的 Host 校验。 |
| /oauth/register、/oauth/authorize | POST、GET | 公共 OAuth 客户端登记和授权页，限制回调 URI、PKCE S256、scope 及容量。仍需机主批准配对才能发 token。 |
| /oauth/pair、/oauth/status | POST、GET | 授权事务 cookie 与事务 ID。发起配对需要有效短期码。查询结果绑定同一事务。 |
| /oauth/token | POST | 授权码及 PKCE verifier，或有效 refresh token。没有可匿名签发的 token。 |
| /mcp | POST、GET、DELETE | 启用远程 MCP 时，公开 POST 初始化和工具发现。工具调用及事件授权检查 OAuth bearer、已批准设备和 scope。匿名 GET 会收到授权挑战。 |

## 需要配对的 HTTP 入口

以下普通入口验证设备 Bearer 和 x-ra-proof。签名绑定方法和完整请求 URL、时戳与防重放 nonce，POST 请求另外核对内容签名。需要 TOTP 的设备须完成验证。例外是退出和 TOTP 验证本身。

| 入口 | 方法与作用 |
| --- | --- |
| /api/logout、/api/totp | POST，设备退出或完成二次验证。 |
| /api/task-diagnostics | GET，当前设备授权的任务或操作诊断。 |
| /api/hub、/api/autostart | GET、POST，查看及配置 Hub 和自启动。写入有实际授权复核。 |
| /api/ra-core/snapshot、/api/ra-core/work、/api/ra-core/links | GET，已授权工作区及操作信息。 |
| /api/ra-core/activate、/api/ra-core/invoke、/api/ra-core/revoke | POST，受 RA Core origin、工作区和授权约束。 |
| /api/phone | GET、POST，发现已授权手机，获取连接票据或停止对应连接。 |
| /api/peers | GET，peer 目录、工作区授权和指纹。 |
| /api/peers/grant、/api/peers/revoke、/api/peers/send、/api/peers/workspace、/api/peers/workspace-grant、/api/peers/workspace-revoke、/api/peers/workspace-fingerprints | POST，peer 控制与授权管理。 |
| /api/entries/invite、/api/entries/decide、/api/devices/group、/api/devices/remove | POST，设备与入口管理。 |
| /api/devices | 已配对设备及配对申请列表。现有路由未限定方法。 |
| /api/voice | GET、POST，引擎状态或加载。 |
| /api/transfer/list、/api/transfer/preview | GET，电脑文件目录和预览。 |
| /api/transfer/download、/api/transfer/upload、/api/transfer/peer | GET、POST，准备下载、流式上传、已登记状态或 peer 文件传输。peer 需同一 Hub 授权。 |
| /api/transfer/peer-source | POST，签发绑定目标 peer 的下载票据。 |
| /api/chat-image/<键> | GET，读取受保护的会话图片。 |
| /api/upload、/api/upload/cancel | POST，附件上传及取消。 |
| /api/events | 事件流，兼容 Android 的空 POST 和普通 GET，现有路由未显式限定方法。 |
| /api/act | POST，处理已有原生通知中的动作。 |
| /api/overview、/api/overview/preview | GET，概览和预览。 |
| /api/overview/session | GET、POST，会话检查及管理。 |
| /api/push/key | Push 公钥，仍需要配对。现有路由未限定方法。 |
| /api/push/state | GET、POST，推送状态的读取与修改。 |
| /api/push/subscribe、/api/push/apns、/api/push/unsubscribe、/api/push/test | POST，推送订阅管理和测试。 |

## WebSocket 与具备的主机权限

| 升级路径 | 访问要求 |
| --- | --- |
| /ws | 满足 Origin 校验可升级。首帧须提交设备 Bearer 和一次性证明，设备授权及二次验证通过后，每条命令仍须带连接级签名和序号。未认证时只有短超时和失败状态，失败回执含公开的电脑 ID／名称。 |
| /voice | 可先升级。首帧证明绑定语音入口和引擎，经设备验证后才能使用语音服务。 |
| /phone | 可先升级。首帧须提交从已配对 HTTP 入口签发的用途绑定票据。后续会话检查当前授权。 |

通过 /ws 验证后，已配对用户能浏览电脑文件、读写文件并使用真实终端。其权限由服务用户和原生绑定决定。终端的创建、选择、写入和提交经签名命令进入终端服务。OAuth 控制凭据和 peer 授权也有对应的能力范围。用户设备私钥、控制 token、下载票据和 peer 工作区凭据应按授权范围保管。只读 MCP 能力仍可读取授权文件和状态。

主要路由源码为 server/index.mjs、server/http/api.mjs、server/http/{transfer,video}.mjs、server/ws.mjs、server/routes.mjs、server/peer/api.mjs、server/ra-core/api.mjs、server/integrations/ra-mcp/{server,authorization}.mjs。独立 Hub 另外提供匿名 GET /healthz、同类 MCP/OAuth 路由和经 challenge 与签名校验的 WS /adapter。Hub 的端口与电脑中继分开。OpenCode 原生 API 和 CDP 也应保持独立 loopback。

## NUC 临时隧道与收紧建议

NUC 原启动脚本使用 --tunnel。中继通过 cloudflared 将 loopback 3939 的 HTTP 和 WebSocket 入口暴露到公开的临时域名，随机域名不能代替授权。项目内置 Quick Tunnel 启动参数没有额外 Cloudflare 登录层。公开入口即使未配对仍会暴露静态内容、主机身份、配对与 OAuth 元数据，并接受升级和配对流量。 [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)

常驻服务优先走可信私网，或使用稳定的命名隧道并配置 Cloudflare Access。只向可信设备和明确所需路径开放。先验证移动客户端、MCP 客户端、OAuth 回调和 WebSocket 对该访问层的支持，并在边缘限制匿名配对、注册与升级速率。启用隧道时保持 HOST 为 127.0.0.1，仅把 3939 交给指定代理。避免暴露原生终端、CDP、OpenCode 或 Hub 管理端口。Quick Tunnel 客户地址只在回环代理路径中使用 Cloudflare 请求头，外部直连不能自行声明来源。 [Cloudflare Tunnel 概览](https://developers.cloudflare.com/tunnel/concepts/)

如对公网入口缺少额外信任边界，优先停用临时隧道。保留既有应用授权，启用 TOTP、审查不再使用的配对或 peer 授权，缩小 OAuth scope。按票据处理含下载 URL 的日志和截图。隧道域名变更要重新检查 OAuth issuer／Host、订阅和配对发现。

## 已修复

- HTTP 请求地址或异步路由异常由请求边界返回 400／500 或关闭单个响应，回执不泄露异常正文。WebSocket 解析、接收和连接错误只终止对应连接。静态和会话图片读取失败也只终止对应响应，空媒体可正常结束。
- 公开入口失败保留每 IP 限制。只有通过设备证明或持有有效配对凭据的 TOTP 尝试计入全局 TOTP 上限，避免匿名流量使所有用户的 TOTP 同时锁定。
- OAuth 注册满额先回收最旧且尚未配对的记录，保护已有 token、授权码和正在机主审核的事务。授权页满额时也只回收尚未提交配对的事务。登记限频在直连时使用真实来源地址，并清理过期计数。

离线夹具覆盖了这些行为。此文档不代替公网部署后的身份和连通性验收。
