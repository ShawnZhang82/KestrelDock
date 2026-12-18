# 配置说明

[English](./CONFIGURATION.md) | [简体中文](./CONFIGURATION.zh-CN.md) · [← 文档目录](./README.md)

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
| ~/.kestreldock/nodes.yaml | 联邦节点注册表。 |
| ~/.kestreldock/gateway.yaml | 网关身份与凭据状态。 |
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

### 网关、节点与工作区策略

| 变量 | 用途 |
| --- | --- |
| KESTRELDOCK_NODES_FILE | 覆盖联邦节点注册表文件。 |
| KESTRELDOCK_GATEWAY_FILE | 覆盖网关设置文件。 |
| KESTRELDOCK_GATEWAY_TOKEN | 在运行时提供或覆盖网关主凭据。 |
| KESTRELDOCK_NODE_ID | 覆盖本地节点身份。 |
| KESTRELDOCK_ALLOWED_WORKSPACES | 定义本地任务执行可访问的工作区根目录。 |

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

远程访问时，应将网关凭据模型与私有网络或正确配置的 HTTPS 隧道结合使用。部署与网络细节见 [Cloudflare 与 Tailscale Hub](./CLOUDFLARE_TAILSCALE_HUB.md)。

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

- [快速开始](./GETTING_STARTED.zh-CN.md)
- [CLI 命令参考](./CLI_REFERENCE.zh-CN.md)
- [多节点联邦](./MULTI_NODE_FEDERATION.zh-CN.md)
- [系统架构](./ARCHITECTURE.md)
- [Cloudflare 与 Tailscale Hub](./CLOUDFLARE_TAILSCALE_HUB.md)
