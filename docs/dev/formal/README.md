# KestrelDock 核心并发状态机形式化规格（TLA+）

> 参考 [`cursor/plugins/pstack`](https://github.com/cursor/plugins/tree/main/pstack) 的 `create-formal-verification-skill` 与 `/statechart` 方法论，本目录针对 KestrelDock 中**单元测试难以穷举交错顺序、但一旦破坏代价极高**的两个核心并发状态机维护与真实源码严格对齐的 TLA+ 规格。

## 规格清单与源码对齐

| 规格文件 | 配置文件 | 覆盖源码 | 核心安全不变量 |
| :--- | :--- | :--- | :--- |
| [`WorkflowApprovalAndDeletion.tla`](./WorkflowApprovalAndDeletion.tla) | [`WorkflowApprovalAndDeletion.cfg`](./WorkflowApprovalAndDeletion.cfg) | `dispatcher/core/workflow-coordinator.ts`<br>`dispatcher/pro/workflow-platform-engine.ts`<br>`dispatcher/core/session-deletion-service.ts`<br>`dispatcher/core/chat-session-sync.ts` | • `NoOrphanActiveWorkflowOnDeletedSession`：会话删除后绝不存在仍在 `running`/`awaiting_approval` 的关联工作流<br>• `NoDeliveryWithoutGatePass`：工作流绝不会在质量门禁或人工审批未通过时交付<br>• `RedoResetsDownstream`：执行 `redo_stages` 返工时下游阶段必须同步重置，不能保留过期产物状态 |
| [`HubRolloutAndRollback.tla`](./HubRolloutAndRollback.tla) | [`HubRolloutAndRollback.cfg`](./HubRolloutAndRollback.cfg) | `dispatcher/core/deployment-core.ts`<br>`dispatcher/core/deployment-rollout.ts`<br>`dispatcher/core/dispatcher/fleet-deployment-service.ts`<br>`dispatcher/core/hub-self-update-verifier.ts` | • `HubNeverUpgradesBeforeNodesReady`：`scope: all` 托管升级必须等待全部目标节点升级成功，才允许升级 Hub<br>• `NoBrokenActivePointerWithoutRollback`：崩溃自检失败后 Watchdog 必须收敛回 `lastKnownGood` 版本<br>• `NoSplitBrainHubAheadOfFailedNode`：任一目标节点升级失败时，Hub 停留在旧版本不进入版本错配 |

## 本地运行 TLC 模型检测

如果本机已安装 Java 与 TLA+ 工具箱（`tla2tools.jar`）：

```bash
java -XX:+UseParallelGC -cp tla2tools.jar tlc2.TLC \
  -config docs/dev/formal/WorkflowApprovalAndDeletion.cfg \
  docs/dev/formal/WorkflowApprovalAndDeletion.tla

java -XX:+UseParallelGC -cp tla2tools.jar tlc2.TLC \
  -config docs/dev/formal/HubRolloutAndRollback.cfg \
  docs/dev/formal/HubRolloutAndRollback.tla
```

仓库内单元测试 [`tests/unit/p48-prompt-hygiene-and-formal-specs.test.ts`](../../../tests/unit/p48-prompt-hygiene-and-formal-specs.test.ts) 在无 Java 环境下也会静态校验规格结构、`@source:` 源码引用存在性及 `.cfg` 不变量注册一致性。
