# 多节点联邦与远程网关

[English](./multi-node-federation.md) | [简体中文](./multi-node-federation.zh-CN.md) · [← 文档目录](../README.md)

KestrelDock 使用一个 Hub 作为客户端接入的控制面，并可将其他机器注册为算力节点。常见生产部署方式是仅通过 HTTPS 隧道暴露 Hub，Worker 节点则通过私有网络与 Hub 通信。

## 1. 拓扑与职责

- **主客户端**：Gemini Web、Claude Web、IDE 或其他支持 MCP 的 Agent 宿主。客户端连接 Hub，不需要直接连接每个 Worker。
- **Hub**：运行 kdk serve，负责 MCP 客户端认证、维护节点注册表、路由任务和联邦读取任务/事件。
- **算力节点**：运行自己的 kdk serve、本地 Worker、允许访问的工作区以及本地状态数据库。
- **私有网络 / HTTPS 边缘入口**：承载客户端到 Hub 的加密流量，以及受信任机器之间的节点流量。

Hub 可以使用轻量级主机。模型驱动执行取决于所选算力节点的能力和运行时配置；即使 Hub 没有本地模型后端，确定性本地工具仍可能有用。

## 2. 网关端点

远程网关使用 Streamable HTTP MCP。常见端点如下：

| 端点 | 用途 |
| --- | --- |
| /mcp | 完整的、受本地策略控制的 MCP 访问。 |
| /mcp/ro | 受限的只读 MCP 访问。 |
| /health | 网关健康状态和版本信息。 |
| /federation/info | 用于节点发现和诊断的联邦元数据。 |

网关端口与 Web 管理看板端口分离。网关不会暴露管理看板及其通用 /api 路由；这些路由在网关监听端口上返回 404。

## 3. 启动 Hub

在 Hub 上安装 KestrelDock。如果通过隧道或反向代理提供外部 HTTPS 入口，建议将网关绑定在本机回环地址：

    kdk serve --host 127.0.0.1 --port 8790 --node-id kdk-hub --allow-workspace /srv/codeworks --public-url https://kdkhub.example.com

请替换为部署环境中的工作区路径和公网 URL。网关默认本机监听地址为 127.0.0.1:8790。

使用 Cloudflare Tunnel 时，将公网主机名配置为转发到本地网关的 HTTP 流量。不要通过同一公网主机名暴露管理看板。私有部署可以使用 Tailscale Serve 或私有反向代理，无需开放公网入站端口。

完整生产部署步骤（包括服务安装和端点检查）见 [Cloudflare Tunnel 与 Tailscale 部署指南](./cloudflare-tailscale-hub.md)。

## 4. 启动算力节点

1. 在 Hub 和算力主机上安装并登录 Tailscale，加入同一个私有网络。
2. 获取算力主机的 Tailscale IPv4 地址。
3. 在该机器上安装并构建 KestrelDock。
4. 将 Worker 网关绑定到机器自己的 Tailscale 地址，而不是公网接口：

    kdk serve --host 100.100.10.20 --port 8790 --node-id mac-m5 --allow-workspace /Users/worker/workspace

请替换为设备真实的 Tailscale 地址和工作区路径。节点 ID 应在联邦内保持唯一。KestrelDock 可以根据设备派生身份；需要显式覆盖时可设置 KESTRELDOCK_NODE_ID。

Hub 与算力节点保留各自独立的本地状态。不要把正在运行的状态目录从一台机器复制到另一台机器。

### Linux / macOS 托管后台服务（`install-service.sh`）

推荐在算力节点上使用托管布局（`active-release.json` + Watchdog 自愈回滚），以便支持 Hub 通过 `DeploymentCore` 在线升级：

```bash
# 安装并启动托管后台网关（默认 systemd --user，无需 sudo；macOS 自动使用 LaunchAgents）
bash scripts/linux/install-service.sh install --node-id tokyo-vps --allow-workspace /home/ubuntu/workspace

# 将已有全局 npm 节点迁移到托管 Watchdog 布局
bash scripts/linux/install-service.sh migrate-managed --node-id tokyo-vps

# 查看状态（含 deployment_runtime）/ 停止 / 卸载
bash scripts/linux/install-service.sh status
bash scripts/linux/install-service.sh stop
bash scripts/linux/install-service.sh uninstall
```

### Windows 托管后台服务（`install-service.ps1`）

`scripts/windows/install-service.ps1` 现已默认收敛至 `%LOCALAPPDATA%\KestrelDock` 托管 Watchdog 布局（复用已有 `active-release.json` 或自动迁移旧全局 npm 安装）：

```powershell
# 安装并启动托管 Windows 计划任务（自动探测 Tailscale IPv4）
.\scripts\windows\install-service.ps1 -Action install -NodeId allen-winpad -AllowWorkspace C:\Users\allen\workspace

# 显式迁移旧版全局 npm 任务到托管布局
.\scripts\windows\install-service.ps1 -Action migrate-managed -NodeId allen-laptop

# 查看状态（含 deployment_runtime）/ 停止 / 卸载
.\scripts\windows\install-service.ps1 -Action status
.\scripts\windows\install-service.ps1 -Action stop
.\scripts\windows\install-service.ps1 -Action uninstall
```

当 `kdk node add` 探测到在线的 `kdk_agent` 节点仍报告 `deployment_runtime.managed=false` 时，CLI 会自动打印对应平台的迁移命令提示。

## 5. 注册与验证节点

从 Hub 注册算力节点，提供节点 ID、私有端点、信任域、优先级和标签。部署可能要求节点凭据；请使用当前 CLI 支持的安全方式提供，并避免将凭据写入受版本控制的 YAML 或 shell 历史。

    kdk node add mac-m5 --url http://100.100.10.20:8790 --trust-zone private_lan --priority 10 --tags macos,omlx
    kdk node list
    kdk node test mac-m5

以上命令展示不含机密的节点元数据。完整凭据参数及可选参数请运行 kdk node --help 查看。

常用节点元数据包括端点、信任域、优先级、标签、工作区限制和只读状态。可能执行 local_only 任务的机器应放入私有信任域。不要将不受信任的互联网端点注册为私有算力节点。

## 6. 任务派发与联邦 Run ID

任务可以指定某个算力节点，也可以在启用自动路由时交给调度器选择：

    kdk dispatch --role coding/scout --node mac-m5 --task "检查模块依赖" --sync
    kdk dispatch --role coding/scout --node auto --task "总结代码仓库" --sync

自动路由会参考节点可用性、负载和优先级等信息。任务需要特定机器、模型运行时、GPU 或本地工作区时，应显式指定目标节点。

远程任务会以联邦 Run ID 表示，格式为 node:<node-id>::<remote-run-id>。Dispatcher 使用该标识将任务状态、等待、工件、取消和事件读取操作路由到正确节点。

## 6.5 云端 AI 远程运维、专用 `ops_ssh` 白名单与无模型节点降级

Hub MCP 网关在初始化阶段会自动下发动态 `instructions`（按启用的 `core` / `workflow` / `ops` 工具组与只读模式自适应），指导云端 AI（Claude Web / ChatGPT / Gemini / Cursor / Codex 等）正确调度多节点与运维管家（`ops-assistant`）：

1. **快捷零模型 Shell 工具 `run_node_shell`**：
   - 支持参数：`target_node`（明确节点 ID 或 `"local"`，拒绝 `"auto"`）、`command`、`reason`（强制写入审计日志）、`channel`（`"agent"` / `"ssh"` / `"auto"`）。
   - `channel: "agent"`（默认）：走目标节点的零模型 `general/tool_runner`（`shell_exec`），**即使目标节点没有任何 LLM 后端（`backends_ok=false`）也可正常执行**。
   - `channel: "ssh"`：走 Hub 本地隔离的专用 SSH 密钥白名单（`ops_ssh`），用于修改 `/etc/*`、重启第三方系统服务（如 `hysteria-server` / `nginx`）等高权限运维场景；私钥永不出 Hub，且硬拦截 `sudo -S` / 管道传明文密码。
   - 可在 `nodes.yaml` 中对任意节点设置 `allow_remote_shell: false`（或 `readonly_only: true`）关闭远程 Shell，`list_nodes` 会实时透出 `allow_remote_shell`、`ops_ssh_enabled` 与 `backends_ok`。
2. **运维管家（`ops-assistant`）与零模型审批工作流 `ops.host-change`**：
   - 云端 AI 或 Web Dashboard 用户可调度 `ops-assistant` 或直接调用 `start_workflow_run(workflow_id="ops.host-change", inputs={ target_node, channel, reason, inspect_command, apply_command, verify_command, rollback_command })`。
   - `ops.host-change` 100% 零模型执行（所有阶段锁定 `localOnly: true` + `ops_host_shell`）：先只读探查现状 → 暂停在 `awaiting_approval` 人工审批门禁（校验审批快照与命令范围一致）→ 批准后执行变更并运行只读健康校验 → 归档报告。
   - 后台定时巡检角色 `ops/operator` 仍保持 `permission_tier: read`，不扩大无人值守风险面。
3. **无模型节点（`backends_ok=false`）降级规则**：
   - 切勿把依赖推理模型的角色/Agent（如 `ops-assistant`、`coding/reviewer`、`general/researcher`）绑定到 `backends_ok=false` 的节点；应保持推理在云端 AI 或 `backends_ok=true` 的节点，仅把零模型操作（`run_node_shell`、`general/tool_runner`、`ops.host-change`）派发到无模型目标节点。

### 配置节点专用 `ops_ssh` 白名单（与 `kdk_agent` 托管升级互不冲突）

`ops_ssh` 独立于 `deployment_transport: kdk_agent`，配置在 Hub 的 `~/.kestreldock/nodes.yaml` 中：

```yaml
nodes:
  tokyo-vps:
    ...
    allow_remote_shell: true
    ops_ssh:
      enabled: true
      host: 100.93.230.97
      port: 22
      username: ubuntu
      identity_file: ~/.kestreldock/secrets/kdk-hub-ops_ed25519
      known_hosts_file: ~/.kestreldock/secrets/known_hosts
```

#### 方式 A：已有初始 SSH 时，在 Hub 一条命令自动纳管
```bash
# Hub 自动生成专用 ed25519 密钥、写入节点 authorized_keys（带 restrict,from="<Hub IP>" 白名单）、
# 采集并校验 known_hosts、写入 nodes.yaml 并完成登录验证
bash scripts/linux/setup-ops-ssh.sh enroll-hub \
  --node-id tokyo-vps --host 100.93.230.97 --user ubuntu \
  --hub-ip 100.104.252.87 --bootstrap-ssh 100.93.230.97
```

#### 方式 B：新节点接入时免人工配置（装机即自动授权）
1. 在 Hub 查看一次公共运维公钥（不含任何私钥）：
   ```bash
   bash scripts/linux/setup-ops-ssh.sh init-hub
   ```
2. 新节点运行托管安装脚本时传入 `--ops-ssh-pubkey` 与 `--ops-ssh-hub-ip`（也支持环境变量 `KDK_OPS_SSH_PUBKEY` / `KDK_OPS_SSH_HUB_IP`，可直接放进 cloud-init / VPS 装机模板）：
   ```bash
   bash scripts/linux/install-service.sh install \
     --node-id new-vps \
     --ops-ssh-pubkey "ssh-ed25519 AAAA... kdk-hub-ops" \
     --ops-ssh-hub-ip 100.104.252.87
   ```
3. 节点注册进 Hub 后，在 Hub 执行一次无 bootstrap SSH 的登记即可自动锁定主机指纹并启用 `ops_ssh`：
   ```bash
   bash scripts/linux/setup-ops-ssh.sh enroll-hub --node-id new-vps --host <新节点Tailscale IP> --user ubuntu
   ```

#### 方式 C：全网 Tailscale SSH + ACL（零密钥分发）
若所有节点均在同一 Tailscale 网络下，也可以在 Tailscale 管理台 ACL 中配置仅允许 `tag:kdk-hub` SSH 访问 `tag:kdk-vps`（新节点只需 `tailscale up --ssh --advertise-tags=tag:kdk-vps`），无需手动分发或轮换任何 SSH 公钥。

#### 方式 D：云端 AI 全自动新机装机（`bootstrap_vps_node`，同时支持公钥与一次性密码）
如果你习惯直接把新买裸机 VPS 的 IP 与登录凭据发给云端 AI，让云端 AI 一条龙装完 **Tailscale + KDK + `ops_ssh` 白名单 + 注册进 Hub**，现已原生支持 MCP 工具 `bootstrap_vps_node`（底层脚本 `scripts/linux/bootstrap-new-node.sh`）：

- **公钥模式（`auth_mode: "key"`，最推荐）**：提前把 Hub 公钥（`~/.kestreldock/secrets/kdk-hub-ops_ed25519.pub`）存入云厂商面板默认 SSH Key，以后开新机只需把 `IP + node_id` 发给云端 AI，全程零密码外泄；
- **一次性密码模式（`auth_mode: "password"`）**：把初始密码交由 Hub 内存环境变量一次性登录，**绝不写入命令行参数、审计日志与 SQLite**；首次登录立刻写入 Hub `ops_ssh` 公钥，后续全程改用密钥并丢弃密码；传入 `disable_password_auth: true` 可在验证 Hub 密钥登录成功后自动关闭 `sshd` 密码登录，使对话中的初始密码即刻作废；
- **Tailscale 自动入网**：可在 Hub 预先保存一个可复用的 Tailscale Auth Key 到 `~/.kestreldock/secrets/tailscale-auth-key`（权限 `0600`）或环境变量 `KESTRELDOCK_TAILSCALE_AUTH_KEY`，装机时自动完成 `tailscale up`，无需每次传给云端 AI；
- **预演模式**：传入 `dry_run: true` 可先预览完整 7 步装机计划而不改动任何主机。

## 7. 认证与网络安全

- 交互式客户端优先使用带 PKCE 的 OAuth 2.1；支持时，长期集成可以使用已注册客户端凭据。
- 短时配对码可用于客户端初次接入。
- 网关主凭据具有较高权限，应安全保存，并在需要撤销访问时轮换。
- 网关凭据状态通过严格文件权限保护。自定义 MCP Server 和节点密钥应从环境变量在运行时注入，不要提交到 YAML。
- 通过 HTTPS 暴露 Hub，并尽可能让算力节点留在 Tailscale 等私有网络中。
- 为每个节点配置明确的工作区白名单。节点只应暴露预期处理的目录。
- 对不应派发写角色的客户端，使用只读 MCP 端点。

KestrelDock 还会对联邦调用执行信任域检查和环路保护。private_lan 信任域适用于通过可信私有网络访问的节点。可能造成节点路由环路的请求会被拒绝，不会无限转发。

### 通过 Hub 缓存进行内网升级

对于无法访问 GitHub 的节点，在 Hub 上设置 `KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL` 为节点可访问的 Tailscale 来源，并在每个节点上设置 `KDK_RELEASE_DOWNLOAD_HOSTS` 包含该 Hub 主机。Hub 随后通过短时、按节点绑定的 HMAC URL 提供已校验的 Release 缓存。节点仍校验 SHA-256，DeploymentCore 继续执行 commit、健康检查、fail-stop 和回滚检查。

必须使用明确获批的内网监听地址，并保持主机密钥校验。尚未支持 Hub 来源的旧节点需要先进行一次经过身份验证的带外引导。具体升级和引导流程见[系统升级与发布管理](./upgrade-management.zh-CN.md)，准确来源、HTTP、TTL 和重定向限制见[配置说明](./configuration.zh-CN.md)。

## 8. 事件读取与网络中断

每个执行节点都会在本地 SQLite 数据库和事件日志中持久化任务状态。执行节点是其 Run 历史的事实来源；Hub 通过联邦机制读取远程事件。

远程节点不可用时，联邦事件读取会明确报告传输错误，不会静默地把不完整页面当成完整结果。网络恢复后，应从最后一个已确认的事件游标 after_id 继续读取。这样可以避免分页读取时漏事件或重复事件。

不要对任意 MCP 操作增加盲目的自动重试。重新执行任务创建等有副作用的操作可能导致重复工作。应先确认远程操作是否完成，再通过任务/Run ID 或最后确认的事件游标恢复。

## 9. 运维检查清单

- 确认 Hub 和所有目标算力节点上的 kdk serve 均正常运行。
- 确认 /health 在正确的私有或回环地址返回健康状态。
- 从 Hub 执行 kdk node list 和 kdk node test <node-id>。
- 核对节点信任域、工作区白名单、优先级和标签。
- 启用写工作流前，先派发只读检查任务。
- 确认 Hub 可以读取远程工件和联邦事件。
- 网络、证书、节点地址或凭据变更后重新测试。

## 相关指南

- [快速开始](./getting-started.zh-CN.md)
- [CLI 命令参考](./cli-reference.zh-CN.md)
- [配置说明](./configuration.zh-CN.md)
- [系统升级与发布管理](./upgrade-management.zh-CN.md)
- [系统架构](../dev/architecture.md)
- [Cloudflare Tunnel 与 Tailscale 部署](./cloudflare-tailscale-hub.md)
