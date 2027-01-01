# 配置说明

[English](./configuration.md) | [简体中文](./configuration.zh-CN.md) · [← 文档目录](../README.md)

KestrelDock 将运行状态、角色包、MCP Server 定义、Worker、节点和网关设置保存在自己的 home 目录中。部分路径和运行行为可通过环境变量覆盖。只有在确实需要改变配置位置或运行方式时，才设置对应覆盖项。

## 1. 配置目录结构

默认 KestrelDock home 位于当前用户的 home 目录下：

| 路径 | 用途 |
| --- | --- |
| ~/.kestreldock/runs/ | Run 元数据和任务执行状态。 |
| ~/.kestreldock/runs/state.sqlite | SQLite 状态数据库。 |
| ~/.kestreldock/outputs/ | 任务输出和生成的工件。 |
| ~/.kestreldock/conversations/ | 任务对话记录。 |
| ~/.kestreldock/projects/ | 托管项目数据。 |
| ~/.kestreldock/workspaces/ | 隔离任务工作区和 Git worktree。 |
| ~/.kestreldock/projects.yaml | 项目注册表。 |
| ~/.kestreldock/mcp_servers.yaml | MCP Server 池配置。 |
| ~/.kestreldock/workers.yaml | 外部 CLI Worker 配置。 |
| ~/.kestreldock/nodes.yaml | 联邦节点注册表（含 `allow_remote_shell` 远程 Shell 开关与 `ops_ssh` Hub 专用运维 SSH 白名单配置）。 |
| ~/.kestreldock/secrets/kdk-hub-ops_ed25519 | Hub 专用运维 SSH 私钥（`0600` 权限，配套 `known_hosts` 主机指纹锁，绝不暴露给云端 AI）。 |
| ~/.kestreldock/secrets/tailscale-auth-key | 可选：Hub 本地预存的可复用 Tailscale Auth Key（`0600` 权限），供 `bootstrap_vps_node` 全自动拉新 VPS 入网。 |
| ~/.kestreldock/gateway.yaml | 网关身份与凭据状态。 |
| ~/.kestreldock/ops-hub.yaml | 非 Hub 节点连接运维 Hub 的配置（URL 等；Hub Token 单独存于 `~/.kestreldock/secrets/hub-token`，`0600` 权限，绝不内联在 YAML 里）。未配置时 `ops_*` 工具走本机直连视图。 |
| ~/.kestreldock/ops-autonomy.yaml | 运维自治策略配置（各动作 `auto` 白名单、冷却时间、每日上限、阈值与并发上限）；非法配置 fail-closed。默认只有临时目录清理与留存隔离应用允许 `auto`，重启/升级/Hub 操作有强制审批下限。 |
| ~/.kestreldock/deployment-profiles.yaml | Hub 侧托管部署档案（节点用途 `purpose`、`deploy_enabled`、安装布局与 adapter）。 |
| ~/.kestreldock/release-cache/ | Hub 侧已校验 Release 缓存目录（供内网签名 URL 下载使用，按保留策略自动剪枝）。 |
| ~/.kestreldock/roles/ | 用户角色和角色组覆盖配置。 |
| ~/.kestreldock/tools/ | 自定义本地工具。 |

runs 目录及其 SQLite 数据库应放在支持常规本地文件锁的存储上。备份数据库时，请使用 SQLite 一致性备份方式，不要在数据库持续写入时直接复制活动数据库文件。

## 2. 环境变量参考

以下变量用于可选路径覆盖或运行时控制。未设置时，KestrelDock 使用内置路径或默认行为。

### Home 与存储

| 变量 | 用途 |
| --- | --- |
| KESTRELDOCK_HOME | 覆盖 KestrelDock home 目录。 |
| KESTRELDOCK_DATA_DIR | 覆盖运行数据根目录。 |
| KESTRELDOCK_PROFILE | 选择运行 Profile。 |

### 项目与角色配置

| 变量 | 用途 |
| --- | --- |
| KESTRELDOCK_PROJECTS_DIR | 覆盖托管项目目录。 |
| KESTRELDOCK_PROJECTS_FILE | 覆盖项目注册表文件。 |
| KESTRELDOCK_USER_ROLES_DIR | 覆盖用户角色目录。 |
| KESTRELDOCK_AGENTS_FILE | 覆盖 Agent 注册表文件。 |

### MCP Server、Worker 与工具

| 变量 | 用途 |
| --- | --- |
| KESTRELDOCK_MCP_SERVERS_FILE | 覆盖 MCP Server 池配置文件。 |
| KESTRELDOCK_WORKERS_FILE | 覆盖外部 Worker 注册表文件。 |
| KESTRELDOCK_TOOLS_DIR | 覆盖自定义工具目录。 |
| KESTRELDOCK_PI_BIN | 指定 Pi Worker 集成使用的可执行程序。 |
| KESTRELDOCK_DOCKER_IMAGE | 覆盖受支持隔离 Worker 流程所用的 Docker 镜像。 |

### Worker 推理模式

外部 CLI Worker 可在 `workers.yaml` 中声明 `inference_mode`，也可通过 `kdk worker add --inference-mode <模式>` 或 Dashboard Worker 编辑器配置：

| 模式 | 用途 | 必填字段与行为 |
| --- | --- | --- |
| `kdk_backend` | 使用 Role/Agent 解析出的 KDK Backend，可为本地或云端。 | 外部 CLI 必须设置 `use_node_backend_proxy: true`。内置 Pi/Generic Agent 默认采用此模式。 |
| `local_backend` | 外部 CLI 使用声明的本地模型，允许直连而不经过代理。 | 必须设置 `backend`、`model_id` 和 `network_policy: local_only`。Backend 必须存在且为本地；配置模型目录时，对应模型必须启用。 |
| `self_managed_cloud` | 使用 CLI 自有订阅、OAuth 登录或云端 API 凭据。 | 设置 `network_policy: allow_egress`，不依赖 KDK Backend。 |

```yaml
version: 1
workers:
  local_cli:
    title: 本地 CLI
    command: my-cli
    args: ['{prompt}']
    inference_mode: local_backend
    backend: local_primary
    model_id: qwen-local
    network_policy: local_only
```

Dashboard 新建 Worker 时必须显式选择推理模式，并按模式显示配置项和证据标签。旧 REST/YAML 配置可以省略该字段。使用代理的 Worker 保持 `kdk_backend` 行为；不使用代理的外网 Worker 保持独立云端行为；不使用代理且为 `local_only`、又未显式分类的旧 Worker 显示为 `unclassified_legacy`，系统不会为其虚构模型关联。

CLI 可执行文件、认证和 ACP 检查（L1/L2）只报告 `reachable_unverified`，不代表真实推理成功。手动 L3 冒烟测试或真实任务成功后，执行证据标记为 `verified`，默认有效期五分钟，最长十五分钟。认证/配额熔断或 L3 失败会立即撤销证据，普通任务错误不会撤销。L3 不会作为后台定时探测运行。

显式 `agent_requirements.backend` 和 `agent_requirements.model_id` 也会约束主要推理 Worker 的分配。没有匹配模型 Worker 时，只有 `allow_partial: true` 且 Workflow 策略允许降级，才执行确定性 `tool_runner` fallback，结果为 `partial` 或 `context_only`；禁止降级时直接失败，不调用 fallback。

### Hub Release 缓存与内网升级

Hub 托管的 KDK Agent 升级默认从 GitHub 下载 Release 工件。对于无法访问 GitHub 的节点，Hub 可以通过短时签名 URL 提供已有且已校验的 `release-cache`。

| 变量 | 配置位置 | 用途 |
| --- | --- | --- |
| `KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL` | Hub | 节点可访问的准确内网来源，例如 `http://<tailscale-ip>:8790`。启用按节点生成的 Hub 签名下载 URL。 |
| `KDK_RELEASE_DOWNLOAD_HOSTS` | 每个节点 | 除内置 GitHub 主机外，允许下载 Release 的主机名/IP 列表，多个值用逗号分隔。需要包含 Hub 主机名/IP。 |

签名 URL 默认十分钟过期，最长三十分钟，绑定目标节点、Release、文件名、SHA-256 和 Hub 来源。Hub 只提供缓存中摘要匹配的文件。每个节点都会在自身执行升级前获得新生成的 URL，不与其他节点共享。

HTTP 仅允许 loopback 或 Tailscale CGNAT（`100.64.0.0/10`）地址。其他 HTTP 来源及 Hub 缓存重定向都会被拒绝。Hub 监听地址必须显式绑定获批的内网接口，并与配置的下载来源一致；不要使用不受限的 `0.0.0.0` 监听作为捷径。

未设置 `KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL` 时，现有 GitHub 下载行为不变。运行旧版且不支持 Hub 来源的节点，首次必须经过一次经过身份验证的带外引导，主机密钥校验不得关闭。服务持久化、滚动升级和恢复流程见[系统升级与发布管理](./upgrade-management.zh-CN.md)。

### 网关、节点与工作区策略

| 变量 | 用途 |
| --- | --- |
| KESTRELDOCK_NODES_FILE | 覆盖联邦节点注册表文件。 |
| KESTRELDOCK_GATEWAY_FILE | 覆盖网关设置文件。 |
| KESTRELDOCK_GATEWAY_TOKEN | 在运行时提供或覆盖网关主凭据。 |
| KESTRELDOCK_NODE_ID | 覆盖本地节点身份。 |
| KESTRELDOCK_ALLOWED_WORKSPACES | 定义本地任务执行可访问的工作区根目录。 |
| KESTRELDOCK_TAILSCALE_AUTH_KEY | 可选：Hub 端为 `bootstrap_vps_node` 提供的 Tailscale Auth Key（未设时回退读取 `~/.kestreldock/secrets/tailscale-auth-key`）。 |
| KDK_OPS_SSH_PUBKEY / KDK_OPS_SSH_HUB_IP | 新节点安装 `install-service.sh` 时自动写入 Hub 运维公钥及 IP 白名单（`restrict,from="<ip>"`）。 |

### 诊断

| 变量 | 用途 |
| --- | --- |
| KESTRELDOCK_LIVE | 启用 live 测试流程使用的运行模式。 |

## 3. 密钥与凭据处理

- 不要提交网关凭据、节点凭据、OAuth 客户端密钥或私有 MCP Server 凭据。
- 网关凭据状态保存在 gateway.yaml 中，文件权限为严格限制的 0600。
- 自定义 MCP Server 和节点配置引用密钥时，优先采用环境变量展开。密钥值应保存在进程环境或专用密钥管理服务中，而不是提交到版本库的 YAML 文件里。
- 限制 KestrelDock home 目录及网关设置文件的读取权限。
- 当用户、机器或客户端不应再有访问权限时，轮换网关凭据；不再需要的 OAuth 客户端应及时吊销。
- 不要把凭据粘贴到任务提示词、文档、终端记录或 shell 历史中。

远程访问时，应将网关凭据模型与私有网络或正确配置的 HTTPS 隧道结合使用。部署与网络细节见 [Cloudflare 与 Tailscale Hub](./cloudflare-tailscale-hub.md)。

## 4. 工作区边界

KESTRELDOCK_ALLOWED_WORKSPACES 是安全边界，不只是方便用户输入的路径。只配置任务角色确实需要读取或修改的目录。系统目录、用户凭据目录、KestrelDock 状态目录和无关仓库都应位于允许根目录之外。

Role Pack 还会进一步约束任务工具和写入权限。主 MCP 客户端可以请求执行工作，但不应被视为有权扩大本地角色策略。

代码编写任务会先在隔离 Git worktree 中产生改动，经过明确的审查/审批后才能应用到源工作区。只读客户端在适用时应使用只读网关端点。

## 5. 配置变更检查清单

1. 修改前备份对应 YAML 文件。
2. 每次只调整一个配置区域。
3. 执行 kdk status，检查报告的配置和 Worker 健康状态。
4. 修改节点后，执行 kdk node list 和 kdk node test <node-id>。
5. 修改客户端配置后，重启客户端，使其重新加载 MCP 配置。
6. 修改网关设置后，检查本机健康端点，并确认只有预期网络接口可访问。

## 相关指南

- [快速开始](./getting-started.zh-CN.md)
- [CLI 命令参考](./cli-reference.zh-CN.md)
- [多节点联邦](./multi-node-federation.zh-CN.md)
- [系统升级与发布管理](./upgrade-management.zh-CN.md)
- [系统架构](../dev/architecture.md)
- [Cloudflare 与 Tailscale Hub](./cloudflare-tailscale-hub.md)
