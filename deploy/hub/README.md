# 自建 Remote Agent Hub

单机 RA-MCP 默认继续使用各电脑原有地址。自建 Hub 适合希望用一个远程 MCP 地址管理多台电脑的机主。不需要 RA 平台账号。Hub 与已授权客户端属于同一个机主管理域，获批客户端可以看到该组的电脑。Hub 在传输过程中能够接触请求正文，请把它部署在你信任的主机上。

## 版本与状态目录

- Hub 需要 Node.js 22.13+ 和项目锁文件中的依赖。Adapter 与 Hub 都须支持协议 v2。Phase 3A 的回环夹具采用 v1，无法与 v2 Hub 配对。
- Hub 独立使用私有绝对路径 `RA_HUB_DATA_DIR`。Linux 上目录为机主所有，权限为 `0700`。一份目录同时由一个 Hub 服务进程使用。管理命令可以与该进程并行操作其 SQLite 状态。
- Hub 状态包括机主签名密钥、恢复凭据的哈希、设备公钥和授权、OAuth 客户端与令牌哈希、回执索引。回执索引只存 ID、指纹和元数据，实际执行回执留在各电脑上。
- 每台电脑的 Adapter 在自己的 RA 数据目录下使用 `hub-adapter/binding.json`。本机与 Hub 分别生成密钥。首配码包含 Hub 公钥指纹，Hub 签名公钥经校验后固定。终端、Agent、任务和文件执行继续使用本机 RA。

## Node 启动

在准备好的 Hub 机器上安装锁文件依赖，并创建专用的状态目录。通过 HTTPS 域名提供 `/mcp`、`/oauth/*`、`/.well-known/*` 和 `/adapter`。后端默认监听回环地址和 8787，供同机反代使用。

```sh
export RA_HUB_DATA_DIR=/absolute/private/path/ra-hub
export RA_HUB_ISSUER=https://hub.example.com
node server/hub/main.mjs init
node server/hub/main.mjs serve
```

`init` 输出一次恢复码，另行妥善保存。已有状态库时使用 `serve`。本机健康检查是 `curl --fail http://127.0.0.1:8787/healthz`。健康检查仅返回服务可用状态与协议版本。

独立 Node 服务也可通过 `RA_HUB_TLS_CERT` 和 `RA_HUB_TLS_KEY` 直接使用 HTTPS。提供受客户端信任的完整证书链，将 `RA_HUB_HOST` 和 `RA_HUB_PORT` 设为实际监听地址。此时应通过 HTTPS 做健康检查。

## Docker Compose

复制 `env.example` 为你的环境文件，改成实际域名和由容器 UID 1000 持有的专用 `0700` 目录。初次构建会使用 Node 基础镜像与锁定的 npm 依赖。在离线环境应提前准备镜像和缓存。Compose 只向宿主机回环地址映射端口。

```sh
docker compose --env-file /path/to/hub.env -f deploy/hub/compose.yaml build
docker compose --env-file /path/to/hub.env -f deploy/hub/compose.yaml run --rm hub init
docker compose --env-file /path/to/hub.env -f deploy/hub/compose.yaml up -d
docker compose --env-file /path/to/hub.env -f deploy/hub/compose.yaml ps
```

下方管理命令使用 Node 写法。Compose 部署时可将 `node server/hub/main.mjs` 换成相同 Compose 项目的 `exec hub` 后接 `node server/hub/main.mjs`，例如 `docker compose ... exec hub node server/hub/main.mjs devices`。

## 配对、授权与轮换

1. Hub 机主在服务器执行 `node server/hub/main.mjs code device`。该码三分钟内有效，只能提交一次。
2. 在需要连接的电脑上打开已配对 RA 的「菜单 → Agent 与连接 → 自建 Hub」，输入 HTTPS 地址和配对码。按需要勾选允许写操作。未勾选时该电脑保持只读。若使用 `RA_HUB_ADAPTER_URL` 预填地址，仍需明确配对。
3. 机主执行 `node server/hub/main.mjs pending`，对比设置页和终端的设备指纹后执行 `node server/hub/main.mjs approve <request-id>`。不认可的请求可以 `deny <request-id>`。批准后 Adapter 会自动重连，设置页列出组内电脑的在线状态。
4. 将 `https://hub.example.com/mcp` 添加到 MCP 客户端，按 OAuth 页面提示申请授权。机主使用 `code oauth` 生成该次配对码，以相同方式校验确认号后批准。OAuth 使用 PKCE、短期访问令牌与轮换刷新令牌。
5. 使用 `devices`、`clients` 查看授权。用 `revoke device <computer-id>` 或 `revoke oauth <grant-id>` 撤销。轮换某台电脑时先撤销，再在 RA 设置中断开本机并重新配对。断开仅清除本机绑定，Hub 的撤销是单独的机主操作。

## MCP 路由与断线

- `ra_read` 的 `list_devices` 列出已授权电脑。不携带目标的 `describe` 返回动作清单。其他调用在 `arguments` 层指定 `computer_id`。
- 写操作应携带稳定的 `operation_id` 或 `client_request_id`。同设备、控制者和动作下使用原客户端请求 ID，同设备的显式操作 ID 由原执行器校验。重复调用只查询既有回执。用 `operation_status` 按原 `operation_id` 查询，或传 `params: { "action": "原动作", "client_request_id": "原 ID" }`。结果为 `UNKNOWN` 时保留原 ID 并查询，禁止以新 ID 补发。离线期间没有新写入排队。
- 手机路由保留 `computer_id + phone_id` 协议字段，当前 Hub 上报该路由不可用。

## 反代、备份和恢复

可让自有域名的 HTTPS 反代连接 `http://127.0.0.1:8787`。保持外部 Host，向 `/adapter` 转发 WebSocket Upgrade，允许较长读取超时。以下为已有 HTTPS 虚拟主机中的 Nginx 片段，证书和域名由该虚拟主机配置。

```nginx
location /adapter {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 75s;
}
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $http_host;
}
```

部署时也可以用已有的 Cloudflare Named Tunnel 将同一 HTTPS 域名转发至回环 Hub，保留外部 Host 和 WebSocket。各 RA 电脑只建立出站 WSS。

备份时停止自己的 Hub 及管理操作，完整复制专用状态目录，保留权限和所有权。另行保存反代配置、TLS 证书及恢复码。恢复时把目录内容复制到空的私有目录，使用同一外部域名，再启动 Hub。恢复旧快照时应核对已撤销的设备与客户端，并重新撤销。Hub 快照不包含各电脑的实际执行回执，电脑自己的 RA 数据也需要按既有方式备份。

凭据泄露时，可在 Hub 私有终端将恢复码通过标准输入交给 `node server/hub/main.mjs recover`。避免把码写在参数或命令历史里。恢复会生成新的 Hub 密钥与恢复码，撤销所有设备及 OAuth 授权，现有回执索引保留。随后重新配对，客户端也重新申请 OAuth。
