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
| 任意节点交互式 CLI 升级 | 在本机直接执行 `kdk update`（别名 `kdk upgrade`）：自动按节点身份（Hub / Hub 纳管成员 / 独立单机）推荐「从 Hub 升级」或「直连 GitHub 校验升级」，并支持交互菜单或 `--source auto\|hub\|github` 手动切换（支持 `--check`、`--version vX.Y.Z`、`--scope self\|hub\|nodes\|all`、`-y`）。 |
| 托管算力节点 | 在 Hub 上执行 `kdk fleet sync`（或在节点本机执行 `kdk update --source hub`），通常使用节点的 KDK Agent 部署通道。 |
| 无法访问 GitHub 的节点 | 必要时先进行一次经过身份验证的离线引导，再通过 Hub Release 缓存执行 `kdk fleet sync`。 |
| 源码链接的 Hub | 使用 Dashboard Node Ops 升级流程或维护者文档中的流程。`kdk fleet sync` 面向节点，不会升级 Hub 自身。 |
| 开发源码目录 | 显式拉取、构建并重启相关服务，不要把源码目录当作不可变托管 Release。 |
| 旧 global-npm 节点 | 先迁移到托管 Watchdog 布局，再使用 Hub 托管升级。 |

Dashboard 也可以启动 Release 升级。使用 Hub 缓存下载时，Dashboard 服务与 Hub CLI 的环境变量必须保持一致。

### 2.1 Hub 自升级模式与健康核验

Hub 自升级始终以**当前正在执行的运行包目录**（按模块路径解析并做 `realpath` 解软链接）为目标，不受启动工作目录 `cwd` 或 `projectRoot` 影响，并分为三种布局模式：

- **`git` 源码模式**（运行目录含 `.git`，适用于开发期 Hub）：检查工作区是否干净（忽略 `node-compile-cache/` 与 `outputs/`），先备份 Hub 数据，检出目标 Tag 对应不可变提交；当依赖清单或锁文件变化（或 `node_modules` 缺失）时执行 `npm ci --include=dev --no-audit --no-fund`，再执行 `npm run build` 并刷新 `build-info.json`。**若依赖安装或构建失败，会自动切回原 HEAD、恢复 `build-info.json` 并重新构建回滚，不会重启服务。**
- **`archive` 发布包模式**（运行目录无 `.git`，如解包/npm 全局目录布局）：复用已校验 manifest、`SHA256SUMS` 与包体 sha256 的 universal 归档，在同级临时目录解压并校验入口文件与版本后，用 `rename` 原子替换运行目录，旧目录保留为同级回滚目录。
- **`pointer` 托管指针模式**（存在 `active-release.json`）：将校验后的新版本解包到 `releases/vX.Y.Z-<commit12>/`，写入 pending 指针并重启，由运行时/Watchdog 启动新版本；核验失败会把指针回滚回之前的 active Release。

在允许重启服务（`restart_hub_services=true` 且平台支持）时，重启与**重启后健康核验由独立的核验进程执行**（Linux 优先用 `systemd-run --user --collect` 脱离 Hub 自身 cgroup，确保重启 `kdk-web` 不会杀掉核验器）：

1. 外部核验器先重启 Hub 服务，再轮询 `/health`（核对 `version` 与 `git_commit`）和 Web `/api/status`（核对 `version`），最长 120 秒。
2. 核验期间任务保持 `running`（`hub_result.status = restarting`），进度持续落盘，前端可持续跟踪。
3. 核验通过后由核验器把任务写成终态（`succeeded` 或 `completed_with_errors`）；核验超时或失败时**自动执行回滚并重启恢复旧版本**，任务以 `failed` 落盘并写明回滚结果。

非 Hub 控制节点（本机 `node_id` 与配置的 `hub_node_id` 不一致，如 `mac-m5`）若配置了 `ops-hub.yaml` 且具备 operator 凭据，则通过 Hub `kdk serve`（`8790`）新增的 `/api/system/upgrade*` 接口（要求 `platformOperator` Bearer 鉴权）**由后端代理转发到 Hub 远程执行**（响应标记 `upgrade_mode: 'hub_proxy'`），此时 `仅远端托管节点`、`仅 Hub 控制节点`、`Hub 与全部托管节点` 均在 Hub 上按字面含义执行，不改动本机开发环境。未配置 `ops-hub.yaml` 的非 Hub 节点（`local_non_hub`）才会拒绝 `scope: 'hub'` 并在界面禁用 Hub 自升级范围。代理转发只发送白名单路径与白名单参数、不跟随重定向，Hub 不可达时返回 502 而绝不回退到本机执行。

升级表单中的「升级 Hub 后重启服务并核验健康」复选框（对应 `restart_hub_services`）只在升级范围包含 Hub 自升级（`hub` / `all`）时生效：选择「仅远端托管节点」时该复选框在界面禁用且后端不执行 Hub 重启。重启 Hub 服务本身不等于升级 Hub 代码。

### 2.2 任务持久化、取消、超时与中断恢复

- 所有升级任务实时原子落盘到 `<userDataDir>/upgrade-jobs/<job_id>.json`（保留最近 50 条），并提供：
  - `GET /api/system/upgrade/status?job_id=<id>`：按 ID 查询持久化任务（重启后也可续查，找不到返回 `job: null`）。
  - `GET /api/system/upgrade/jobs?limit=N`：升级历史列表（Dashboard「升级与同步」页底部提供带分页的记录表）。
  - `POST /api/system/upgrade/cancel`：协作式取消（当前正在执行的节点原子步骤/部署批次完成后，在安全检查点停止后续派发，不中断正在写盘的单步操作，已升级节点不自动降级）。
- 任务有总时长预算（默认 30 分钟），超预算后在安全检查点以 `current_step: timed_out` 终止并释放并发锁。
- 进程重启后，凡非终态且没有存活外部核验器租约的任务会被自动标记为 **`interrupted`**（附明确原因与未执行节点的状态说明），释放单飞锁；重启前已完成的任务会作为最近任务继续显示，不再变成空白 `idle`。
- Dashboard 轮询使用自调度 `setTimeout`（上一轮请求结束后再排下一轮，8 秒请求超时）并只跟随固定 `job_id`：网络/服务异常时显示警告横幅与错误详情，连续恢复后自动消除；若收到空记录或 ID 不匹配，明确提示“任务跟踪断开”并解除按钮锁定。`failed` / `interrupted` 会直接展示红色/黄色错误横幅、`hub_result` 详情与自动换行的日志尾部。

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
| 页面长时间显示“有升级任务正在运行”，但后端已是失败/终态 | 升级到包含持久化轮询修复的版本后刷新浏览器；历史任务也可在「升级与同步」页的升级任务记录表中点「查看」。 |
| 提示 `interrupted_by_restart` 或任务跟踪断开 | 说明升级过程中 Hub Web/服务重启且当时无外部核验器接管。不要立即重复强刷，先查询 `/api/nodes?refresh=1` 和各节点 `/health` 核对实际版本。 |

## 相关文档

- [配置说明](./configuration.zh-CN.md)：环境变量、凭据和缓存限制。
- [多节点联邦](./multi-node-federation.zh-CN.md)：Hub/节点拓扑和内网配置。
- [Cloudflare 与 Tailscale Hub](./cloudflare-tailscale-hub.md)：公网和内网监听部署。
- [部署工件](../../scripts/deploy/README.md)：工件校验和底层安装辅助脚本。
- [开发与发布指南](../dev/development.zh-CN.md)：维护者测试、版本标签和 GitHub Release 发布。
