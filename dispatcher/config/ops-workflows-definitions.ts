import type {
  WorkflowDefinitionRecord,
  WorkflowEdgeDefinitionRecord,
  WorkflowNodeDefinitionRecord,
} from '../core/workflow-platform-hook.js';

/**
 * P44 exclusive fleet-ops workflow definitions (W1–W5).
 *
 * These definitions are validated by `tests/unit/ops-workflow-templates.test.ts`
 * and published idempotently at `1.0.0` by the ops builtin-assets bootstrap.
 *
 * Conventions enforced here (and cross-checked by the test):
 * - `edges` mirrors `node.dependsOn` 1:1 (branch links carry `condition`
 *   `'true'`/`'false'`), so `effectiveEdges` and `getDependencies()` agree.
 * - Every `$node.<id>.*` reference in `inputMappings` / `conditionExpression` /
 *   `taskPrompt` targets a DIRECT dependency of the referencing node.
 * - All `worker_tool` stages bind no remote node target; ops deterministic
 *   tools execute through the local `tool_runner` on the control-plane node.
 * - EVERY node sets `localOnly: true` (engine pin): placement resolution,
 *   failover and dispatch are forced to the coordinator's local node even on
 *   multi-node fleets, so no ops stage can fan out to a remote node lacking
 *   local `opsRuntime`/filesystem context.
 */

type BranchDep = string | { id: string; condition: 'true' | 'false' };

type NodeSpec = {
  id: string;
  deps?: BranchDep[];
  node: Omit<WorkflowNodeDefinitionRecord, 'id' | 'dependsOn'>;
};

function buildGraph(specs: NodeSpec[]): {
  nodes: WorkflowNodeDefinitionRecord[];
  edges: WorkflowEdgeDefinitionRecord[];
} {
  const nodes: WorkflowNodeDefinitionRecord[] = [];
  const edges: WorkflowEdgeDefinitionRecord[] = [];
  for (const spec of specs) {
    const dependsOn: string[] = [];
    for (const dep of spec.deps ?? []) {
      const from = typeof dep === 'string' ? dep : dep.id;
      dependsOn.push(from);
      edges.push({ from, to: spec.id, ...(typeof dep === 'string' ? {} : { condition: dep.condition }) });
    }
    nodes.push({ id: spec.id, dependsOn, localOnly: true, ...spec.node });
  }
  return { nodes, edges };
}

function baseDefinition(input: {
  workflowId: string;
  name: string;
  description: string;
  tags: string[];
  inputSchema: WorkflowDefinitionRecord['inputSchema'];
  allowedTools: string[];
  specs: NodeSpec[];
}): WorkflowDefinitionRecord {
  const { nodes, edges } = buildGraph(input.specs);
  return {
    schemaVersion: 1,
    workflowId: input.workflowId,
    name: input.name,
    owner: 'kestreldock',
    description: input.description,
    tags: input.tags,
    inputSchema: input.inputSchema,
    outputSchema: { fields: {} },
    permissionRequirements: { maxTier: 'execute', allowedTools: input.allowedTools },
    compatibility: { minKdkVersion: '0.13.0' },
    // `fleet_portable` + `per_stage` + `roleReadinessPolicy: 'off'` is the
    // minimal schema-valid placement for these definitions: the schema has no
    // "local" scope and node ids are not knowable at definition time. With a
    // single eligible candidate (control-plane / test harness) every stage —
    // including all `worker_tool` stages — resolves to the local node, and the
    // coordinator executes it in-process (`isLocal === true`, no `target_node`
    // fan-out). `roleReadinessPolicy: 'off'` keeps deterministic stages free
    // of automatic worker-role readiness hard-requirements.
    placement: { scope: 'fleet_portable', strategy: 'per_stage', roleReadinessPolicy: 'off' },
    maxParallel: 4,
    failurePolicy: 'stop',
    nodes,
    edges,
  };
}

const READ_TIMEOUT_SECONDS = 120;
const RESTART_TIMEOUT_SECONDS = 180;
const LOCAL_ACTION_TIMEOUT_SECONDS = 600;
const ROLLOUT_TIMEOUT_SECONDS = 1800;

const W1_FLEET_PATROL = baseDefinition({
  workflowId: 'ops.fleet-patrol',
  name: 'Ops 全网巡检与异常分流',
  description:
    '定时全网巡检：采集机群快照，ops/operator 生成中文巡检摘要并归档；发现新离线托管节点或 Hub 不健康时，' +
    '依据快照 suggested_remediation 走策略评估 → 自动/人工审批修复分支，未选中分支以 skipped 结束。',
  tags: ['ops', 'p44', 'fleet', 'patrol'],
  inputSchema: { fields: {} },
  allowedTools: ['ops_fleet_snapshot', 'ops_policy_evaluate', 'ops_remediate'],
  specs: [
    {
      id: 'collect_snapshot',
      deps: [],
      node: {
        kind: 'worker_tool',
        description: '采集机群快照（Hub 权威视图）',
        toolName: 'ops_fleet_snapshot',
        toolArgs: { refresh: true },
        timeoutSeconds: READ_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'analyze_patrol',
      deps: ['collect_snapshot'],
      node: {
        kind: 'agent',
        description: '生成中文巡检摘要（异常/健康/建议处置）',
        roleId: 'ops/operator',
        maxTurns: 4,
        taskPrompt:
          '你是 KestrelDock 运维值班助手。基于机群快照 {{$node.collect_snapshot.stats}} 输出简明中文巡检摘要：' +
          '整体健康度、离线节点、版本漂移、建议处置。只陈述快照中的事实，不要编造。',
        inputMappings: { fleet_snapshot: '$node.collect_snapshot.stats' },
        timeoutSeconds: 600,
      },
    },
    {
      id: 'save_report',
      deps: ['analyze_patrol', 'collect_snapshot'],
      node: {
        kind: 'artifact',
        description: '归档巡检报告（主链永远执行）',
        artifactName: 'ops-patrol-report',
        inputMappings: {
          summary: '$node.analyze_patrol.summary',
          snapshot: '$node.collect_snapshot.stats',
        },
      },
    },
    {
      id: 'cond_has_critical',
      deps: ['collect_snapshot'],
      node: {
        kind: 'condition',
        description: '是否存在新离线托管节点或 Hub 不健康',
        conditionExpression:
          '$node.collect_snapshot.stats.counts.newly_offline_managed_count > 0 || $node.collect_snapshot.stats.hub_healthy == false',
      },
    },
    {
      id: 'rem_policy',
      deps: [{ id: 'cond_has_critical', condition: 'true' }, 'collect_snapshot'],
      node: {
        kind: 'worker_tool',
        description: '对快照建议修复动作做自治策略评估',
        toolName: 'ops_policy_evaluate',
        toolArgs: {},
        inputMappings: {
          action_kind: '$node.collect_snapshot.stats.suggested_remediation.action_kind',
          target_node_id: '$node.collect_snapshot.stats.suggested_remediation.target_node_id',
          params: '$node.collect_snapshot.stats.suggested_remediation.params',
        },
        timeoutSeconds: READ_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'cond_rem_noop',
      deps: ['rem_policy'],
      node: {
        kind: 'condition',
        description: '策略空决策或阻断 → 仅记录',
        conditionExpression:
          "$node.rem_policy.stats.empty == true || $node.rem_policy.stats.decision == 'blocked'",
      },
    },
    {
      id: 'cond_rem_auto',
      deps: ['rem_policy'],
      node: {
        kind: 'condition',
        description: '策略允许自动执行',
        conditionExpression:
          "$node.rem_policy.stats.decision == 'auto' && $node.rem_policy.stats.empty != true",
      },
    },
    {
      id: 'cond_rem_manual',
      deps: ['rem_policy'],
      node: {
        kind: 'condition',
        description: '策略要求人工审批',
        conditionExpression:
          "$node.rem_policy.stats.decision == 'require_approval' && $node.rem_policy.stats.empty != true",
      },
    },
    {
      id: 'rem_noop_report',
      deps: [{ id: 'cond_rem_noop', condition: 'true' }, 'rem_policy'],
      node: {
        kind: 'artifact',
        description: '记录无需修复/被阻断的决策',
        artifactName: 'ops-patrol-remediation-noop',
        inputMappings: {
          decision: '$node.rem_policy.stats.decision',
          reasons: '$node.rem_policy.stats.reasons',
        },
      },
    },
    {
      id: 'exec_rem_auto',
      deps: [{ id: 'cond_rem_auto', condition: 'true' }, 'collect_snapshot'],
      node: {
        kind: 'worker_tool',
        description: '自动执行修复动作',
        toolName: 'ops_remediate',
        toolArgs: { step_key: 'w1_remediate' },
        inputMappings: {
          action_kind: '$node.collect_snapshot.stats.suggested_remediation.action_kind',
          target_node_id: '$node.collect_snapshot.stats.suggested_remediation.target_node_id',
          params: '$node.collect_snapshot.stats.suggested_remediation.params',
        },
        timeoutSeconds: RESTART_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'rem_auto_report',
      deps: ['exec_rem_auto'],
      node: {
        kind: 'artifact',
        description: '归档自动修复结果',
        artifactName: 'ops-patrol-remediation',
        inputMappings: {
          result: '$node.exec_rem_auto.stats.result',
          verification: '$node.exec_rem_auto.stats.verification',
          summary: '$node.exec_rem_auto.summary',
        },
      },
    },
    {
      id: 'rem_human_gate',
      deps: [{ id: 'cond_rem_manual', condition: 'true' }, 'analyze_patrol', 'rem_policy', 'collect_snapshot'],
      node: {
        kind: 'approval',
        description: '人工审批修复动作（附巡检诊断与策略理由）',
        approverPolicy: 'ops_autonomy_review',
        inputMappings: {
          reasons: '$node.rem_policy.stats.reasons',
          diagnosis: '$node.analyze_patrol.summary',
          target_node_id: '$node.collect_snapshot.stats.suggested_remediation.target_node_id',
        },
      },
    },
    {
      id: 'exec_rem_manual',
      deps: ['rem_human_gate', 'collect_snapshot'],
      node: {
        kind: 'worker_tool',
        description: '审批后执行修复动作',
        toolName: 'ops_remediate',
        toolArgs: { step_key: 'w1_remediate', approval_node_id: 'rem_human_gate' },
        inputMappings: {
          action_kind: '$node.collect_snapshot.stats.suggested_remediation.action_kind',
          target_node_id: '$node.collect_snapshot.stats.suggested_remediation.target_node_id',
          params: '$node.collect_snapshot.stats.suggested_remediation.params',
        },
        timeoutSeconds: RESTART_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'rem_manual_report',
      deps: ['exec_rem_manual'],
      node: {
        kind: 'artifact',
        description: '归档人工审批修复结果',
        artifactName: 'ops-patrol-remediation',
        inputMappings: {
          result: '$node.exec_rem_manual.stats.result',
          verification: '$node.exec_rem_manual.stats.verification',
          summary: '$node.exec_rem_manual.summary',
        },
      },
    },
  ],
});

const W2_HUB_GUARDIAN = baseDefinition({
  workflowId: 'ops.hub-guardian',
  name: 'Ops Hub 控制平面与升级缓存守护',
  description:
    '并行审计 Hub 升级缓存与机群快照，按 (hub_healthy, cache_healthy) 三分支分流：健康→仅记录；' +
    '缓存损坏→缓存预热策略评估后自动/审批执行；Hub 不健康→服务重启审批链。分支互不汇合，未选中分支 skipped。',
  tags: ['ops', 'p44', 'hub', 'guardian'],
  inputSchema: { fields: {} },
  allowedTools: ['ops_hub_cache_audit', 'ops_fleet_snapshot', 'ops_policy_evaluate', 'ops_remediate'],
  specs: [
    {
      id: 'cache_audit',
      deps: [],
      node: {
        kind: 'worker_tool',
        description: '审计 Hub 升级缓存',
        toolName: 'ops_hub_cache_audit',
        toolArgs: {},
        timeoutSeconds: READ_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'hub_probe',
      deps: [],
      node: {
        kind: 'worker_tool',
        description: '采集机群快照（含 Hub 健康）',
        toolName: 'ops_fleet_snapshot',
        toolArgs: { refresh: true },
        timeoutSeconds: READ_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'cond_ok',
      deps: ['cache_audit', 'hub_probe'],
      node: {
        kind: 'condition',
        description: 'Hub 健康且缓存健康',
        conditionExpression:
          '$node.hub_probe.stats.hub_healthy == true && $node.cache_audit.stats.cache_healthy == true',
      },
    },
    {
      id: 'cond_cache_repair',
      deps: ['cache_audit', 'hub_probe'],
      node: {
        kind: 'condition',
        description: 'Hub 健康但缓存不健康 → 尝试预热修复',
        conditionExpression:
          '$node.hub_probe.stats.hub_healthy == true && $node.cache_audit.stats.cache_healthy == false',
      },
    },
    {
      id: 'cond_service_issue',
      deps: ['cache_audit', 'hub_probe'],
      node: {
        kind: 'condition',
        description: 'Hub 不健康 → 服务重启链',
        conditionExpression: '$node.hub_probe.stats.hub_healthy == false',
      },
    },
    {
      id: 'ok_report',
      deps: [{ id: 'cond_ok', condition: 'true' }, 'hub_probe', 'cache_audit'],
      node: {
        kind: 'artifact',
        description: '记录健康检查结果',
        artifactName: 'ops-hub-guardian-report',
        inputMappings: {
          summary: '$node.hub_probe.summary',
          cache_detail: '$node.cache_audit.stats.summary_detail',
        },
      },
    },
    {
      id: 'warm_policy',
      deps: [{ id: 'cond_cache_repair', condition: 'true' }],
      node: {
        kind: 'worker_tool',
        description: '缓存预热动作策略评估',
        toolName: 'ops_policy_evaluate',
        toolArgs: { action_kind: 'hub_cache_warm' },
        timeoutSeconds: READ_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'cond_warm_auto',
      deps: ['warm_policy'],
      node: {
        kind: 'condition',
        description: '预热允许自动执行',
        conditionExpression:
          "$node.warm_policy.stats.decision == 'auto' && $node.warm_policy.stats.empty != true",
      },
    },
    {
      id: 'cond_warm_manual',
      deps: ['warm_policy'],
      node: {
        kind: 'condition',
        description: '预热要求人工审批',
        conditionExpression:
          "$node.warm_policy.stats.decision == 'require_approval' && $node.warm_policy.stats.empty != true",
      },
    },
    {
      id: 'warm_auto',
      deps: [{ id: 'cond_warm_auto', condition: 'true' }],
      node: {
        kind: 'worker_tool',
        description: '自动执行缓存预热',
        toolName: 'ops_remediate',
        toolArgs: { action_kind: 'hub_cache_warm', step_key: 'w2_warm_auto' },
        timeoutSeconds: LOCAL_ACTION_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'warm_auto_report',
      deps: ['warm_auto'],
      node: {
        kind: 'artifact',
        description: '归档自动预热结果',
        artifactName: 'ops-hub-guardian-report',
        inputMappings: {
          result: '$node.warm_auto.stats.result',
          verification: '$node.warm_auto.stats.verification',
        },
      },
    },
    {
      id: 'warm_approval',
      deps: [{ id: 'cond_warm_manual', condition: 'true' }, 'warm_policy'],
      node: {
        kind: 'approval',
        description: '人工审批缓存预热（附策略理由）',
        approverPolicy: 'ops_autonomy_review',
        inputMappings: { reasons: '$node.warm_policy.stats.reasons' },
      },
    },
    {
      id: 'warm_manual',
      deps: ['warm_approval'],
      node: {
        kind: 'worker_tool',
        description: '审批后执行缓存预热',
        toolName: 'ops_remediate',
        toolArgs: { action_kind: 'hub_cache_warm', step_key: 'w2_warm_manual', approval_node_id: 'warm_approval' },
        timeoutSeconds: LOCAL_ACTION_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'warm_manual_report',
      deps: ['warm_manual'],
      node: {
        kind: 'artifact',
        description: '归档审批预热结果',
        artifactName: 'ops-hub-guardian-report',
        inputMappings: {
          result: '$node.warm_manual.stats.result',
          verification: '$node.warm_manual.stats.verification',
        },
      },
    },
    {
      id: 'restart_hub_policy',
      deps: [{ id: 'cond_service_issue', condition: 'true' }],
      node: {
        kind: 'worker_tool',
        description: 'Hub 服务重启动作策略评估',
        toolName: 'ops_policy_evaluate',
        toolArgs: { action_kind: 'hub_service_restart' },
        timeoutSeconds: READ_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'restart_hub_approval',
      deps: ['restart_hub_policy', 'hub_probe'],
      node: {
        kind: 'approval',
        description: '人工审批 Hub 服务重启（附策略理由与 Hub 健康状态）',
        approverPolicy: 'ops_autonomy_review',
        inputMappings: {
          reasons: '$node.restart_hub_policy.stats.reasons',
          hub_healthy: '$node.hub_probe.stats.hub_healthy',
        },
      },
    },
    {
      id: 'restart_hub_exec',
      deps: ['restart_hub_approval'],
      node: {
        kind: 'worker_tool',
        description: '审批后重启 Hub 服务单元',
        toolName: 'ops_remediate',
        toolArgs: {
          action_kind: 'hub_service_restart',
          step_key: 'w2_restart_hub',
          approval_node_id: 'restart_hub_approval',
          params: { service: 'kdk-serve.service' },
        },
        timeoutSeconds: LOCAL_ACTION_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'restart_hub_report',
      deps: ['restart_hub_exec'],
      node: {
        kind: 'artifact',
        description: '归档 Hub 服务重启结果',
        artifactName: 'ops-hub-guardian-report',
        inputMappings: {
          result: '$node.restart_hub_exec.stats.result',
          verification: '$node.restart_hub_exec.stats.verification',
        },
      },
    },
  ],
});

const W3_NODE_REMEDIATE = baseDefinition({
  workflowId: 'ops.node-remediate',
  name: 'Ops 单节点诊断与受控修复',
  description:
    '100% 确定性（零 LLM）：对目标节点做诊断 → 规则建议动作 → 自治策略评估，按 auto / require_approval / blocked ' +
    '三分支分别自动执行、人工审批执行或仅记录。diagnose_only 模式零副作用。执行目标恒定绑定 $input.node_id。',
  tags: ['ops', 'p44', 'remediation'],
  inputSchema: {
    fields: {
      node_id: { type: 'string', required: true, description: '目标节点 ID（执行目标恒定绑定此输入）' },
      symptom: { type: 'string', required: false, default: '', description: '可选症状描述' },
      requested_action: {
        type: 'string',
        required: false,
        default: 'auto_suggest',
        description: 'auto_suggest | diagnose_only | restart_managed_node_service',
      },
    },
  },
  allowedTools: ['ops_node_diagnostics', 'ops_suggest_action', 'ops_policy_evaluate', 'ops_remediate'],
  specs: [
    {
      id: 'diag',
      deps: [],
      node: {
        kind: 'worker_tool',
        description: '目标节点诊断（在线状态/托管标记/探针失败计数）',
        toolName: 'ops_node_diagnostics',
        toolArgs: {},
        inputMappings: { node_id: '$input.node_id' },
        timeoutSeconds: READ_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'suggest_action',
      deps: ['diag'],
      node: {
        kind: 'worker_tool',
        description: '规则化动作建议（diagnose_only → none）',
        toolName: 'ops_suggest_action',
        toolArgs: {},
        inputMappings: {
          requested_action: '$input.requested_action',
          node_id: '$input.node_id',
          online: '$node.diag.stats.online',
          managed: '$node.diag.stats.managed',
          purpose: '$node.diag.stats.purpose',
          deploy_enabled: '$node.diag.stats.deploy_enabled',
          offline_seconds: '$node.diag.stats.offline_seconds',
          consecutive_probe_failures: '$node.diag.stats.consecutive_probe_failures',
        },
        timeoutSeconds: READ_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'policy_gate',
      deps: ['suggest_action'],
      node: {
        kind: 'worker_tool',
        description: '动作自治策略评估（auto/require_approval/blocked）',
        toolName: 'ops_policy_evaluate',
        toolArgs: {},
        inputMappings: {
          action_kind: '$node.suggest_action.stats.action_kind',
          target_node_id: '$input.node_id',
          params: '$node.suggest_action.stats.params',
        },
        timeoutSeconds: READ_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'cond_noop',
      deps: ['policy_gate'],
      node: {
        kind: 'condition',
        description: '空动作或策略阻断 → 仅记录',
        conditionExpression:
          "$node.policy_gate.stats.empty == true || $node.policy_gate.stats.decision == 'blocked'",
      },
    },
    {
      id: 'cond_auto',
      deps: ['policy_gate'],
      node: {
        kind: 'condition',
        description: '策略允许自动执行',
        conditionExpression:
          "$node.policy_gate.stats.decision == 'auto' && $node.policy_gate.stats.empty != true",
      },
    },
    {
      id: 'cond_manual',
      deps: ['policy_gate'],
      node: {
        kind: 'condition',
        description: '策略要求人工审批',
        conditionExpression:
          "$node.policy_gate.stats.decision == 'require_approval' && $node.policy_gate.stats.empty != true",
      },
    },
    {
      id: 'report_noop',
      deps: [{ id: 'cond_noop', condition: 'true' }, 'policy_gate'],
      node: {
        kind: 'artifact',
        description: '归档无操作/阻断决策',
        artifactName: 'ops-remediate-report',
        inputMappings: {
          decision: '$node.policy_gate.stats.decision',
          reasons: '$node.policy_gate.stats.reasons',
        },
      },
    },
    {
      id: 'exec_auto',
      deps: [{ id: 'cond_auto', condition: 'true' }, 'suggest_action'],
      node: {
        kind: 'worker_tool',
        description: '自动执行修复动作',
        toolName: 'ops_remediate',
        toolArgs: { step_key: 'w3_remediate' },
        inputMappings: {
          target_node_id: '$input.node_id',
          action_kind: '$node.suggest_action.stats.action_kind',
          params: '$node.suggest_action.stats.params',
        },
        timeoutSeconds: RESTART_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'report_auto',
      deps: ['exec_auto'],
      node: {
        kind: 'artifact',
        description: '归档自动修复结果',
        artifactName: 'ops-remediate-report',
        inputMappings: {
          result: '$node.exec_auto.stats.result',
          verification: '$node.exec_auto.stats.verification',
          summary: '$node.exec_auto.summary',
        },
      },
    },
    {
      id: 'human_gate',
      deps: [{ id: 'cond_manual', condition: 'true' }, 'suggest_action', 'policy_gate'],
      node: {
        kind: 'approval',
        description: '人工审批修复动作（附动作/参数/策略理由）',
        approverPolicy: 'ops_autonomy_review',
        inputMappings: {
          action_kind: '$node.suggest_action.stats.action_kind',
          target_node_id: '$input.node_id',
          params: '$node.suggest_action.stats.params',
          reasons: '$node.policy_gate.stats.reasons',
        },
      },
    },
    {
      id: 'exec_manual',
      deps: ['human_gate', 'suggest_action'],
      node: {
        kind: 'worker_tool',
        description: '审批后执行修复动作',
        toolName: 'ops_remediate',
        toolArgs: { step_key: 'w3_remediate', approval_node_id: 'human_gate' },
        inputMappings: {
          target_node_id: '$input.node_id',
          action_kind: '$node.suggest_action.stats.action_kind',
          params: '$node.suggest_action.stats.params',
        },
        timeoutSeconds: RESTART_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'report_manual',
      deps: ['exec_manual'],
      node: {
        kind: 'artifact',
        description: '归档人工审批修复结果',
        artifactName: 'ops-remediate-report',
        inputMappings: {
          result: '$node.exec_manual.stats.result',
          verification: '$node.exec_manual.stats.verification',
          summary: '$node.exec_manual.summary',
        },
      },
    },
  ],
});

const W4_RELEASE_ROLLOUT = baseDefinition({
  workflowId: 'ops.release-rollout-supervisor',
  name: 'Ops 版本漂移治理与金丝雀升级监督',
  description:
    '发布升级监督：干跑生成金丝雀计划 → release_manager 审批 → 执行金丝雀 → 验证后按 promote_remaining ' +
    "'manual'（二次审批）或 'after_canary'（凭首轮审批自动推进剩余节点）分流；" +
    '计划为空、金丝雀失败各有终态报告分支；金丝雀后无剩余节点亦干净收尾。',
  tags: ['ops', 'p44', 'release'],
  inputSchema: {
    fields: {
      target_tag: { type: 'string', required: false, default: '', description: '目标版本 tag；空字符串 = 最新 release' },
      target_nodes: { type: 'array', required: false, default: [], description: '目标节点 ID 列表；空数组 = 全部 eligible 节点' },
      promote_remaining: {
        type: 'string',
        required: false,
        default: 'manual',
        description: 'manual | after_canary',
      },
    },
  },
  allowedTools: ['ops_release_dry_run', 'ops_remediate'],
  specs: [
    {
      id: 'dry_plan',
      deps: [],
      node: {
        kind: 'worker_tool',
        description: '生成金丝雀升级干跑计划（phase1/remaining 参数预组装）',
        toolName: 'ops_release_dry_run',
        toolArgs: {},
        inputMappings: {
          target_tag: '$input.target_tag',
          target_nodes: '$input.target_nodes',
          promote_remaining: '$input.promote_remaining',
        },
        timeoutSeconds: READ_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'cond_plan_ok',
      deps: ['dry_plan'],
      node: {
        kind: 'condition',
        description: '计划可执行且至少一个 eligible 节点',
        conditionExpression:
          '$node.dry_plan.stats.plan_ok == true && $node.dry_plan.stats.eligible_count >= 1',
      },
    },
    {
      id: 'plan_empty_report',
      deps: [{ id: 'cond_plan_ok', condition: 'false' }, 'dry_plan'],
      node: {
        kind: 'artifact',
        description: '终态：计划为空/不可执行',
        artifactName: 'ops-release-rollout-report',
        inputMappings: {
          plan_summary: '$node.dry_plan.stats.plan_summary',
          skipped_summary: '$node.dry_plan.stats.skipped_summary',
        },
      },
    },
    {
      id: 'approve_phase1',
      deps: [{ id: 'cond_plan_ok', condition: 'true' }, 'dry_plan'],
      node: {
        kind: 'approval',
        description: 'release_manager 审批金丝雀计划（含推进模式）',
        approverPolicy: 'release_manager',
        inputMappings: {
          plan_summary: '$node.dry_plan.stats.plan_summary',
          canary_node_id: '$node.dry_plan.stats.canary_node_id',
          remaining_nodes_preview: '$node.dry_plan.stats.remaining_node_ids',
          target_nodes: '$node.dry_plan.stats.phase1_approval_target_nodes',
          promote_remaining: '$input.promote_remaining',
        },
      },
    },
    {
      id: 'exec_phase1',
      deps: ['approve_phase1', 'dry_plan'],
      node: {
        kind: 'worker_tool',
        description: '执行金丝雀升级（phase1，scope=all 计划）',
        toolName: 'ops_remediate',
        toolArgs: { action_kind: 'release_rollout', step_key: 'w4_phase1', approval_node_id: 'approve_phase1' },
        inputMappings: { params: '$node.dry_plan.stats.phase1_release_params' },
        timeoutSeconds: ROLLOUT_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'cond_canary_ok',
      deps: ['exec_phase1'],
      node: {
        kind: 'condition',
        description: '金丝雀升级验证通过',
        conditionExpression: '$node.exec_phase1.stats.verified == true',
      },
    },
    {
      id: 'canary_fail_report',
      deps: [{ id: 'cond_canary_ok', condition: 'false' }, 'exec_phase1'],
      node: {
        kind: 'artifact',
        description: '终态：金丝雀验证失败',
        artifactName: 'ops-release-rollout-report',
        inputMappings: {
          verification: '$node.exec_phase1.stats.verification',
          summary: '$node.exec_phase1.summary',
        },
      },
    },
    {
      id: 'cond_manual_promote',
      deps: [{ id: 'cond_canary_ok', condition: 'true' }, 'dry_plan'],
      node: {
        kind: 'condition',
        description: 'manual 模式且仍有剩余节点：剩余节点需二次审批',
        conditionExpression:
          "$input.promote_remaining != 'after_canary' && $node.dry_plan.stats.remaining_count > 0",
      },
    },
    {
      id: 'cond_after_canary_promote',
      deps: [{ id: 'cond_canary_ok', condition: 'true' }, 'dry_plan'],
      node: {
        kind: 'condition',
        description: 'after_canary 模式且仍有剩余节点：凭首轮审批自动推进',
        conditionExpression:
          "$input.promote_remaining == 'after_canary' && $node.dry_plan.stats.remaining_count > 0",
      },
    },
    {
      id: 'cond_no_remaining',
      deps: [{ id: 'cond_canary_ok', condition: 'true' }, 'dry_plan'],
      node: {
        kind: 'condition',
        description: '金丝雀后无剩余节点 → 干净收尾',
        conditionExpression: '$node.dry_plan.stats.remaining_count == 0',
      },
    },
    {
      id: 'no_remaining_report',
      deps: [{ id: 'cond_no_remaining', condition: 'true' }, 'dry_plan', 'exec_phase1'],
      node: {
        kind: 'artifact',
        description: '终态：金丝雀升级完成且无剩余节点',
        artifactName: 'ops-release-rollout-report',
        inputMappings: {
          plan_summary: '$node.dry_plan.stats.plan_summary',
          verification: '$node.exec_phase1.stats.verification',
        },
      },
    },
    {
      id: 'approve_remaining',
      deps: [{ id: 'cond_manual_promote', condition: 'true' }, 'dry_plan'],
      node: {
        kind: 'approval',
        description: 'release_manager 二次审批剩余节点推进',
        approverPolicy: 'release_manager',
        inputMappings: {
          target_nodes: '$node.dry_plan.stats.remaining_node_ids',
          remaining_node_ids: '$node.dry_plan.stats.remaining_node_ids',
          target_tag: '$node.dry_plan.stats.target_tag_resolved',
        },
      },
    },
    {
      id: 'exec_remaining',
      deps: ['approve_remaining', 'dry_plan'],
      node: {
        kind: 'worker_tool',
        description: '执行剩余节点升级（manual 链）',
        toolName: 'ops_remediate',
        toolArgs: { action_kind: 'release_rollout', step_key: 'w4_remaining_manual', approval_node_id: 'approve_remaining' },
        inputMappings: { params: '$node.dry_plan.stats.remaining_release_params' },
        timeoutSeconds: ROLLOUT_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'report_manual',
      deps: ['exec_remaining'],
      node: {
        kind: 'artifact',
        description: '归档 manual 推进结果',
        artifactName: 'ops-release-rollout-report',
        inputMappings: {
          result: '$node.exec_remaining.stats.result',
          verification: '$node.exec_remaining.stats.verification',
        },
      },
    },
    {
      id: 'exec_remaining_auto',
      deps: [{ id: 'cond_after_canary_promote', condition: 'true' }, 'dry_plan'],
      node: {
        kind: 'worker_tool',
        description: '执行剩余节点升级（after_canary 自动链）',
        toolName: 'ops_remediate',
        toolArgs: { action_kind: 'release_rollout', step_key: 'w4_remaining_auto', approval_node_id: 'approve_phase1' },
        inputMappings: { params: '$node.dry_plan.stats.remaining_release_params' },
        timeoutSeconds: ROLLOUT_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'report_auto',
      deps: ['exec_remaining_auto'],
      node: {
        kind: 'artifact',
        description: '归档 after_canary 自动推进结果',
        artifactName: 'ops-release-rollout-report',
        inputMappings: {
          result: '$node.exec_remaining_auto.stats.result',
          verification: '$node.exec_remaining_auto.stats.verification',
        },
      },
    },
  ],
});

const W5_SYSTEM_HYGIENE = baseDefinition({
  workflowId: 'ops.system-hygiene',
  name: 'Ops 每日系统隔离清理',
  description:
    '本地文件系统隔离维护：plan_clean 生成临时目录/留存隔离两份计划，temp 与 retention 两棵独立分支树各自做策略评估 ' +
    '→ 自动执行 / 人工审批 / 仅记录，互不汇合；未选中分支 skipped。两树均仅依赖永不跳过的 plan_clean。',
  tags: ['ops', 'p44', 'hygiene'],
  inputSchema: { fields: {} },
  allowedTools: ['ops_hygiene_plan', 'ops_policy_evaluate', 'ops_remediate'],
  specs: [
    {
      id: 'plan_clean',
      deps: [],
      node: {
        kind: 'worker_tool',
        description: '生成本地隔离清理计划（temp + retention）',
        toolName: 'ops_hygiene_plan',
        toolArgs: {},
        timeoutSeconds: LOCAL_ACTION_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'temp_policy',
      deps: ['plan_clean'],
      node: {
        kind: 'worker_tool',
        description: '临时目录清理策略评估',
        toolName: 'ops_policy_evaluate',
        toolArgs: { action_kind: 'hygiene_temp_cleanup' },
        inputMappings: { preview: '$node.plan_clean.stats.temp_preview' },
        timeoutSeconds: READ_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'cond_temp_noop',
      deps: ['temp_policy'],
      node: {
        kind: 'condition',
        description: 'temp：空或阻断 → 仅记录',
        conditionExpression:
          "$node.temp_policy.stats.empty == true || $node.temp_policy.stats.decision == 'blocked'",
      },
    },
    {
      id: 'cond_temp_auto',
      deps: ['temp_policy'],
      node: {
        kind: 'condition',
        description: 'temp：允许自动执行',
        conditionExpression:
          "$node.temp_policy.stats.decision == 'auto' && $node.temp_policy.stats.empty != true",
      },
    },
    {
      id: 'cond_temp_manual',
      deps: ['temp_policy'],
      node: {
        kind: 'condition',
        description: 'temp：要求人工审批',
        conditionExpression:
          "$node.temp_policy.stats.decision == 'require_approval' && $node.temp_policy.stats.empty != true",
      },
    },
    {
      id: 'temp_noop_report',
      deps: [{ id: 'cond_temp_noop', condition: 'true' }, 'temp_policy'],
      node: {
        kind: 'artifact',
        description: 'temp：归档无操作决策',
        artifactName: 'ops-hygiene-report',
        inputMappings: {
          decision: '$node.temp_policy.stats.decision',
          reasons: '$node.temp_policy.stats.reasons',
        },
      },
    },
    {
      id: 'exec_temp_auto',
      deps: [{ id: 'cond_temp_auto', condition: 'true' }, 'plan_clean'],
      node: {
        kind: 'worker_tool',
        description: 'temp：自动执行隔离清理',
        toolName: 'ops_remediate',
        toolArgs: { action_kind: 'hygiene_temp_cleanup', step_key: 'w5_temp' },
        inputMappings: { params: '$node.plan_clean.stats.temp_apply_params' },
        timeoutSeconds: LOCAL_ACTION_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'temp_auto_report',
      deps: ['exec_temp_auto'],
      node: {
        kind: 'artifact',
        description: 'temp：归档自动执行结果',
        artifactName: 'ops-hygiene-report',
        inputMappings: {
          result: '$node.exec_temp_auto.stats.result',
          verification: '$node.exec_temp_auto.stats.verification',
        },
      },
    },
    {
      id: 'temp_human_gate',
      deps: [{ id: 'cond_temp_manual', condition: 'true' }, 'temp_policy', 'plan_clean'],
      node: {
        kind: 'approval',
        description: 'temp：人工审批清理（附策略理由与预览）',
        approverPolicy: 'ops_autonomy_review',
        inputMappings: {
          reasons: '$node.temp_policy.stats.reasons',
          preview: '$node.plan_clean.stats.temp_preview',
        },
      },
    },
    {
      id: 'exec_temp_manual',
      deps: ['temp_human_gate', 'plan_clean'],
      node: {
        kind: 'worker_tool',
        description: 'temp：审批后执行隔离清理',
        toolName: 'ops_remediate',
        toolArgs: { action_kind: 'hygiene_temp_cleanup', step_key: 'w5_temp', approval_node_id: 'temp_human_gate' },
        inputMappings: { params: '$node.plan_clean.stats.temp_apply_params' },
        timeoutSeconds: LOCAL_ACTION_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'temp_manual_report',
      deps: ['exec_temp_manual'],
      node: {
        kind: 'artifact',
        description: 'temp：归档审批执行结果',
        artifactName: 'ops-hygiene-report',
        inputMappings: {
          result: '$node.exec_temp_manual.stats.result',
          verification: '$node.exec_temp_manual.stats.verification',
        },
      },
    },
    {
      id: 'ret_policy',
      deps: ['plan_clean'],
      node: {
        kind: 'worker_tool',
        description: '留存隔离策略评估',
        toolName: 'ops_policy_evaluate',
        toolArgs: { action_kind: 'retention_quarantine_apply' },
        inputMappings: { preview: '$node.plan_clean.stats.retention_preview' },
        timeoutSeconds: READ_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'cond_ret_noop',
      deps: ['ret_policy'],
      node: {
        kind: 'condition',
        description: 'retention：空或阻断 → 仅记录',
        conditionExpression:
          "$node.ret_policy.stats.empty == true || $node.ret_policy.stats.decision == 'blocked'",
      },
    },
    {
      id: 'cond_ret_auto',
      deps: ['ret_policy'],
      node: {
        kind: 'condition',
        description: 'retention：允许自动执行',
        conditionExpression:
          "$node.ret_policy.stats.decision == 'auto' && $node.ret_policy.stats.empty != true",
      },
    },
    {
      id: 'cond_ret_manual',
      deps: ['ret_policy'],
      node: {
        kind: 'condition',
        description: 'retention：要求人工审批',
        conditionExpression:
          "$node.ret_policy.stats.decision == 'require_approval' && $node.ret_policy.stats.empty != true",
      },
    },
    {
      id: 'ret_noop_report',
      deps: [{ id: 'cond_ret_noop', condition: 'true' }, 'ret_policy'],
      node: {
        kind: 'artifact',
        description: 'retention：归档无操作决策',
        artifactName: 'ops-hygiene-retention-noop',
        inputMappings: {
          decision: '$node.ret_policy.stats.decision',
          reasons: '$node.ret_policy.stats.reasons',
        },
      },
    },
    {
      id: 'exec_ret_auto',
      deps: [{ id: 'cond_ret_auto', condition: 'true' }, 'plan_clean'],
      node: {
        kind: 'worker_tool',
        description: 'retention：自动执行隔离',
        toolName: 'ops_remediate',
        toolArgs: { action_kind: 'retention_quarantine_apply', step_key: 'w5_retention' },
        inputMappings: { params: '$node.plan_clean.stats.retention_apply_params' },
        timeoutSeconds: LOCAL_ACTION_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'ret_auto_report',
      deps: ['exec_ret_auto'],
      node: {
        kind: 'artifact',
        description: 'retention：归档自动执行结果',
        artifactName: 'ops-hygiene-retention-report',
        inputMappings: {
          result: '$node.exec_ret_auto.stats.result',
          verification: '$node.exec_ret_auto.stats.verification',
        },
      },
    },
    {
      id: 'ret_human_gate',
      deps: [{ id: 'cond_ret_manual', condition: 'true' }, 'ret_policy', 'plan_clean'],
      node: {
        kind: 'approval',
        description: 'retention：人工审批隔离（附策略理由与预览）',
        approverPolicy: 'ops_autonomy_review',
        inputMappings: {
          reasons: '$node.ret_policy.stats.reasons',
          preview: '$node.plan_clean.stats.retention_preview',
        },
      },
    },
    {
      id: 'exec_ret_manual',
      deps: ['ret_human_gate', 'plan_clean'],
      node: {
        kind: 'worker_tool',
        description: 'retention：审批后执行隔离',
        toolName: 'ops_remediate',
        toolArgs: { action_kind: 'retention_quarantine_apply', step_key: 'w5_retention', approval_node_id: 'ret_human_gate' },
        inputMappings: { params: '$node.plan_clean.stats.retention_apply_params' },
        timeoutSeconds: LOCAL_ACTION_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'ret_manual_report',
      deps: ['exec_ret_manual'],
      node: {
        kind: 'artifact',
        description: 'retention：归档审批执行结果',
        artifactName: 'ops-hygiene-retention-report',
        inputMappings: {
          result: '$node.exec_ret_manual.stats.result',
          verification: '$node.exec_ret_manual.stats.verification',
        },
      },
    },
  ],
});

const W6_HOST_CHANGE = baseDefinition({
  workflowId: 'ops.host-change',
  name: 'Ops 节点系统配置受控变更（零模型）',
  description:
    '面向任意节点的受控 OS/服务配置变更（如 hy2、nginx、systemd）：100% 零模型确定性执行，无 LLM 后端的 VPS 节点也能稳定运行。' +
    '流程：只读探查现状 → 人工审批门禁（展示现状、变更命令、校验与回滚命令） → 批准后经 agent 或 ops_ssh 执行并健康校验 → 归档报告。',
  tags: ['ops', 'p44', 'p58', 'host', 'system-change'],
  inputSchema: {
    fields: {
      target_node: { type: 'string', required: true, description: '目标节点 ID（如 tokyo-vps）或 local' },
      channel: { type: 'string', required: false, default: 'auto', description: '执行通道：agent | ssh | auto（默认 auto）' },
      reason: { type: 'string', required: true, description: '变更原因（写入审计日志）' },
      inspect_command: {
        type: 'string',
        required: false,
        default: 'id && uname -a && sudo -n -l 2>/dev/null || true',
        description: '审批前只读探查命令（禁止写操作）',
      },
      apply_command: { type: 'string', required: true, description: '批准后执行的变更命令（须先备份原配置）' },
      verify_command: { type: 'string', required: false, default: '', description: '变更后只读健康校验命令（可选）' },
      rollback_command: { type: 'string', required: false, default: '', description: '回滚参考命令（审批页展示并归档）' },
    },
  },
  allowedTools: ['ops_host_shell'],
  specs: [
    {
      id: 'inspect_host',
      deps: [],
      node: {
        kind: 'worker_tool',
        description: '零模型只读探查目标节点现状与权限',
        toolName: 'ops_host_shell',
        toolArgs: { mode: 'inspect' },
        inputMappings: {
          target_node: '$input.target_node',
          channel: '$input.channel',
          command: '$input.inspect_command',
          reason: '$input.reason',
        },
        timeoutSeconds: READ_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'approve_change',
      deps: ['inspect_host'],
      node: {
        kind: 'approval',
        description: '人工审批系统级变更（核对探查现状、执行通道、变更命令与回滚方案）',
        approverPolicy: 'ops_host_change_review',
        inputMappings: {
          target_node: '$input.target_node',
          channel: '$input.channel',
          reason: '$input.reason',
          apply_command: '$input.apply_command',
          verify_command: '$input.verify_command',
          rollback_command: '$input.rollback_command',
          inspect_channel: '$node.inspect_host.stats.channel',
          inspect_exit_code: '$node.inspect_host.stats.exit_code',
          inspect_stdout: '$node.inspect_host.stats.stdout',
        },
      },
    },
    {
      id: 'apply_change',
      deps: ['approve_change'],
      node: {
        kind: 'worker_tool',
        description: '审批后执行系统变更并运行后置校验（支持 agent / ops_ssh）',
        toolName: 'ops_host_shell',
        toolArgs: { mode: 'apply', approval_node_id: 'approve_change' },
        inputMappings: {
          target_node: '$input.target_node',
          channel: '$input.channel',
          command: '$input.apply_command',
          verify_command: '$input.verify_command',
          reason: '$input.reason',
        },
        timeoutSeconds: RESTART_TIMEOUT_SECONDS,
      },
    },
    {
      id: 'save_report',
      deps: ['inspect_host', 'apply_change'],
      node: {
        kind: 'artifact',
        description: '归档节点系统变更报告（含探查现状、变更输出、校验与回滚命令）',
        artifactName: 'ops-host-change-report',
        inputMappings: {
          target_node: '$input.target_node',
          reason: '$input.reason',
          rollback_command: '$input.rollback_command',
          inspect_stdout: '$node.inspect_host.stats.stdout',
          apply_stdout: '$node.apply_change.stats.stdout',
          apply_exit_code: '$node.apply_change.stats.exit_code',
          verified: '$node.apply_change.stats.verified',
          summary: '$node.apply_change.summary',
        },
      },
    },
  ],
});

export const OPS_WORKFLOW_DEFINITIONS: WorkflowDefinitionRecord[] = [
  W1_FLEET_PATROL,
  W2_HUB_GUARDIAN,
  W3_NODE_REMEDIATE,
  W4_RELEASE_ROLLOUT,
  W5_SYSTEM_HYGIENE,
  W6_HOST_CHANGE,
];
