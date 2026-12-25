# 跨平台沙箱与操作系统抽象设计

> **适用场景**：排查 `tool_sandbox_unavailable`、Linux `bwrap` 失败、沙箱内访问本机推理代理被拒、macOS `sandbox-exec` 权限拦截、Windows NTFS Junction / 路径校验异常、或任务结束后临时沙箱目录残留。

---

## 1. 模块边界与源码清单（9 个文件）

全部位于 `dispatcher/platforms/`：

| 源码文件 | 核心职责 |
| :--- | :--- |
| `dispatcher/platforms/index.ts` | `createPlatformProvider(config)` 工厂：按当前 OS 与配置自动选择最优 `PlatformProvider` |
| `dispatcher/platforms/linux.ts` | Linux 原生沙箱提供器：基于 Bubblewrap (`bwrap`) 实现挂载命名空间、网络命名空间与只读/可写目录绑定隔离 |
| `dispatcher/platforms/linux-inference-broker.ts` | `LinuxInferenceBroker`：在 `bwrap --unshare-net` 断网沙箱内，通过 Unix Domain Socket / 受控转发桥接本机推理回环代理，实现“禁止外网但允许调 KestrelDock 模型池” |
| `dispatcher/platforms/macos.ts` | macOS 原生沙箱提供器：基于 Seatbelt (`sandbox-exec`) 动态生成最小权限 `.sb` 策略文件 |
| `dispatcher/platforms/windows.ts` | Windows 原生沙箱提供器：基于 `windows_restricted`（Win32 Job Objects 资源/进程树限制 + 最小环境变量 + 严格路径边界校验） |
| `dispatcher/platforms/docker.ts` | 容器级沙箱提供器：当宿主机不允许 `bwrap` user namespace（如部分容器内嵌环境）或显式指定强隔离时，使用 Docker 容器运行 |
| `dispatcher/platforms/generic.ts` | 通用受限回退提供器（严格环境变量裁剪 + 工作目录收敛 + 超时杀进程树），用于无原生沙箱工具的降级场景并显式标注隔离等级 |
| `dispatcher/platforms/sandbox-paths.ts` | 跨平台路径规范化与逃逸防御核心：`normalizePathForComparison`、`containsPath`、`canonicalizeSandboxPaths`、`SandboxPathValidationError` |
| `dispatcher/platforms/sandbox-cleanup.ts` | 沙箱临时目录、策略文件、Socket 文件及孤儿进程的可靠清理器 |

---

## 2. 跨平台沙箱能力矩阵

| 平台 | 默认 Provider | 文件系统隔离 | 网络控制 | 进程树终止 | 常见前置依赖 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Linux** | `linux.ts` (`bwrap`) | 只读根/系统挂载 + 仅可写目标 worktree/temp | `--unshare-net` + `LinuxInferenceBroker` 受控推理桥接 | PID/Mount namespace 随主进程退出清理 | `bwrap` 且内核启用非特权 user namespace |
| **Linux (容器/无 userns)** | `docker.ts` | Bind mount 精确挂载工作区 | `--network=none` 或受控回环网关 | `docker rm -f` | Docker daemon 可访问 |
| **macOS** | `macos.ts` (`sandbox-exec`) | Seatbelt 规则仅允许读取项目与写入指定临时目录 | Seatbelt 规则按 `network_policy` 放行/阻断外联 | 进程组信号终止 | macOS `sandbox-exec` + TCC 目录授权 |
| **Windows** | `windows.ts` (`windows_restricted`) | `sandbox-paths.ts` 严格拦截 `..` / UNC / NTFS Junction / 跨盘逃逸 | 结合 Worker `network_policy` 与代理环境变量控制 | Job Object (`KILL_ON_JOB_CLOSE`) 彻底回收子进程树 | Windows 10/11 / Server + Node.js |
| **Fallback** | `generic.ts` | 路径静态+真实路径校验 + 最小工作目录 | 依赖策略层与代理配置 | 进程组/子进程树超时终止 | 无额外 OS 依赖 |

---

## 3. 核心设计原理与安全不变量

### 3.1 `sandbox-paths.ts` 路径规范化与逃逸防御

跨平台路径漏洞是最容易出现高危越权的区域（大小写差异、符号链接、Windows `\\?\` 长路径前缀、NTFS Junction、POSIX 尾部斜杠差异）。`sandbox-paths.ts` 建立三道防线：

1. **统一规范化（`normalizePathForComparison`）**：统一处理大小写敏感性（Windows/macOS 大小写不敏感比较 vs Linux 大小写敏感）、路径分隔符与前缀。
2. **真实路径解析（`canonicalizeSandboxPaths`）**：对已存在路径执行 `fs.realpathSync`，对尚未创建的新文件向上回溯最近已存在祖先目录解析真实路径，阻断“先建指向 `/etc` 的 symlink 再写入子文件”的攻击手法。
3. **严格前缀包含检查（`containsPath`）**：杜绝 `/work/app` 误判包含 `/work/app-secret` 的字符串前缀 Bug；一旦校验失败即抛出带精确错误码的 `SandboxPathValidationError`。

### 3.2 Linux 断网沙箱与 `LinuxInferenceBroker`

当外部 Worker（如 `pi-worker`）运行在 `inference_mode: "kdk_backend"` 且启用 `bwrap --unshare-net` 时，沙箱内部没有外部网络栈，也无法直连宿主机其他端口。`linux-inference-broker.ts` 在沙箱外启动受控桥接点并仅暴露给该任务的沙箱实例，将推理请求安全转发到本机 `loopback-proxy.ts`，实现：
- Worker 进程 **完全无法外联公网或窃取内网服务**；
- 仍可无缝使用 KestrelDock 的多 Key 弹性模型池。

### 3.3 沙箱生命周期与泄露防护（`sandbox-cleanup.ts`）

任何任务无论正常结束、超时还是抛出未捕获异常，`finally` 路径均调用 `sandbox-cleanup.ts` 清理：
- 临时工作目录、Seatbelt `.sb` 策略文件、Unix Socket 端点；
- 残留子进程树（避免僵尸进程占满句柄或锁住 Windows 文件导致后续 `worktree` 删除失败）。

---

## 4. 高频 Bug 定位速查表

| 现象 / 报错 | 首查源码文件 | 排查方向 |
| :--- | :--- | :--- |
| Linux 下报 `tool_sandbox_unavailable` / `bwrap` 退出码非零 | `dispatcher/platforms/linux.ts`, `tool-readiness-prober.ts` | 验证宿主机 `bwrap --ro-bind / / true` 是否可用；容器环境中确认内核 `unprivileged_userns_clone` 或改用 `docker` 模式 |
| Linux 断网沙箱内 Worker 无法访问模型代理 | `dispatcher/platforms/linux-inference-broker.ts`, `dispatcher/backends/loopback-proxy.ts` | 检查 Broker socket 路径挂载权限、临时 Token 与超时配置 |
| macOS 下读取项目文件报 `Operation not permitted` | `dispatcher/platforms/macos.ts` | 检查生成的 Seatbelt `.sb` 规则是否遗漏只读依赖路径（如 Homebrew/Node 路径）或被 macOS TCC 拦截 |
| Windows 下报 `SandboxPathValidationError` | `dispatcher/platforms/sandbox-paths.ts`, `windows.ts` | 检查盘符大小写、短路径（`8.3`）、NTFS Junction 或符号链接是否指向工作区外 |
| Windows 任务结束后无法删除 worktree（`EBUSY`/`EPERM`） | `dispatcher/platforms/windows.ts`, `sandbox-cleanup.ts` | 检查子进程是否未正确归入 Job Object 导致文件句柄未释放 |
