# Cloudflare Tunnel + Tailscale 混合跨网多算力节点部署指南

> **推荐生产架构**：以一台轻量化云主机（`kdk-hub`）配合 **Cloudflare Tunnel** 作为对接 Gemini Web 等云端主 Agent 的**唯一公网 HTTPS 入口**；所有异构算力节点（Mac Apple Silicon、Linux GPU 工作站、NAS 等）通过 **Tailscale 私有 WireGuard Mesh 内网**挂载到 `kdk-hub`，实现零公网端口暴露、统一授权入口、自动算力卸载与零模型弹性兜底。

---

## 1. 架构设计与选型说明

### 1.1 整体网络拓扑

```mermaid
flowchart LR
    subgraph Cloud["云端主 Agent 客户端"]
        GW["Gemini Web / Claude Web / 远程 MCP 客户端"]
    end

    subgraph Edge["Cloudflare Zero Trust 边缘"]
        CF["HTTPS 入口\nhttps://kdkhub.example.com/mcp\n(自动 TLS + WAF + CNAME)"]
    end

    subgraph Hub["唯一公网 Hub 节点 (轻量化云 VPS · 零公网入站端口)"]
        CFD["cloudflared.service\n(出站 QUIC 隧道)"]
        KDK["kdk serve (127.0.0.1:8790)\nOAuth 2.1 / Client ID+Secret\nThin-Hub 自动卸载 & 零模型工具箱"]
        TS_HUB["tailscaled (100.x.y.1)"]
        CFD -- "http://127.0.0.1:8790" --> KDK
        KDK --- TS_HUB
    end

    subgraph Mesh["Tailscale 私有 WireGuard Mesh 内网 (100.64.0.0/10)"]
        direction TB
        N1["算力节点 1: mac-m5\n100.x.y.10:8790\nApple Silicon + oMLX\n(profile: mac-m5max-128g-omlx)"]
        N2["算力节点 2: gpu-vllm\n100.x.y.20:8790\nLinux NVIDIA + vLLM\n(profile: linux-nvidia-vllm)"]
        N3["算力节点 3: office-box\n100.x.y.30:8790\n通用主机 / NAS 只读节点\n(profile: cross-platform-llamacpp)"]
    end

    GW -- "HTTPS (Streamable HTTP MCP + OAuth)" --> CF
    CF -- "QUIC 加密隧道" --> CFD
    TS_HUB -- "WireGuard P2P 加密\n(trust_zone: private_lan)" --> N1
    TS_HUB -- "WireGuard P2P 加密\n(trust_zone: private_lan)" --> N2
    TS_HUB -- "WireGuard P2P 加密\n(trust_zone: private_lan)" --> N3
```

### 1.2 为什么采用「外网 Cloudflare + 内网 Tailscale」混合方案？

| 维度 | 南北向（对外接入）：Cloudflare Tunnel | 东西向（节点互联）：Tailscale Mesh |
| :--- | :--- | :--- |
| **核心职责** | 暴露唯一固定公网 HTTPS 域名给 Gemini Web 等云端客户端 | 将 Hub 与多台内网/家庭/办公室算力节点组成加密 Mesh 内网 |
| **公网暴露面** | VPS **无需开放任何入站端口**（可关闭 8790 防火墙），管理界面 `/ui` 强制返回 `404` | 算力节点**仅绑定自身 Tailscale IP（`100.x.y.z:8790`）**，公网完全不可见 |
| **延迟与吞吐** | 全球边缘 TLS 终结，连接稳定性高 | WireGuard NAT 穿透 P2P 直连，传输代码库、办公文档与多模态产物延迟更低 |
| **KestrelDock 原生适配** | 支持 `--public-url` 锁定 OAuth 2.1 Discovery 与 `WWW-Authenticate` | 内置 SSRF 守卫原生放行 Tailscale `100.64.0.0/10` 加密内网直连，免去每台节点配 TLS 证书，且默认归属 `private_lan` 信任域（允许调度 `local_only` 私密角色） |

### 1.3 三级弹性调度与零模型兜底机制

当 Gemini Web 向唯一入口 `https://kdkhub.example.com/mcp` 发起 `dispatch_task` 时，`kdk-hub` 按以下顺序保证任务持续执行、不因单点缺少本地模型而中断：

```mermaid
flowchart TD
    REQ["云端客户端调用 dispatch_task"] --> CHECK{"指定 target_node?"}
    CHECK -- "显式节点 (如 mac-m5)" --> REMOTE["透明转发至目标节点\n返回 node:<id>::<run_id>"]
    CHECK -- "tool_runner (零模型工具)" --> TOOL["直接本地毫秒级执行\nfs / shell_exec / sys_info\noffice_create_* / custom_tool_*"]
    CHECK -- "auto 或未指定 (模型角色)" --> LOCAL{"本机模型后端健康?"}
    LOCAL -- "是 (backends_ok=true)" --> RUN_LOCAL["本机推理执行"]
    LOCAL -- "否 (Thin-Hub 模式)" --> PEER{"存在健康且符合\ntrust_zone 的联邦节点?"}
    PEER -- "是 (如 mac-m5 在线)" --> OFFLOAD["自动透明卸载至最优算力节点\n(按 pressure / 槽位 / priority)"]
    PEER -- "否 (暂无线下算力节点)" --> FALLBACK["零模型原生降级执行\n• office/* -> 纯 Node OOXML 直出 .pptx/.docx/.xlsx\n• 只读分析角色 -> 保留 pre_pipeline 上下文交回云端"]
```

---

## 2. 准备工作与域名 DNS 配置

### 2.1 节点硬件要求
- **Hub 节点**：任意轻量化 Linux VPS（如 Ubuntu 24.04，2C4G 即可，无需 GPU），要求 Node.js `>= 22.0.0`、`git`。
- **算力节点**：macOS（Apple Silicon + oMLX）、Linux（NVIDIA + vLLM）或通用主机（llama.cpp / 零模型工具节点）。每台设备首次启动会自动识别真实硬件（OS/CPU/内存/GPU）匹配对应 Profile，并基于设备指纹生成唯一 `node_id`。

### 2.2 将域名托管到 Cloudflare DNS（一次性配置）
1. **核对域名状态**：在域名注册商后台确认域名拼写正确、状态为 **Active（正常）**（无未实名 `serverHold` 或未验证邮箱 `clientHold`），并先关闭原有 DNSSEC。
2. **添加站点到 Cloudflare**：登录 Cloudflare Dashboard → **Add a domain** → 选择 **Free（\$0）** 套餐，获取 Cloudflare 分配的 2 条名称服务器（`*.ns.cloudflare.com`）。
3. **修改注册商 NS**：回到域名注册商处删除旧 NS，仅保留 Cloudflare 的 2 条 `*.ns.cloudflare.com`，等待站点状态变为 **Active**。
4. **切勿手动建同名 `A` 记录**：稍后在 Cloudflare Zero Trust 中为 Tunnel 添加 Public Hostname 时，Cloudflare 会自动写入指向 `<tunnel-id>.cfargotunnel.com` 的橙色云（Proxied）`CNAME` 记录；如果提前手动建了同名 `A` 记录会导致冲突，需先删除。

---

## 3. 第一阶段：在云 VPS 部署唯一公网 Hub（Cloudflare Tunnel + `kdk serve`）

### 3.1 安装 KestrelDock

```bash
git clone https://github.com/ShawnZhang82/KestrelDock.git
cd KestrelDock
npm install
npm run build
npm link   # 全局注册 kdk / kestreldock 命令
kdk role validate
```

### 3.2 配置 Cloudflare Tunnel（`cloudflared`）

1. 打开 **Cloudflare Zero Trust → Networks → Tunnels → Create a tunnel**：
   - 选择 **Cloudflared**，命名为 `kdk-hub`。
   - 按页面引导在 VPS 安装并注册 `cloudflared` 系统服务（通常使用 `--token-file /etc/cloudflared/token`，可通过 `systemctl status cloudflared` 确认 `active` 且 QUIC 连接建立）。
2. 在该 Tunnel 的 **Public Hostname** 标签页点击 **Add a public hostname**：
   - **Subdomain**：`kdkhub`
   - **Domain**：选择已激活的域名（如 `example.com`）
   - **Service Type**：务必选择 **`HTTP`**（⚠️ **不要选 `TCP`**，否则浏览器和 Gemini Web 无法通过 HTTPS 访问）
   - **URL**：`127.0.0.1:8790`
3. 保存后，在 VPS 查看日志确认新路由已下发：
   ```bash
   journalctl -u cloudflared -n 20 --no-pager | grep -v -i token
   # 预期看到: {"hostname":"kdkhub.example.com","service":"http://127.0.0.1:8790"}
   ```

### 3.3 启动 `kdk serve`（含 `systemd` 常驻配置模板）

**快速前台/测试启动**：
```bash
kdk serve \
  --host 127.0.0.1 \
  --port 8790 \
  --node-id kdk-hub \
  --allow-workspace /home/ubuntu/codeworks \
  --public-url https://kdkhub.example.com
```

**生产环境推荐 `systemd` 长期常驻**（创建 `/etc/systemd/system/kdk-hub.service`）：
```ini
[Unit]
Description=KestrelDock Remote MCP Hub Gateway
After=network-online.target tailscaled.service cloudflared.service
Wants=network-online.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/codeworks/KestrelDock
Environment=PATH=/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/home/ubuntu/.local/bin/kdk serve --host 127.0.0.1 --port 8790 --node-id kdk-hub --allow-workspace /home/ubuntu/codeworks --public-url https://kdkhub.example.com
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

启用并启动服务：
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now kdk-hub
sudo systemctl status kdk-hub --no-pager
```

> **防火墙安全加固**：`cloudflared` 在本机通过 `127.0.0.1:8790` 转发流量，**VPS 防火墙无需对公网开放 8790 端口**，建议保持关闭以最小化攻击面。

### 3.4 公网端到端自检

```bash
BASE="https://kdkhub.example.com"

# 1. 健康检查与真实设备探测 -> 预期 200 OK
curl -4 -sS "$BASE/health"

# 2. 本地管理后台公网隔离检查 -> 预期均为 404
curl -4 -sS -o /dev/null -w "/ui=%{http_code}\n" "$BASE/ui"
curl -4 -sS -o /dev/null -w "/api/status=%{http_code}\n" "$BASE/api/status"

# 3. OAuth 2.1 自动发现元数据 -> 预期 200 OK 且全部指向 $BASE
curl -4 -sS "$BASE/.well-known/oauth-protected-resource"
curl -4 -sS "$BASE/.well-known/oauth-authorization-server"

# 4. 未认证访问 /mcp -> 预期 401 + WWW-Authenticate
curl -4 -i -sS -X POST "$BASE/mcp" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -n 10
```

---

## 4. 第二阶段：在 Gemini Web 接入唯一入口

KestrelDock 远程网关同时支持 **OAuth Client ID + Secret**、**OAuth 2.1 动态注册 + 2 分钟配对码** 与 **Bearer Token** 三种方式。

### 方式 A：OAuth Client ID & Client Secret（Gemini Web 推荐）

在 `kdk-hub` 上生成持久化客户端凭证（磁盘仅保存 SHA-256 哈希）：
```bash
kdk client create --name gemini-web
# 如需只读连接器：kdk client create --name gemini-ro --read-only
```

在 Gemini Web 的远程 MCP 连接器中填写：

| 字段 | 填写内容 |
| :--- | :--- |
| **MCP Server URL** | `https://kdkhub.example.com/mcp`（只读可用 `/mcp/ro`） |
| **Client ID** | 命令输出的 `kdk_gemini-web_...` |
| **Client Secret** | 命令输出的 `kdk_sec_...` |
| **Authorization URL**（如需手填） | `https://kdkhub.example.com/oauth/authorize` |
| **Token URL**（如需手填） | `https://kdkhub.example.com/oauth/token` |

- 同时兼容 `client_credentials`（`client_secret_basic` / `client_secret_post`）与 `authorization_code`（有/无 PKCE）。
- 若浏览器弹出 `/oauth/authorize` 授权确认页，直接粘贴该 `Client Secret`（或执行 `kdk pair` 生成的 2 分钟配对码）即可完成授权。
- 管理命令：`kdk client list` / `kdk client revoke <client_id>`。

### 方式 B：OAuth 2.1 动态注册 + 2 分钟配对码

只填 MCP URL `https://kdkhub.example.com/mcp`，在授权弹窗中粘贴 `kdk pair`（或 `kdk pair --read-only`）生成的一次性 `XXXX-XXXX` 配对码即可（有效期 120 秒）。

### 方式 C：Bearer Token（适用于 Claude Code / Cursor / CLI）

执行 `kdk token` 获取主 Token，配置 HTTP Header `Authorization: Bearer <TOKEN>`（轮换执行 `kdk token rotate` 会立即吊销旧会话）。

---

## 5. 第三阶段：部署 Tailscale 私有内网并挂载算力节点

### 5.1 在 Hub 节点（Ubuntu 24.04）安装并加入 Tailscale

```bash
curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg \
  | sudo tee /usr/share/keyrings/tailscale-archive-keyring.gpg >/dev/null
curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.tailscale-keyring.list \
  | sudo tee /etc/apt/sources.list.d/tailscale.list >/dev/null
sudo apt-get update -qq
sudo apt-get install -y tailscale
sudo systemctl enable --now tailscaled

# 启动并命名本机为 kdk-hub，按终端打印的 URL 在浏览器点击 Connect 完成入网
sudo tailscale up --hostname=kdk-hub

# 确认本机 Tailscale IPv4（如 100.104.x.y）
tailscale ip -4
tailscale status
```

### 5.2 在算力节点（例如 Mac Apple Silicon / Linux GPU）安装并启动 `kdk serve`

1. **安装 Tailscale**（macOS 可从 App Store / 官网安装包安装，Linux 同上）并登录**同一个 Tailscale 账号**，查看该算力节点的内网 IP：
   ```bash
   tailscale ip -4   # 例如得到 100.97.160.99
   ```
2. **安装并构建 KestrelDock**：
   ```bash
   git clone https://github.com/ShawnZhang82/KestrelDock.git
   cd KestrelDock
   npm install && npm run build && npm link
   ```
3. **仅绑定自身 Tailscale IP 启动远程网关**（不暴露公网，自动识别硬件 Profile 如 `mac-m5max-128g-omlx` 或 `linux-nvidia-vllm`）：
   ```bash
   kdk serve \
     --host 100.97.160.99 \
     --port 8790 \
     --node-id mac-m5 \
     --allow-workspace /Users/yourname/workspace
   ```
4. **查看该算力节点的认证 Token**：
   ```bash
   kdk token
   ```

### 5.3 在 Hub 节点注册并验证算力节点

回到 `kdk-hub` 执行：
```bash
# 注册算力节点（也可用 --token '${MAC_M5_TOKEN}' 避免在 nodes.yaml 落明文）
kdk node add mac-m5 \
  --title "Mac M5 Max 算力节点" \
  --url http://100.97.160.99:8790 \
  --token "<算力节点的 kdk token>" \
  --trust-zone private_lan \
  --priority 10 \
  --tags macos,omlx,vision

# 查看全网节点状态（含延迟、压力、槽位与自动识别的硬件信息）
kdk node list
kdk node test mac-m5
```

看到如下输出即代表多算力节点联邦打通成功（**无需重启 `kdk-hub`，也无需修改 Gemini Web 配置**）：
```text
[local] kdk-hub  profile=cross-platform-llamacpp  device=linux/x64(2c/4GB)  pressure=normal  slots=0/2  queued=0

mac-m5           [ON ] private_lan  prio= 10      http://100.97.160.99:8790  -> ONLINE (661ms, pressure=normal, slots=0/4)
```

---

## 6. 日常使用、产物目录与安全边界

### 6.1 统一数据与产物目录（`~/.kestreldock/`）

所有节点（Linux / macOS / Windows）均使用统一目录 `~/.kestreldock/`（数据目录可通过 `KESTRELDOCK_DATA_DIR` 覆盖）：

```text
~/.kestreldock/
├── outputs/YYYY-MM-DD/<run_id>_<文件名>    # 任务产出物快捷目录（.pptx/.docx/.xlsx/.svg/.log 等）
├── conversations/YYYY-MM-DD/<run_id>.md   # 每次用户对话/任务记录（含提示词、摘要与产出物路径）
├── runs/<run_id>/                         # 完整运行审计日志与 state.sqlite
├── tools/                                 # 云端模型现场开发并持久化的自定义本地工具
├── roles/                                 # 用户自定义角色组与覆盖配置
├── gateway.yaml                           # (0600) 节点指纹、主 Token 与 OAuth Client 哈希
└── nodes.yaml                             # (0600) 已注册联邦算力节点清单
```

常用运维命令：
- `kdk outputs`：列出最近生成的任务产出物与对话记录
- `kdk tool list | show <name> | remove <name>`：管理云端指导生成的自定义本地工具
- `kdk node list | test <id> | enable <id> | disable <id> | remove <id>`：管理联邦节点

### 6.2 多节点安全与防环机制
- **工作区硬隔离**：所有远端调用严格受 `--allow-workspace` 白名单限制，路径穿越与敏感目录（`/etc`、`~/.ssh`、`~/.kestreldock/gateway.yaml` 等）硬拦截。
- **只读端点强约束**：`/mcp/ro` 与 `--read-only` 凭证硬禁止 `isolated_worktree` 写角色及 `shell_exec` / `fs_write` / `fs_edit` / `custom_tool_create|run|delete`。
- **隐私信任域（`trust_zone`）**：`local_only` 角色仅允许调度至 `private_lan` 节点（如 Tailscale 私有内网），硬禁止外发至 `public_cloud` 节点。
- **防环与跳数上限**：节点间调用自动附带 `X-KestrelDock-Via` 与 `X-KestrelDock-Hop`（超过 2 跳或检测到节点回环直接返回 `HTTP 508 Loop Detected`）。

---

## 7. 常见故障排查速查

| 现象 | 原因 | 解决方法 |
| :--- | :--- | :--- |
| 公网 `curl` 报 `Could not resolve host` / `NXDOMAIN` | 域名未激活（`clientHold`/`serverHold`）、拼写错误或 NS 未切到 Cloudflare | 检查注册商域名状态与 NS，确保 Cloudflare 站点为 `Active` |
| `cloudflared` 日志显示 `service: tcp://127.0.0.1:8790` | Tunnel Public Hostname 的 Type 误选为 `TCP` | 改为 **`HTTP`**，URL 保持 `127.0.0.1:8790` |
| 公网访问命中本机 Nginx / 报 301 或保存 Tunnel 报 DNS 冲突 | DNS 中手动建了同名 `A` 记录 | 在 Cloudflare DNS 删除该 `A` 记录，重新保存 Tunnel Public Hostname 自动生成 `CNAME` |
| 刚接好域名时 HTTPS 报 `sslv3 alert handshake failure` | Cloudflare Universal SSL 证书刚触发签发 | 等待 2–10 分钟并在 **SSL/TLS → Edge Certificates** 确认状态变为 `Active` |
| Hub 无本地模型时担心任务报 `fetch failed` | 仅在旧版本或无算力节点且未启用降级时发生 | 新版已内置 **Thin-Hub 自动卸载**（有在线算力节点自动转发）+ **零模型原生降级与 `tool_runner` 通用工具箱** |
| 两台设备复制配置后节点 ID 相同 | 旧版本仅按 `hostname` 生成且未校验设备指纹 | 新版已在 `gateway.yaml` 记录 `device_fingerprint`，跨设备启动会自动重生成唯一 `node_id` 并匹配真实硬件 Profile |
