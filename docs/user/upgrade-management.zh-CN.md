# 系统升级与发布管理

[English](./upgrade-management.md) | [简体中文](./upgrade-management.zh-CN.md) · [← 文档目录](../README.md)

本文面向 KestrelDock Hub 与算力节点的升级运维，适用于使用 `active-release.json`、Watchdog 启动器和 Hub DeploymentCore 的托管 Release。维护者版本号变更与 GitHub Release 发布流程见[开发与发布指南](../dev/development.zh-CN.md)。

## 1. 升级架构

| 组件 | 职责 |
| --- | --- |
| GitHub Release | 发布不可变的 npm/universal 工件、manifest 和 `SHA256SUMS.txt`。 |
| ReleaseUpgradeManager | 解析目标 Release、探测节点、生成 dry-run 计划并跟踪升级任务。 |
| DeploymentCore | 选择经过授权的传输通道，协调暂存、切换、验证、失败停止和回滚证据。 |
| KDK Agent Provider | 向已注册节点经过身份验证的 `/ops/deployment` 端点发送目标绑定的部署操作。 |
| 托管运行时 | 在 `releases/` 保存不可变文件，通过 `active-release.json` 记录 active/pending/previous Release，并由 Watchdog 启动选定版本。 |
| Hub Release 缓存 | 当节点无法访问 GitHub 时，可通过短时、按节点绑定的签名 URL 提供已校验工件。 |

节点在线并不等于可以部署。节点注册信息、Deployment Profile、传输通道、平台、托管运行时和授权状态都必须满足要求。

## 2. 选择正确的升级路径

| 目标 | 支持的路径 |
| --- | --- |
| 托管算力节点 | 在 Hub 上执行 `kdk fleet sync`，通常使用节点的 KDK Agent 部署通道。 |
| 无法访问 GitHub 的节点 | 必要时先进行一次经过身份验证的离线引导，再通过 Hub Release 缓存执行 `kdk fleet sync`。 |
| 源码链接的 Hub | 使用 Dashboard Node Ops 升级流程或维护者文档中的流程。`kdk fleet sync` 面向节点，不会升级 Hub 自身。 |
| 开发源码目录 | 显式拉取、构建并重启相关服务，不要把源码目录当作不可变托管 Release。 |
| 旧 global-npm 节点 | 先迁移到托管 Watchdog 布局，再使用 Hub 托管升级。 |

Dashboard 也可以启动 Release 升级。使用 Hub 缓存下载时，Dashboard 服务与 Hub CLI 的环境变量必须保持一致。

源码链接的 Hub 自升级（`scope: 'hub'` 或 `'all'`）会先备份 Hub 状态并检出目标 Tag 对应的不可变提交，当 `package.json` 或 `package-lock.json` 相比升级前 HEAD 发生变化（或 `node_modules` 缺失）时，先执行 `npm ci --include=dev --no-audit --no-fund` 同步依赖，再执行 `npm run build` 并重启服务。若目标 Release 包含依赖变更，Hub 需能访问所配置的 npm registry；依赖安装或构建失败时不会重启服务。

## 3. 升级前检查

在 Hub 上执行：

```bash
kdk fleet status --refresh
kdk fleet verify
kdk node list
kdk node test <node-id>
```

变更服务前确认：

1. 目标 Release 已发布，工件、manifest 和 SHA-256 校验文件可用。
2. 节点在线、已启用、平台兼容，且未因只读或开发节点属性被排除。
3. 节点具有经过授权的部署通道和托管运行时，`/health` 应返回 `deployment_runtime.managed: true`。
4. 已记录当前版本和 `git_commit`，previous Release 仍可用于恢复。
5. Hub 和节点磁盘空间充足，所需备份已经完成。

先预览单个节点：

```bash
kdk fleet sync --target <node-id> --tag vX.Y.Z --dry-run
```

未提供 `--apply` 时默认执行 dry-run。逐个检查计划中的 `action`、`reason_code`、`deploy_method`、当前版本和当前提交号。

## 4. 标准节点滚动升级

先升级一个 canary：

```bash
kdk fleet sync --target <canary-node-id> --tag vX.Y.Z --apply
kdk fleet verify
kdk node test <canary-node-id>
```

canary 通过第 6 节全部检查后，再按节点或经批准的批次继续：

```bash
kdk fleet sync --target <next-node-id> --tag vX.Y.Z --dry-run
kdk fleet sync --target <next-node-id> --tag vX.Y.Z --apply
```

执行结果包含任务 ID 和每个节点的状态。后续节点成功不能掩盖此前节点的失败；出现失败停止或回滚验证失败时，应检查任务并停止继续发布。

`--force` 是恢复选项，不是常规升级路径。只有在 dry-run 和兼容性审查后，才能用它显式执行同版本重装或降级。

## 5. 通过 Hub 缓存进行内网升级

### 5.1 必要配置

在 Hub 上配置节点可以直接访问的来源：

```bash
export KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL=http://100.100.10.10:8790
```

将示例 Tailscale 地址替换为 Hub 实际获批的地址。无论升级由 Hub 网关还是 Dashboard 发起，都应在相应服务中配置同一变量。Shell 中的 `export` 只影响从该 Shell 启动的命令。

在每个参与升级的节点上，把 Hub 主机加入 Release 下载白名单：

```bash
export KDK_RELEASE_DOWNLOAD_HOSTS=100.100.10.10
```

应通过服务管理器持久化这些变量，不能依赖交互式 Shell。systemd 可使用经过审核的 drop-in：

```ini
# Hub 网关或 Dashboard 的 drop-in
[Service]
Environment=KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL=http://100.100.10.10:8790
```

```ini
# 算力节点的 drop-in
[Service]
Environment=KDK_RELEASE_DOWNLOAD_HOSTS=100.100.10.10
```

重新加载 unit 并重启相关服务后，验证进程确实继承了目标变量。检查时只读取目标变量，不要输出整个进程环境。

### 5.2 监听与签名授权规则

- `kdk serve` 必须显式绑定获批的 Tailscale/内网接口，不要用不受限的 `0.0.0.0` 监听代替。
- `KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL` 必须与该监听地址的准确来源一致。
- 明文 HTTP 仅允许 loopback 或 Tailscale CGNAT 地址，Hub 缓存下载拒绝重定向。
- 签名授权默认十分钟后过期，最长三十分钟，并绑定节点、Release、文件名、SHA-256 和来源。
- Hub 在每个节点执行前即时生成独立授权，不要把签名 URL 复制给其他节点或写入日志。
- 节点激活后仍会验证 SHA-256、完整提交号和健康状态。

如果 Cloudflare 或其他隧道仍转发到 `127.0.0.1:8790`，应通过仅监听 loopback 的代理连接新的内网监听地址，或有计划地修改隧道目标。变更后同时检查：

```bash
curl -fsS http://127.0.0.1:8790/health
curl -fsS http://100.100.10.10:8790/health
curl -fsS https://kdkhub.example.com/health
```

请替换为实际部署地址和公网域名。

### 5.3 旧节点首次引导

如果节点当前运行时无法识别 Hub 下载主机，必须先进行一次经过身份验证的带外引导，之后才能使用 Hub 签名升级。

1. 在可信机器上构建或下载官方 universal 工件、manifest、`SHA256SUMS.txt` 和当前安装器。
2. 校验工件 SHA-256，并确认目标主机的 SSH host key。
3. 通过经过身份验证的通道传输引导包，例如 Hub 上获批的 SSH 身份。不得关闭 host-key 校验，也不得通过 KDK shell 任务绕过部署边界。
4. 以服务用户身份运行安装器，避免改变托管文件的所属用户：

```bash
bash install.sh \
  --from-dir /path/to/release-bundle \
  --version vX.Y.Z \
  --install-root /opt/kestreldock \
  --bin-dir "$HOME/.local/bin"
```

5. 持久化 `KDK_RELEASE_DOWNLOAD_HOSTS`，重启现有托管服务，检查版本、提交号、健康状态和 previous Release。
6. 回到 Hub 执行 dry-run，通过后再进行 Hub 缓存部署。

安装器会在安装前再次校验工件。节点身份、凭据、运行状态和配置必须保存在不可变 Release 目录之外。

## 6. 升级后验证

每个节点都必须检查：

- `/health` 返回 `ok: true`、目标 `version` 和准确的完整 `git_commit`。
- `deployment_runtime.managed` 为 true。
- `active_release` 是目标 Release，`pending_release` 为 null。
- `previous_release` 存在，且对应 CLI 入口文件仍然存在。
- `last_switch_status` 和 `last_switch_reason` 表明正常 promoted，没有未解决的回滚。
- 服务管理器显示服务 active/running。
- 在 Hub 上执行 `kdk node test <node-id>` 和 `kdk fleet verify` 成功。
- 最终普通 dry-run 返回 `already_up_to_date`：

```bash
kdk fleet sync --target <node-id> --tag vX.Y.Z --dry-run
```

对于 Hub 缓存发布，还要确认节点可以访问 Hub 内网 `/health`，任务记录包含下载或缓存复用信息，且签名授权没有出现在记录中。

## 7. 回滚与恢复

当 pending Release 启动失败并达到尝试次数上限时，托管 Watchdog 可以自动放弃 pending 并重新启动之前的 active Release。DeploymentCore 也会记录是否尝试并验证了回滚。不要用删除或手工改写 Release 目录代替这些机制。

需要显式恢复到已发布的可信旧版本时：

```bash
kdk fleet sync --target <node-id> --tag v0.9.5 --dry-run --force
kdk fleet sync --target <node-id> --tag v0.9.5 --apply --force
```

把示例版本替换为经过审查的节点可信版本。先确认兼容性和恢复授权，再重复第 6 节全部检查。同版本 `--force` 可用于明确的恢复或重装验证，不应作为常规升级步骤。

如果回滚验证失败，停止所有后续集群变更，通过服务管理器和日志诊断受影响节点。恢复完成前保留 active 和 previous Release 目录。

## 8. 故障排查

| 现象 | 检查内容 |
| --- | --- |
| `provider_unavailable` 或缺少 KDK Agent Provider | Hub 版本和进程、节点 `deployment_transport`、控制通道绑定、Deployment Profile 和节点凭据是否存在。不要输出凭据。 |
| `deployment_runtime.managed: false` | 先将旧安装迁移到托管 Watchdog 布局，再使用托管升级。 |
| 下载主机被拒绝 | `KDK_RELEASE_DOWNLOAD_HOSTS`、准确的 Hub 主机名/IP、内网 HTTP 限制，以及配置后是否重启了进程。 |
| SHA-256 或提交号不匹配 | Release manifest、`SHA256SUMS.txt`、缓存工件完整性，以及节点平台对应的工件。不得绕过验证。 |
| Hub 缓存 URL 被拒绝或过期 | Hub base URL、按节点生成授权、缓存文件及摘要、TTL，以及是否错误地在节点之间共享了 URL。 |
| 节点升级成功但 Hub 公网返回 502 | Hub 改绑 Tailscale 后，隧道是否仍指向 loopback；恢复 loopback 通道并重新检查公网和内网健康。 |
| 离线安装找不到 CLI 入口 | 使用当前安装器。旧安装器可能错误处理 macOS AppleDouble 元数据；当前构建会抑制该元数据，当前安装器也能兼容。 |
| 写入 `kdk` shim 失败 | 使用当前安装器原子替换旧 npm 遗留的悬空 CLI 符号链接，并确认托管根目录和 shim 目录属于服务用户。 |
| 回滚失败 | 停止继续发布，检查服务/Watchdog 日志和 `active-release.json`，保留 active/previous Release 供诊断。 |

## 相关文档

- [配置说明](./configuration.zh-CN.md)：环境变量、凭据和缓存限制。
- [多节点联邦](./multi-node-federation.zh-CN.md)：Hub/节点拓扑和内网配置。
- [Cloudflare 与 Tailscale Hub](./cloudflare-tailscale-hub.md)：公网和内网监听部署。
- [部署工件](../../scripts/deploy/README.md)：工件校验和底层安装辅助脚本。
- [开发与发布指南](../dev/development.zh-CN.md)：维护者测试、版本标签和 GitHub Release 发布。
