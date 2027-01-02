# CLI 命令参考

[English](./cli-reference.md) | [简体中文](./cli-reference.zh-CN.md) · [← 文档目录](../README.md)

本指南按服务、角色、节点、数据、项目、任务和代码审查等功能整理 KestrelDock 命令。kdk 与 kestreldock 是同一 CLI 的两个命令别名。

## 1. 本地 MCP 与服务

| 命令 | 用途 |
| --- | --- |
| kdk mcp | 启动本地 stdio MCP 服务，供桌面端或本机 Agent 客户端连接。 |
| kdk serve | 启动远程 Streamable HTTP MCP 网关，默认监听 127.0.0.1:8790。 |
| kdk web | 启动 Web Dashboard v3 控制平面，默认监听 127.0.0.1:8787。 |
| kdk status | 查看本地调度器、Profile、Worker 健康状态和任务状态。 |

本地 MCP 服务与远程网关是两个独立入口。执行 kdk install <client> 会写入本地 stdio 客户端配置，不会启动 kdk serve。

## 2. 角色与 Worker

| 命令 | 用途 |
| --- | --- |
| kdk roles | 按功能组列出已注册角色。 |
| kdk group | 查看或管理角色组。 |
| kdk role | 查看、校验或管理单个角色。 |
| kdk worker list | 列出内置和已配置的外部 CLI Worker。 |
| kdk mcp-server list | 列出已配置 MCP Server、传输类型和可用工具。 |

Role Pack 定义任务提示词、技能、工具权限、执行策略和预期结果 Schema。派发任务前建议先查看角色清单，确认 group/role 名称正确。

## 3. 节点与客户端访问

| 命令 | 用途 |
| --- | --- |
| kdk node list | 列出本地节点和已注册的远程算力节点。 |
| kdk node add <id> --url <url> | 注册远程节点。 |
| kdk node test <id> | 探测指定节点。 |
| kdk node restart <id> | 通过经过身份验证的运维端点优雅重启远程节点。 |
| kdk pair | 为客户端授权流程生成短时一次性配对码。 |
| kdk token show | 显示本地网关主凭据。 |
| kdk token rotate | 轮换网关主凭据并吊销旧会话。 |
| kdk client create --name <name> | 创建具名 OAuth 客户端。 |
| kdk client list | 列出已注册 OAuth 客户端。 |
| kdk client revoke <client-id> | 吊销指定客户端。 |

注册远程节点时，目标部署可能还要求节点凭据。请通过部署所配置的安全运行时机制提供，不要把凭据粘贴进 shell 历史或文档。要查看当前版本支持的完整参数，请执行 kdk node --help。

交互式接入可使用配对码；需要长期客户端身份时，可创建 OAuth 客户端。网络暴露与凭据管理细节见 [多节点网关指南](./cloudflare-tailscale-hub.md)。

### 集群 Release 与恢复命令

| 命令 | 用途 |
| --- | --- |
| `kdk update`（别名：`kdk upgrade`） | 升级当前节点上的 KestrelDock：自动根据节点身份（Hub 控制节点 / Hub 纳管成员节点 / 独立单机节点）推荐「从 Hub 升级」或「直连 GitHub 仓库获取」，交互模式下支持手动选择来源，也支持 `--source auto\|hub\|github`、`--check`、`--version vX.Y.Z`、`--scope self\|hub\|nodes\|all`、`--no-restart`、`-y`、`--json`。 |
| kdk fleet status --refresh | 重新探测并查看 Hub/节点健康、版本和就绪状态。 |
| kdk fleet verify | 校验集群健康和版本一致性。 |
| kdk fleet sync --target <id> --tag vX.Y.Z --dry-run | 预览单节点 Release 计划；默认即为 dry-run。 |
| kdk fleet sync --target <id> --tag vX.Y.Z --apply | 通过 DeploymentCore 执行经过审查的节点发布。 |
| kdk fleet sync --target <id> --tag vX.Y.Z --force | 将显式同版本或降级恢复纳入计划，仅在审查后使用。 |

`fleet sync` 用于节点升级，不会升级 Hub 自身（同时升级节点与 Hub 使用 Hub 的 `/api/system/upgrade` `scope: 'all'` 或 Dashboard 升级向导）。先执行 canary，确认版本、提交号、托管运行时和 previous Release 后再继续。Hub 缓存配置、离线引导和恢复流程见[系统升级与发布管理](./upgrade-management.zh-CN.md)。

### 运维管家与自治状态命令（`kdk ops`）

| 命令 | 用途 |
| --- | --- |
| `kdk ops status`（或 `kdk ops`） | 查看机群运维快照：Hub 健康/版本及各节点在线状态、版本、压力等级、熔断状态与托管标记。未配置 `ops-hub.yaml` 时为本地直连视图并打印提示。 |
| `kdk ops status --refresh` | 强制刷新探测后再取机群快照。 |
| `kdk ops status --json` | 输出 JSON 格式快照，便于脚本消费。 |
| `kdk ops autonomy` | 查看 `ops-autonomy.yaml` 自治策略（各动作 `auto` 开关、默认策略）与熔断器状态；`--json` 输出完整策略与熔断状态。 |
| `kdk ops ledger [--limit N]` | 查看最近的自治执行台账（动作、目标节点、策略决定与执行状态），`--limit` 默认 20、范围 1–100（只接受整数）；支持 `--json`。 |

这些命令只读查询运维状态，不会重启任何节点或开启自治定时任务。

## 4. 本地工具、资产与保留策略

| 命令 | 用途 |
| --- | --- |
| kdk tool list | 列出已注册的自定义本地工具。 |
| kdk tool show <name> | 查看指定自定义工具。 |
| kdk tool remove <name> | 删除指定自定义工具。 |
| kdk outputs | 查看任务输出位置。 |
| kdk assets list | 列出已存储的任务资产。 |
| kdk assets show <asset-id> | 查看单个资产。 |
| kdk assets verify | 校验资产完整性。 |
| kdk assets duplicates | 查找重复资产。 |
| kdk storage status | 查看存储使用量和状态。 |

单节点保留策略命令：

- kdk retention status
- kdk retention plan
- kdk retention run --dry-run（默认预览）；只有添加 --apply 才会将符合条件的文件移入恢复隔离区。
- kdk retention purge（默认预览）；添加 --apply 才会在完整性检查后永久删除到期隔离内容。
- kdk retention restore
- kdk retention pin
- kdk retention unpin

集群保留策略使用独立子命令：

- kdk retention fleet status
- kdk retention fleet plan
- kdk retention fleet policy get <node-id>
- kdk retention fleet policy set <node-id> ...
- kdk retention fleet policy clear <node-id>

执行清理前先检查保留计划。排查任务输出缺失或损坏时，可先运行资产校验。资产与工件的更多说明见 [数据资产指南](../dev/observability-assets-and-lifecycle.md)。

## 5. 项目管理

项目命令用于管理持久化工作区及其生命周期：

- kdk project list
- kdk project add
- kdk project create
- kdk project attach
- kdk project show <project-id>
- kdk project edit <project-id>
- kdk project promote <project-id>
- kdk project archive <project-id>
- kdk project unarchive <project-id>
- kdk project delete <project-id>

需要跨多次会话持续保留工作区和上下文时，建议使用 Project。短期、无需项目记录的任务则可以直接使用 Session。

## 6. 任务派发与跟踪

一个基本的同步任务流程：

    kdk dispatch --role coding/scout --task "梳理模块依赖关系" --sync
    kdk tasks
    kdk logs <run-id>

使用 kdk dispatch 指定角色并提交任务描述。启用节点路由时，可指定已注册节点或使用自动路由。返回的 run ID 可用于查询任务、日志、工件或取消任务。

- kdk tasks 查看近期任务及状态。
- kdk logs <run-id> 查看任务日志。
- kdk cancel <run-id> 请求取消任务。

部分派发会启动模型驱动 Agent 或外部 CLI Worker。本地状态、配置、资产和元数据命令主要用于读取或管理 KestrelDock 本地状态。

## 7. Writer 审查与审批

Writer 的代码改动会先写入隔离 Git worktree。审批前先检查补丁：

    kdk diff <run-id>
    kdk review-patch <run-id>
    kdk approve <run-id> --note "已审阅并接受"

不应合入时拒绝补丁：

    kdk reject <run-id> --note "需要修改"

审批会在应用检查通过后，将准备好的补丁应用到来源工作区。审批属于写操作；执行前请核对变更文件列表和 Diff。

## 8. Benchmark 与客户端接入

- kdk benchmark：运行当前可用的硬件或 Worker 基准测试流程。
- kdk install <client>：为受支持的客户端注册本地 stdio MCP 集成。
- kdk uninstall <client>：移除对应客户端集成。
- kdk antigravity-config：管理 Antigravity 插件配置辅助项。

支持的客户端目标包括 antigravity、gemini、claude、cursor、kimi、kimi-code 和 mcp。这些命令配置本地客户端，不会对外暴露远程网关。

## 相关指南

- [快速开始](./getting-started.zh-CN.md)
- [配置说明](./configuration.zh-CN.md)
- [多节点联邦](./multi-node-federation.zh-CN.md)
- [系统升级与发布管理](./upgrade-management.zh-CN.md)
- [系统架构](../dev/architecture.md)
- [Agent 工作流](../dev/workflow-platform-design.md)
- [Agent 注册表](../dev/agent-runtime-and-registry.md)
