# 模型后端、多 Key 池与外部 Worker 指南

[English](./models-and-workers.md) | [简体中文](./models-and-workers.zh-CN.md) · [← 文档总索引](../README.md)

KestrelDock 将**模型后端**与 **Worker 执行器**解耦，并通过 **三层健康就绪模型（`Node Ready / Tool Ready / Worker Ready`）** 分别判定控制面、本地工具与推理能力——即使模型后端离线，节点上的确定性工具与独立外部 CLI 依然可以正常工作。

## 1. 配置模型后端与多 Key 池（`~/.kestreldock/backends.yaml`）

用户级模型后端保存在 `~/.kestreldock/backends.yaml`（权限 `0600`），推荐直接在 Web Dashboard 的 **Models & API Keys** 页面可视化编辑，也可以手动维护 YAML：

```yaml
backends:
  nvidia_nim:
    driver: openai_compat
    base_url: https://integrate.api.nvidia.com/v1
    is_local: false
    key_strategy: failover   # failover（故障切换）| round_robin（轮询）
    api_keys:
      - id: nim-key-1
        api_key_env: NVIDIA_API_KEY_1
        enabled: true
      - id: nim-key-2
        api_key_env: NVIDIA_API_KEY_2
        enabled: true
    models:
      - id: meta/llama-3.3-70b-instruct
        enabled: true
        priority: 1
        supports_tools: true
    probe:
      enabled: true
      interval_seconds: 300
      skip_if_recently_used_sec: 300
      check_tool_calling: true

capability_bindings:
  code_reasoning:
    backend: local_primary
    model_id: Qwen4-35B-A3B
    fallbacks:
      - backend: nvidia_nim
        model_id: meta/llama-3.3-70b-instruct

cloud_role_policy:
  allow_cloud_for_builtin_roles: true
  # 视觉审图类角色（vision_inspect）默认保持 local_only，保护本地截图隐私
```

核心机制说明：
- **密钥不落盘明文**：优先使用 `api_key_env` 或 `${ENV_VAR}` 运行时注入，严禁提交到 Git。
- **两级自动故障转移**：遇到 `429` 限流、`401` 失效或 `402` 额度耗尽时，先仅冷却单个异常 Key 并切到同池内下一个健康 Key；若整个后端无可用 Key 或模型报错，则按 `fallbacks[]` 顺序回退，且严格遵守角色 `data_policy`（`local_only` 任务绝不会回退到云端后端）。
- **省配额真实推理验真**：`ModelProber` 会发送带动态 nonce（`kdk_<4hex>`）的推理探针并严格校验返回正文，拒绝空回复、仅吐 `<think>` 耗尽截断和 HTML 网关错误页；真实业务推理成功时自动被动续期 `verified` 状态，并在 `skip_if_recently_used_sec` 窗口内跳过主动探活，避免消耗免费 API 额度。

### 常用后端 CLI 命令

```bash
kdk backends list
kdk backends health
kdk backends probe nvidia_nim
kdk backends model enable nvidia_nim meta/llama-3.3-70b-instruct
kdk backends model disable nvidia_nim meta/llama-3.3-70b-instruct
```

## 2. 接入外部 CLI 与 ACP Worker

除内置 Worker（`tool_worker`、`generic_agent`、`pi_worker`、`hybrid_two_stage`）外，还可直接挂载 **Claude Code**、**Codex CLI**、**Kimi Code**、**Hermes**、**Gemini CLI** 等外部 Agent CLI：

```bash
# 查看所有外部 Worker 及其 L1/L2/ACP 就绪状态
kdk worker list

# 注册 CLI 模式外部 Worker
kdk worker add claude-code --preset claude --protocol cli

# 注册 ACP（Agent Client Protocol）stdio JSON-RPC Worker
kdk worker add kimi-acp --preset kimi --protocol acp

# 按需执行 L3 端到端冒烟实测（消耗 1 次最小推理）
kdk worker test claude-code --live
```

### Worker 推理模式（`inference_mode`）

每个外部 Worker 需明确声明推理来源，避免策略模糊：

| 模式 | 必填约束 | 适用场景 |
| --- | --- | --- |
| **`self_managed_cloud`** | `network_policy: allow_egress`，不能配置 Worker 级 `backend`/`model_id` | 外部 CLI 使用自身云端账号/订阅（如 Claude Code、Codex、Gemini CLI）。 |
| **`kdk_backend`** | `use_node_backend_proxy: true`，不能配置 Worker 级 `backend`/`model_id` | 通过 KestrelDock 的每任务临时 `127.0.0.1` 环回代理复用角色绑定的多 Key 模型池与回退链（密钥不落盘）。 |
| **`local_backend`** | `network_policy: local_only`，必须指定 `backend` 与 `model_id` | 严格绑定本机指定本地推理后端与模型。 |

### 分层探测与熔断保护
- **L1（二进制检测）**：校验命令存在且可执行。
- **L2 / ACP（零 Token 鉴权预检）**：校验 `env_any`、`files_any`、`status_command` 或 ACP 握手（带 TTL 缓存）。
- **L3（按需实测）**：仅在人工执行 `kdk worker test <id> --live` 或点击 Dashboard 按钮时运行。
- **运行时被动熔断**：执行期命中 `auth_failed` / `quota_exceeded` 时自动进入冷却期快速失败，保护幂等性与主链路响应速度。

## 3. 读懂三层节点健康状态（Node / Tool / Worker Ready）

| 层级 | 判定内容 | 影响的业务范围 |
| --- | --- | --- |
| **1. Node Ready** | 节点在线、心跳新鲜（`<=30s`）、联邦协议兼容且系统压力未达 `critical`。 | 控制面巡检、日志拉取、工具同步与托管升级。 |
| **2. Tool Ready** | `ToolReadinessProber` 实测临时目录可写、工作区可读，且当前 OS 沙箱（`bwrap`/Seatbelt/`windows_restricted`）成功执行带 nonce 的回显命令。 | 确定性 `tool_worker` 任务与 `tool_runner` 降级路径的准入。 |
| **3. Worker Ready** | 区分“已通过真实推理验真（`verified`）”、“仅 `/models` 端口连通未验真（`reachable_unverified`）”、“部分降级（`degraded`）”与“不可用（`unavailable`）”。 | 路由排序时 `verified` 严格优先于 `reachable_unverified`；拦截 `/models` 200 但推理必挂的假健康节点。 |

当全网均无可用推理 Worker 时，KestrelDock 会按角色声明进入显式 `tool_runner` 降级路径，并如实上报 `fulfillment: complete | partial | context_only`，避免将仅收集到的上下文误报为任务全部完成。

## 相关指南

- [Web Dashboard 使用指南](./dashboard-guide.zh-CN.md)
- [角色与工作流实战手册](./roles-and-workflows.zh-CN.md)
- [配置说明](./configuration.zh-CN.md)
- [故障排查手册](./troubleshooting.zh-CN.md)
