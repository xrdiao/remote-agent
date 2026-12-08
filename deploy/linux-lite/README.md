# RA Linux Lite

面向只需要 MCP 文件、短命令和二进制传输的 Linux 主机。轻量进程使用原有 OAuth 授权、配对记录、工作区和操作回执格式。在 MCP 中用 `describe` 发现该节点支持的动作。原生 Agent、PWA、Task 调度和语音服务使用常规部署配置。

## 构建和启动

在干净的 Linux Git 工作树生成含 Rust 二进制和清单的发行包。Docker 以解包目录为构建上下文，镜像使用 Node 22、锁定的运行依赖和相同的 Rust 核心。镜像架构需要与发行包的 Linux 二进制一致。

```sh
./scripts/deploy/build-rust-release.sh "$PWD/ra-linux-release.tgz"
mkdir -p ra-linux-release
tar -xzf ra-linux-release.tgz -C ra-linux-release
docker build -f ra-linux-release/deploy/linux-lite/Dockerfile -t ra-linux-lite ra-linux-release
mkdir -p ra-lite-state ra-lite-work
chmod 700 ra-lite-state
test -e ra-lite-state/config.json || printf '%s\n' '{"mcp":{"workspaceRoot":"/work"}}' > ra-lite-state/config.json

docker run -d --name ra-linux-lite --init --restart unless-stopped \
  --user "$(id -u):$(id -g)" -e HOME=/var/lib/ra \
  -e RA_MCP_PUBLIC_URL=https://ra-lite.example.com \
  -p 127.0.0.1:14393:3939 \
  -v "$PWD/ra-lite-state:/var/lib/ra/.agent-remote" \
  -v "$PWD/ra-lite-work:/work" \
  ra-linux-lite
```

将示例 HTTPS 地址改成实际 OAuth 地址。反向代理转发到 `127.0.0.1:14393`，保留外部请求的 `Host`。从源码启动时可用 `npm run start:linux-lite`，默认监听 loopback，可通过 `HOST` 和 `PORT` 设置。

## 配对和使用

1. 将 MCP 客户端连到该 HTTPS 地址的 `/mcp`。
2. 在宿主机运行 `docker exec -it ra-linux-lite node cli/pair-mcp.mjs`，在 OAuth 页面输入配对码，核对终端显示的验证码并批准。
3. 调用 `ra_read` 的 `list_devices` 确认工作区，使用 `describe` 查看可用操作。文件接口约束在授权工作区，短命令由容器账户执行。
4. 跨机二进制传输沿用既有配对 Hub 或签名直连 Peer。使用该实例的已授权配对状态，并在 Hub 授予相应传输方向。已有签名配对设备可沿用 `/api/hub` 管理绑定。
5. 持久保留 `ra-lite-state` 和 `ra-lite-work`。若短命令中断或回包丢失，用原 `client_request_id` 查询 `operation_status`。传输暂停后，用原 `transfer_id` 调用 `manage_transfer` 的 `resume`。

每个运行实例使用自己的状态目录。接替旧实例并保留同一设备身份时，先停止旧实例。
