# Antigravity 与 OpenCode Go 账号额度

本文保存旧版的来源配置和验证记录。当前主动查询和账号归属见 [v601 额度契约](public-interactions-v601.md#额度来源与实测边界)。

RA 的「上下文与额度」抽屉沿用现有协议展示账号额度。额度为零时保留数值，供应商仅提供剩余数量时按原生数量显示。已有会话、配对和服务凭证保持原配置。

## Antigravity

在已登录的 `agy` 中执行 `/statusline node "<RA 工作树绝对路径>/server/drivers/agy/quota.mjs"`。如果已有自定义状态栏，可让原脚本将同一次 JSON 输入交给 RA 采集器，并继续输出原有状态行。RA 采集器成功时自身不输出文字。有防护的电脑照常通过原包装器启动 agy。 [状态栏命令](https://antigravity.google/docs/cli/commands/statusline/)

采集器只写 `~/.agent-remote/agy-quota.json` 中的额度桶和采集时间。来自 CLI 回调的会话 ID、路径、正文和其他元数据均不落盘。RA 在普通 ACP 和桌面会话抽屉都可读该快照，数据来源明确标为本机 Antigravity CLI。桌面登录其他账号时，请在桌面设置的 Models 面板查看那个账号。

如已启用状态栏，在 CLI 执行 `/usage` 查看并刷新官方额度，再刷新 RA 抽屉。RA 会跳过达到重置时间的额度桶，整份快照超过 30 分钟时提示刷新。当前 CLI 版本或账号未上报额度时，RA 显示原因。 [状态栏 JSON](https://antigravity.google/docs/cli/statusline/) · [额度命令](https://antigravity.google/docs/cli/commands/usage) · [桌面设置](https://antigravity.google/docs/settings)

## OpenCode Go

将获准使用的 OpenCode Go API key 单独保存在中继用户的 `~/.agent-remote/opencode-go-quota.key`，文件内容仅一行密钥。Linux/macOS 将权限设为 `0600`。RA 只向 Go 的固定官方 HTTPS 地址发只读额度请求。密钥留在中继，转发回执只包含结果与状态。移除或更换文件后，下次读取按新配置执行。

界面显示 5 小时和每周额度，月额度也会出现在详情。自动刷新共用一分钟缓存，手动刷新可重新读取。Go 官方接口报告账号无订阅、认证失败或无查询权限时，抽屉显示相应原因。其他模型供应商的额度和 OpenCode 会话的上下文用量分开统计。 [Go 额度 API](https://opencode.ai/docs/console/go/#usage)

## 验证

本地工作树产品指纹为 `7b43ec4d19320e4134e9314503e2fbfa0a46bdb589da6465938e057d14f267c9`。额度夹具使用隔离 HOME、合成状态栏输入和模拟的 Go HTTP 回执。真实订阅和 NUC 上的 CLI 状态栏版本尚未实测。

全量回归 602 通过、0 失败，其中新增额度用例 5 条。全量 check 及指定六项与 app-globals 全过，arch 保持 5 / 42 / 24。
