import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { OPS_TOOL_STATS_SAMPLE } from '../../dispatcher/adapters/ops-fleet-tools.js';
import { OPS_WORKFLOW_DEFINITIONS } from '../../dispatcher/config/ops-workflows-definitions.js';
import type {
  WorkflowDefinitionRecord,
  WorkflowNodeDefinitionRecord,
} from '../../dispatcher/core/workflow-platform-hook.js';
import { validateWorkflowDefinitionV1 } from '../../dispatcher/pro/workflow-definition.js';
import {
  evaluateWorkflowConditionExpression,
  resolveNodeInputMappings,
} from '../../dispatcher/pro/workflow-runtime-policy.js';
import {
  createWorkflowTestHarness,
  makeSyntheticCapabilityCandidate,
  type WorkflowTestHarness,
} from '../helpers/workflow-harness.js';

const EXPECTED_IDS = [
  'ops.fleet-patrol',
  'ops.hub-guardian',
  'ops.node-remediate',
  'ops.release-rollout-supervisor',
  'ops.system-hygiene',
  'ops.host-change',
] as const;

function nodesOf(def: WorkflowDefinitionRecord): WorkflowNodeDefinitionRecord[] {
  return def.nodes;
}

function conditionNodesOf(def: WorkflowDefinitionRecord): WorkflowNodeDefinitionRecord[] {
  return nodesOf(def).filter((n) => n.kind === 'condition');
}

/** Fill every declared input with a value of its declared type (defaults first). */
function syntheticInputs(def: WorkflowDefinitionRecord): Record<string, unknown> {
  const inputs: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(def.inputSchema.fields)) {
    if (spec.default !== undefined) {
      inputs[name] = JSON.parse(JSON.stringify(spec.default));
      continue;
    }
    switch (spec.type) {
      case 'string':
      case 'artifact_ref':
        inputs[name] = 'sample';
        break;
      case 'number':
        inputs[name] = 1;
        break;
      case 'boolean':
        inputs[name] = true;
        break;
      case 'array':
        inputs[name] = ['sample'];
        break;
      case 'object':
        inputs[name] = { sample: true };
        break;
    }
  }
  return inputs;
}

/**
 * Build the upstreamOutputs map the coordinator would produce after every
 * upstream stage succeeded: deterministic tools wrap their stats under
 * `.stats`, every stage carries a `summary`, agent stages produce a
 * structured summary per their result schema.
 */
function syntheticUpstream(def: WorkflowDefinitionRecord): Record<string, Record<string, unknown>> {
  const upstream: Record<string, Record<string, unknown>> = {};
  for (const node of nodesOf(def)) {
    if (node.kind === 'worker_tool') {
      const sample = OPS_TOOL_STATS_SAMPLE[node.toolName ?? ''];
      assert.ok(
        sample,
        `${def.workflowId}:${node.id} uses tool '${node.toolName}' missing from OPS_TOOL_STATS_SAMPLE`,
      );
      upstream[node.id] = { summary: 'sample', ok: true, stats: JSON.parse(JSON.stringify(sample)) };
    } else if (node.kind === 'agent') {
      upstream[node.id] = { summary: 'sample', sections: [{ title: 't', content: 'c' }], notes: [] };
    } else {
      upstream[node.id] = { summary: 'sample' };
    }
  }
  return upstream;
}

const NODE_REF_RE = /\$node\.([a-z][a-z0-9_-]*)/g;

function referencedNodeIds(node: WorkflowNodeDefinitionRecord): string[] {
  const refs = new Set<string>();
  for (const expr of Object.values(node.inputMappings ?? {})) {
    for (const m of expr.matchAll(NODE_REF_RE)) refs.add(m[1] ?? '');
  }
  if (node.conditionExpression) {
    for (const m of node.conditionExpression.matchAll(NODE_REF_RE)) refs.add(m[1] ?? '');
  }
  if (node.taskPrompt) {
    for (const m of node.taskPrompt.matchAll(NODE_REF_RE)) refs.add(m[1] ?? '');
  }
  return [...refs].filter(Boolean);
}

function dependencyIds(def: WorkflowDefinitionRecord, nodeId: string): Set<string> {
  const deps = new Set<string>();
  const node = def.nodes.find((n) => n.id === nodeId);
  for (const dep of node?.dependsOn ?? []) deps.add(dep);
  for (const edge of def.edges) {
    if (edge.to === nodeId) deps.add(edge.from);
  }
  return deps;
}

/**
 * Pure skip-propagation simulation mirroring `evaluateIncomingEdgeSkip`:
 * every executed stage succeeds, condition nodes always succeed (carrying a
 * `matched` bit), a node is skipped when any dep is skipped or any incoming
 * conditional edge mismatches the scenario's `matched` outcome.
 */
function simulateSkipPropagation(
  def: WorkflowDefinitionRecord,
  matchedByNode: Record<string, boolean>,
): Record<string, 'succeeded' | 'skipped'> {
  for (const cond of conditionNodesOf(def)) {
    assert.ok(
      cond.id in matchedByNode,
      `${def.workflowId}: scenario must specify matched outcome for condition '${cond.id}'`,
    );
  }
  const validation = validateWorkflowDefinitionV1(def);
  assert.ok(validation.ok, `${def.workflowId} must validate before simulation`);
  const status: Record<string, 'succeeded' | 'skipped'> = {};
  for (const id of validation.topologicalOrder) {
    const node = def.nodes.find((n) => n.id === id)!;
    let skipped = false;
    for (const dep of dependencyIds(def, id)) {
      if (status[dep] === 'skipped') skipped = true;
    }
    for (const edge of def.edges) {
      if (edge.to !== id || !edge.condition) continue;
      const matched = matchedByNode[edge.from] ?? false;
      if ((edge.condition === 'true' && !matched) || (edge.condition === 'false' && matched)) {
        skipped = true;
      }
    }
    status[id] = skipped ? 'skipped' : 'succeeded';
  }
  return status;
}

function assertScenario(
  def: WorkflowDefinitionRecord,
  matchedByNode: Record<string, boolean>,
  expected: Record<string, 'succeeded' | 'skipped'>,
): void {
  const status = simulateSkipPropagation(def, matchedByNode);
  for (const [stageId, expectedStatus] of Object.entries(expected)) {
    assert.equal(
      status[stageId],
      expectedStatus,
      `${def.workflowId}:${stageId} expected '${expectedStatus}' in scenario ${JSON.stringify(matchedByNode)}`,
    );
  }
}

function withOverrides(
  base: Record<string, Record<string, unknown>>,
  overrides: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  const merged: Record<string, Record<string, unknown>> = {};
  for (const [id, out] of Object.entries(base)) {
    merged[id] = { ...out, ...(overrides[id] ?? {}) };
    if (out['stats'] || overrides[id]?.['stats']) {
      merged[id]!['stats'] = {
        ...(out['stats'] as Record<string, unknown> | undefined),
        ...(overrides[id]?.['stats'] as Record<string, unknown> | undefined),
      };
    }
  }
  return merged;
}

describe('P44 ops workflow templates', () => {
  let harness: WorkflowTestHarness | null = null;

  afterEach(async () => {
    await harness?.cleanup();
    harness = null;
  });

  it('exports exactly the six canonical definitions in fixed order', () => {
    assert.equal(OPS_WORKFLOW_DEFINITIONS.length, 6);
    assert.deepEqual(
      OPS_WORKFLOW_DEFINITIONS.map((d) => d.workflowId),
      [...EXPECTED_IDS],
    );
    for (const def of OPS_WORKFLOW_DEFINITIONS) {
      assert.equal(def.schemaVersion, 1);
      assert.equal(def.owner, 'kestreldock');
      assert.ok(def.tags.includes('ops') && def.tags.includes('p44'));
      assert.deepEqual(def.outputSchema, { fields: {} });
      assert.equal(def.maxParallel, 4);
      assert.equal(def.failurePolicy, 'stop');
      assert.equal(def.compatibility.minKdkVersion, '0.13.0');
      assert.equal(def.placement.strategy, 'per_stage');
      assert.equal(def.placement.roleReadinessPolicy, 'off');
      assert.ok(
        ['fleet_portable', 'pool_restricted', 'node_restricted'].includes(def.placement.scope),
        `${def.workflowId}: invalid placement scope`,
      );
    }
  });

  it('every definition passes validateWorkflowDefinitionV1 with zero issues', () => {
    for (const def of OPS_WORKFLOW_DEFINITIONS) {
      const validation = validateWorkflowDefinitionV1(def);
      assert.deepEqual(
        validation.issues,
        [],
        `${def.workflowId} validation issues: ${validation.issues.map((i) => `${i.code}@${i.path}: ${i.message}`).join(' | ')}`,
      );
      assert.equal(validation.ok, true, `${def.workflowId} must validate ok`);
      assert.equal(validation.topologicalOrder.length, def.nodes.length);
    }
  });

  it('edges mirror dependsOn exactly and conditional edges only use true/false', () => {
    for (const def of OPS_WORKFLOW_DEFINITIONS) {
      const nodeIds = new Set(def.nodes.map((n) => n.id));
      const fromDependsOn = new Set<string>();
      for (const node of def.nodes) {
        for (const dep of node.dependsOn) fromDependsOn.add(`${dep}->${node.id}`);
      }
      const fromEdges = new Set<string>();
      for (const edge of def.edges) {
        assert.ok(nodeIds.has(edge.from) && nodeIds.has(edge.to), `${def.workflowId}: edge endpoint unknown`);
        assert.ok(!fromEdges.has(`${edge.from}->${edge.to}`), `${def.workflowId}: duplicate edge ${edge.from}->${edge.to}`);
        fromEdges.add(`${edge.from}->${edge.to}`);
        if (edge.condition !== undefined) {
          assert.ok(edge.condition === 'true' || edge.condition === 'false', `${def.workflowId}: bad edge condition '${edge.condition}'`);
        }
      }
      assert.deepEqual(fromEdges, fromDependsOn, `${def.workflowId}: edges must mirror dependsOn 1:1`);
    }
  });

  it('approval nodes declare approverPolicy; artifact nodes declare artifactName + inputMappings', () => {
    for (const def of OPS_WORKFLOW_DEFINITIONS) {
      for (const node of nodesOf(def)) {
        if (node.kind === 'approval') {
          assert.ok(node.approverPolicy && node.approverPolicy.length > 0, `${def.workflowId}:${node.id} approverPolicy`);
        }
        if (node.kind === 'artifact') {
          assert.ok(node.artifactName && node.artifactName.length > 0, `${def.workflowId}:${node.id} artifactName`);
          assert.ok(node.inputMappings && Object.keys(node.inputMappings).length > 0, `${def.workflowId}:${node.id} inputMappings`);
          assert.ok(!('sha256' in (node.inputMappings ?? {})), `${def.workflowId}:${node.id} must not map sha256`);
        }
      }
    }
  });

  it('uses no quality_gate/subworkflow nodes; W3 has zero agent nodes; W1 has no subworkflow', () => {
    for (const def of OPS_WORKFLOW_DEFINITIONS) {
      assert.equal(nodesOf(def).filter((n) => n.kind === 'quality_gate').length, 0, `${def.workflowId}: no quality_gate`);
      assert.equal(nodesOf(def).filter((n) => n.kind === 'subworkflow').length, 0, `${def.workflowId}: no subworkflow`);
      for (const node of nodesOf(def)) {
        assert.equal(node.localOnly, true, `${def.workflowId}:${node.id} must be pinned localOnly`);
      }
    }
    const w3 = OPS_WORKFLOW_DEFINITIONS.find((d) => d.workflowId === 'ops.node-remediate')!;
    assert.equal(nodesOf(w3).filter((n) => n.kind === 'agent').length, 0, 'W3 must be 100% deterministic');
    const w6 = OPS_WORKFLOW_DEFINITIONS.find((d) => d.workflowId === 'ops.host-change')!;
    assert.equal(nodesOf(w6).filter((n) => n.kind === 'agent').length, 0, 'W6 ops.host-change must be 100% deterministic (zero-model)');
  });

  it('permissionRequirements.allowedTools covers every worker_tool toolName used', () => {
    for (const def of OPS_WORKFLOW_DEFINITIONS) {
      const allowed = new Set(def.permissionRequirements.allowedTools ?? []);
      assert.equal(def.permissionRequirements.maxTier, 'execute');
      for (const node of nodesOf(def)) {
        if (node.kind !== 'worker_tool') continue;
        assert.ok(
          allowed.has(node.toolName ?? ''),
          `${def.workflowId}:${node.id} tool '${node.toolName}' missing from allowedTools`,
        );
      }
    }
  });

  it('every $node reference in mappings/prompts is a direct dependency; every inputMapping resolves against OPS_TOOL_STATS_SAMPLE shapes', () => {
    for (const def of OPS_WORKFLOW_DEFINITIONS) {
      const inputs = syntheticInputs(def);
      const upstream = syntheticUpstream(def);
      for (const node of nodesOf(def)) {
        for (const ref of referencedNodeIds(node)) {
          assert.ok(
            dependencyIds(def, node.id).has(ref),
            `${def.workflowId}:${node.id} references '${ref}' which is not a direct dependency`,
          );
        }
        if (!node.inputMappings) continue;
        const mapped = resolveNodeInputMappings(node, inputs, upstream);
        assert.ok(
          mapped.ok,
          `${def.workflowId}:${node.id} unresolved mappings: ${mapped.missingReferences.join(', ')}`,
        );
      }
    }
  });

  it('every condition expression evaluates ok:true on sample upstream outputs', () => {
    for (const def of OPS_WORKFLOW_DEFINITIONS) {
      const inputs = syntheticInputs(def);
      const upstream = syntheticUpstream(def);
      for (const cond of conditionNodesOf(def)) {
        const res = evaluateWorkflowConditionExpression(cond.conditionExpression ?? '', inputs, upstream);
        assert.ok(res.ok, `${def.workflowId}:${cond.id} evaluator error: ${res.errorCode ?? ''} ${res.message ?? ''}`);
      }
    }
  });

  it('W1 remediation branch partitions: exactly one terminal leaf per policy outcome', () => {
    const w1 = OPS_WORKFLOW_DEFINITIONS.find((d) => d.workflowId === 'ops.fleet-patrol')!;
    const inputs = syntheticInputs(w1);
    const upstream = syntheticUpstream(w1);
    const remConds = ['cond_rem_noop', 'cond_rem_auto', 'cond_rem_manual'] as const;

    const evaluateRem = (decision: string, empty: boolean) => {
      const scenarioUpstream = withOverrides(upstream, {
        rem_policy: { stats: { decision, empty, reasons: ['r'] } },
      });
      return remConds.map((id) => {
        const cond = w1.nodes.find((n) => n.id === id)!;
        return evaluateWorkflowConditionExpression(cond.conditionExpression ?? '', inputs, scenarioUpstream).matched;
      });
    };
    assert.deepEqual(evaluateRem('auto', false), [false, true, false]);
    assert.deepEqual(evaluateRem('require_approval', false), [false, false, true]);
    assert.deepEqual(evaluateRem('blocked', false), [true, false, false]);
    assert.deepEqual(evaluateRem('blocked', true), [true, false, false]);

    // Skip propagation scenarios.
    const base = { cond_rem_noop: false, cond_rem_auto: false, cond_rem_manual: false };
    assertScenario(w1, { cond_has_critical: false, ...base }, {
      cond_has_critical: 'succeeded',
      rem_policy: 'skipped',
      rem_noop_report: 'skipped',
      exec_rem_auto: 'skipped',
      rem_auto_report: 'skipped',
      rem_human_gate: 'skipped',
      exec_rem_manual: 'skipped',
      rem_manual_report: 'skipped',
    });
    assertScenario(w1, { cond_has_critical: true, cond_rem_noop: false, cond_rem_auto: true, cond_rem_manual: false }, {
      rem_policy: 'succeeded',
      exec_rem_auto: 'succeeded',
      rem_auto_report: 'succeeded',
      rem_noop_report: 'skipped',
      rem_human_gate: 'skipped',
      exec_rem_manual: 'skipped',
      rem_manual_report: 'skipped',
    });
    assertScenario(w1, { cond_has_critical: true, cond_rem_noop: false, cond_rem_auto: false, cond_rem_manual: true }, {
      rem_policy: 'succeeded',
      rem_human_gate: 'succeeded',
      exec_rem_manual: 'succeeded',
      rem_manual_report: 'succeeded',
      rem_noop_report: 'skipped',
      exec_rem_auto: 'skipped',
      rem_auto_report: 'skipped',
    });
    assertScenario(w1, { cond_has_critical: true, cond_rem_noop: true, cond_rem_auto: false, cond_rem_manual: false }, {
      rem_noop_report: 'succeeded',
      exec_rem_auto: 'skipped',
      rem_human_gate: 'skipped',
    });
  });

  it('W2 branch partition is total over (hub_healthy, cache_healthy) with no gap/overlap', () => {
    const w2 = OPS_WORKFLOW_DEFINITIONS.find((d) => d.workflowId === 'ops.hub-guardian')!;
    const inputs = syntheticInputs(w2);
    const upstream = syntheticUpstream(w2);
    const condIds = ['cond_ok', 'cond_cache_repair', 'cond_service_issue'] as const;

    const evaluate = (hubHealthy: boolean, cacheHealthy: boolean) => {
      const scenarioUpstream = withOverrides(upstream, {
        hub_probe: { stats: { hub_healthy: hubHealthy } },
        cache_audit: { stats: { cache_healthy: cacheHealthy } },
      });
      return condIds.map((id) => {
        const cond = w2.nodes.find((n) => n.id === id)!;
        return evaluateWorkflowConditionExpression(cond.conditionExpression ?? '', inputs, scenarioUpstream).matched;
      });
    };
    assert.deepEqual(evaluate(true, true), [true, false, false]);
    assert.deepEqual(evaluate(true, false), [false, true, false]);
    assert.deepEqual(evaluate(false, true), [false, false, true]);
    assert.deepEqual(evaluate(false, false), [false, false, true]);

    const allFalse = { cond_ok: false, cond_cache_repair: false, cond_service_issue: false };
    assertScenario(w2, { cond_ok: true, cond_cache_repair: false, cond_service_issue: false, cond_warm_auto: false, cond_warm_manual: false }, {
      ok_report: 'succeeded',
      warm_policy: 'skipped',
      restart_hub_policy: 'skipped',
    });
    assertScenario(w2, { cond_ok: false, cond_cache_repair: true, cond_service_issue: false, cond_warm_auto: true, cond_warm_manual: false }, {
      ok_report: 'skipped',
      warm_policy: 'succeeded',
      warm_auto: 'succeeded',
      warm_auto_report: 'succeeded',
      warm_approval: 'skipped',
      warm_manual: 'skipped',
      warm_manual_report: 'skipped',
      restart_hub_policy: 'skipped',
    });
    assertScenario(w2, { cond_ok: false, cond_cache_repair: true, cond_service_issue: false, cond_warm_auto: false, cond_warm_manual: true }, {
      warm_approval: 'succeeded',
      warm_manual: 'succeeded',
      warm_manual_report: 'succeeded',
      warm_auto: 'skipped',
      warm_auto_report: 'skipped',
    });
    assertScenario(w2, { cond_ok: false, cond_cache_repair: false, cond_service_issue: true, cond_warm_auto: false, cond_warm_manual: false }, {
      restart_hub_policy: 'succeeded',
      restart_hub_approval: 'succeeded',
      restart_hub_exec: 'succeeded',
      restart_hub_report: 'succeeded',
      ok_report: 'skipped',
      warm_policy: 'skipped',
    });
  });

  it('W3 policy_gate partitions over decision ∈ {auto, require_approval, blocked} × empty', () => {
    const w3 = OPS_WORKFLOW_DEFINITIONS.find((d) => d.workflowId === 'ops.node-remediate')!;
    const inputs = syntheticInputs(w3);
    const upstream = syntheticUpstream(w3);
    const condIds = ['cond_noop', 'cond_auto', 'cond_manual'] as const;

    const evaluate = (decision: string, empty: boolean) => {
      const scenarioUpstream = withOverrides(upstream, {
        policy_gate: { stats: { decision, empty, reasons: ['r'] } },
      });
      return condIds.map((id) => {
        const cond = w3.nodes.find((n) => n.id === id)!;
        return evaluateWorkflowConditionExpression(cond.conditionExpression ?? '', inputs, scenarioUpstream).matched;
      });
    };
    assert.deepEqual(evaluate('auto', false), [false, true, false]);
    assert.deepEqual(evaluate('require_approval', false), [false, false, true]);
    assert.deepEqual(evaluate('blocked', false), [true, false, false]);
    assert.deepEqual(evaluate('blocked', true), [true, false, false]);
    assert.deepEqual(evaluate('auto', true), [true, false, false]);

    const allFalse = { cond_noop: false, cond_auto: false, cond_manual: false };
    assertScenario(w3, { ...allFalse, cond_noop: true }, { report_noop: 'succeeded', exec_auto: 'skipped', human_gate: 'skipped' });
    assertScenario(w3, { ...allFalse, cond_auto: true }, { exec_auto: 'succeeded', report_auto: 'succeeded', report_noop: 'skipped', human_gate: 'skipped', exec_manual: 'skipped', report_manual: 'skipped' });
    assertScenario(w3, { ...allFalse, cond_manual: true }, { human_gate: 'succeeded', exec_manual: 'succeeded', report_manual: 'succeeded', report_noop: 'skipped', exec_auto: 'skipped', report_auto: 'skipped' });
  });

  it('W4 gates partition: plan, canary and promote-mode conditions route to exactly one terminal', () => {
    const w4 = OPS_WORKFLOW_DEFINITIONS.find((d) => d.workflowId === 'ops.release-rollout-supervisor')!;
    const upstream = syntheticUpstream(w4);

    const evaluatePlan = (planOk: boolean, eligibleCount: number) => {
      const inputs = syntheticInputs(w4);
      const scenarioUpstream = withOverrides(upstream, {
        dry_plan: { stats: { plan_ok: planOk, eligible_count: eligibleCount } },
      });
      const cond = w4.nodes.find((n) => n.id === 'cond_plan_ok')!;
      return evaluateWorkflowConditionExpression(cond.conditionExpression ?? '', inputs, scenarioUpstream).matched;
    };
    assert.equal(evaluatePlan(true, 1), true);
    assert.equal(evaluatePlan(true, 0), false);
    assert.equal(evaluatePlan(false, 3), false);

    const evaluatePromote = (promoteRemaining: string, remainingCount = 1) => {
      const inputs = { ...syntheticInputs(w4), promote_remaining: promoteRemaining };
      const scenarioUpstream = withOverrides(upstream, {
        dry_plan: { stats: { remaining_count: remainingCount } },
      });
      const manual = w4.nodes.find((n) => n.id === 'cond_manual_promote')!;
      const after = w4.nodes.find((n) => n.id === 'cond_after_canary_promote')!;
      const noRemaining = w4.nodes.find((n) => n.id === 'cond_no_remaining')!;
      const manualRes = evaluateWorkflowConditionExpression(manual.conditionExpression ?? '', inputs, scenarioUpstream);
      const afterRes = evaluateWorkflowConditionExpression(after.conditionExpression ?? '', inputs, scenarioUpstream);
      const noRemainingRes = evaluateWorkflowConditionExpression(noRemaining.conditionExpression ?? '', inputs, scenarioUpstream);
      assert.ok(manualRes.ok && afterRes.ok && noRemainingRes.ok);
      return [manualRes.matched, afterRes.matched, noRemainingRes.matched];
    };
    assert.deepEqual(evaluatePromote('manual'), [true, false, false]);
    assert.deepEqual(evaluatePromote('after_canary'), [false, true, false]);
    assert.deepEqual(evaluatePromote('manual', 0), [false, false, true]);
    assert.deepEqual(evaluatePromote('after_canary', 0), [false, false, true]);

    const canaryConds = {
      cond_plan_ok: true,
      cond_canary_ok: false,
      cond_manual_promote: true,
      cond_after_canary_promote: false,
      cond_no_remaining: false,
    };
    assertScenario(w4, canaryConds, {
      plan_empty_report: 'skipped',
      approve_phase1: 'succeeded',
      exec_phase1: 'succeeded',
      canary_fail_report: 'succeeded',
      approve_remaining: 'skipped',
      exec_remaining: 'skipped',
      report_manual: 'skipped',
      exec_remaining_auto: 'skipped',
      report_auto: 'skipped',
    });
    assertScenario(w4, { ...canaryConds, cond_canary_ok: true }, {
      canary_fail_report: 'skipped',
      approve_remaining: 'succeeded',
      exec_remaining: 'succeeded',
      report_manual: 'succeeded',
      exec_remaining_auto: 'skipped',
      report_auto: 'skipped',
    });
    assertScenario(w4, { ...canaryConds, cond_canary_ok: true, cond_manual_promote: false, cond_after_canary_promote: true }, {
      approve_remaining: 'skipped',
      exec_remaining: 'skipped',
      report_manual: 'skipped',
      exec_remaining_auto: 'succeeded',
      report_auto: 'succeeded',
    });
    assertScenario(w4, { ...canaryConds, cond_plan_ok: false, cond_canary_ok: true }, {
      plan_empty_report: 'succeeded',
      approve_phase1: 'skipped',
      exec_phase1: 'skipped',
      canary_fail_report: 'skipped',
      exec_remaining_auto: 'skipped',
      report_auto: 'skipped',
    });
    assertScenario(
      w4,
      {
        ...canaryConds,
        cond_canary_ok: true,
        cond_manual_promote: false,
        cond_after_canary_promote: false,
        cond_no_remaining: true,
      },
      {
        no_remaining_report: 'succeeded',
        approve_remaining: 'skipped',
        exec_remaining: 'skipped',
        report_manual: 'skipped',
        exec_remaining_auto: 'skipped',
        report_auto: 'skipped',
      },
    );
  });

  it('W5 per-action conditions partition independently across the two subtrees', () => {
    const w5 = OPS_WORKFLOW_DEFINITIONS.find((d) => d.workflowId === 'ops.system-hygiene')!;
    const inputs = syntheticInputs(w5);
    const upstream = syntheticUpstream(w5);

    const evaluateTree = (policyNode: string, condIds: string[]) => (decision: string, empty: boolean) => {
      const scenarioUpstream = withOverrides(upstream, {
        [policyNode]: { stats: { decision, empty, reasons: ['r'] } },
      });
      return condIds.map((id) => {
        const cond = w5.nodes.find((n) => n.id === id)!;
        return evaluateWorkflowConditionExpression(cond.conditionExpression ?? '', inputs, scenarioUpstream).matched;
      });
    };
    const tempConds = ['cond_temp_noop', 'cond_temp_auto', 'cond_temp_manual'];
    const evalTemp = evaluateTree('temp_policy', tempConds);
    assert.deepEqual(evalTemp('auto', false), [false, true, false]);
    assert.deepEqual(evalTemp('require_approval', false), [false, false, true]);
    assert.deepEqual(evalTemp('blocked', false), [true, false, false]);
    const retConds = ['cond_ret_noop', 'cond_ret_auto', 'cond_ret_manual'];
    const evalRet = evaluateTree('ret_policy', retConds);
    assert.deepEqual(evalRet('auto', false), [false, true, false]);
    assert.deepEqual(evalRet('blocked', true), [true, false, false]);

    const allFalse = {
      cond_temp_noop: false, cond_temp_auto: false, cond_temp_manual: false,
      cond_ret_noop: false, cond_ret_auto: false, cond_ret_manual: false,
    };
    assertScenario(w5, { ...allFalse, cond_temp_auto: true, cond_ret_manual: true }, {
      exec_temp_auto: 'succeeded',
      temp_auto_report: 'succeeded',
      temp_noop_report: 'skipped',
      temp_human_gate: 'skipped',
      exec_temp_manual: 'skipped',
      temp_manual_report: 'skipped',
      ret_human_gate: 'succeeded',
      exec_ret_manual: 'succeeded',
      ret_manual_report: 'succeeded',
      ret_noop_report: 'skipped',
      exec_ret_auto: 'skipped',
      ret_auto_report: 'skipped',
    });
    assertScenario(w5, { ...allFalse, cond_temp_noop: true, cond_ret_noop: true }, {
      temp_noop_report: 'succeeded',
      ret_noop_report: 'succeeded',
      exec_temp_auto: 'skipped',
      exec_ret_auto: 'skipped',
      temp_human_gate: 'skipped',
      ret_human_gate: 'skipped',
    });
  });

  it('startWorkflowRun fills declared inputSchema defaults into run.inputs and mappings resolve without missing references', async () => {
    harness = await createWorkflowTestHarness();
    const def: WorkflowDefinitionRecord = {
      schemaVersion: 1,
      workflowId: 'ops.defaults.check',
      name: 'Defaults Check',
      owner: 'kestreldock',
      description: 'Minimal workflow asserting inputSchema default application',
      tags: ['ops', 'p44', 'test'],
      inputSchema: {
        fields: {
          required_one: { type: 'string', required: true },
          opt_str: { type: 'string', required: false, default: '', description: 'optional string' },
          opt_arr: { type: 'array', required: false, default: [], description: 'optional array' },
          opt_action: { type: 'string', required: false, default: 'auto_suggest', description: 'auto_suggest | diagnose_only' },
        },
      },
      outputSchema: { fields: {} },
      permissionRequirements: { maxTier: 'execute', allowedTools: ['ops_node_diagnostics'] },
      compatibility: { minKdkVersion: '0.13.0' },
      placement: { scope: 'fleet_portable', strategy: 'per_stage', roleReadinessPolicy: 'off' },
      maxParallel: 2,
      failurePolicy: 'stop',
      nodes: [
        {
          id: 'echo_stage',
          kind: 'worker_tool',
          dependsOn: [],
          toolName: 'ops_node_diagnostics',
          toolArgs: {},
          inputMappings: {
            node_id: '$input.required_one',
            symptom: '$input.opt_str',
            requested_action: '$input.opt_action',
          },
        },
      ],
      edges: [],
    };
    harness.publishWorkflow(def, '1.0.0');
    const run = await harness.dispatcher.startWorkflowRun('ops.defaults.check', {
      inputs: { required_one: 'node-1' },
      placementCandidates: [makeSyntheticCapabilityCandidate({ nodeId: 'defaults-node' })],
      stageExecutorOverride: async ({ mappedInputs }) => {
        assert.equal(mappedInputs['symptom'], '');
        assert.equal(mappedInputs['requested_action'], 'auto_suggest');
        return { status: 'succeeded', output: { echo: mappedInputs } };
      },
    });
    assert.equal(run.inputs['required_one'], 'node-1');
    assert.equal(run.inputs['opt_str'], '', 'opt_str default must be populated into run.inputs');
    assert.deepEqual(run.inputs['opt_arr'], [], 'opt_arr default must be populated into run.inputs');
    assert.equal(run.inputs['opt_action'], 'auto_suggest');
    const done = await harness.dispatcher.waitForWorkflowRun(run.runId, 15);
    assert.equal(done?.status, 'succeeded');
    assert.equal(done?.stages['echo_stage']?.status, 'succeeded');
  });

  it('localOnly pins every ops stage to the coordinator node on a multi-candidate fleet', async () => {
    harness = await createWorkflowTestHarness();
    const localNodeId = harness.dispatcher.nodeFederation.localNodeId;
    // 'aaa-remote' sorts before every realistic node id, so the placement
    // tie-break would pick it without the localOnly pin.
    const candidates = [
      makeSyntheticCapabilityCandidate({ nodeId: 'aaa-remote' }),
      makeSyntheticCapabilityCandidate({ nodeId: localNodeId }),
      makeSyntheticCapabilityCandidate({ nodeId: 'zzz-remote' }),
    ];

    const w3 = OPS_WORKFLOW_DEFINITIONS.find((d) => d.workflowId === 'ops.node-remediate')!;
    harness.publishWorkflow(w3, '1.0.0');
    const run = await harness.dispatcher.startWorkflowRun('ops.node-remediate', {
      inputs: { node_id: 'vps1', requested_action: 'diagnose_only' },
      placementCandidates: candidates,
      stageExecutorOverride: async ({ node }) => {
        const sample = OPS_TOOL_STATS_SAMPLE[node.toolName ?? ''];
        const stats: Record<string, unknown> = sample ? JSON.parse(JSON.stringify(sample)) : {};
        // Simulate the diagnose_only path: no action suggested, policy empty/blocked.
        if (node.id === 'suggest_action') stats['action_kind'] = 'none';
        if (node.id === 'policy_gate') {
          stats['decision'] = 'blocked';
          stats['empty'] = true;
        }
        return { status: 'succeeded', output: { summary: 'sample', ok: true, stats } };
      },
    });
    const done = await harness.dispatcher.waitForWorkflowRun(run.runId, 15);
    assert.equal(done?.status, 'succeeded', `run must succeed: ${done?.errorCode ?? ''} ${done?.errorMessage ?? ''}`);
    for (const [stageId, stage] of Object.entries(done!.stages)) {
      assert.equal(
        stage.assignedNodeId,
        localNodeId,
        `stage '${stageId}' must be pinned to the coordinator node, got '${stage.assignedNodeId}'`,
      );
    }
    // The deterministic noop branch ran end-to-end.
    assert.equal(done?.stages['report_noop']?.status, 'succeeded');
    assert.equal(done?.stages['exec_auto']?.status, 'skipped');
    assert.equal(done?.stages['human_gate']?.status, 'skipped');

    // Control: the same 3-candidate fleet WITHOUT localOnly assigns the stage
    // to the alphabetically-first remote node — proving the pin is what
    // forces coordinator-local execution.
    const controlDef: WorkflowDefinitionRecord = {
      schemaVersion: 1,
      workflowId: 'ops.localonly.control',
      name: 'LocalOnly Control',
      owner: 'kestreldock',
      description: 'Control workflow without localOnly for placement comparison',
      tags: ['ops', 'p44', 'test'],
      inputSchema: { fields: { required_one: { type: 'string', required: true } } },
      outputSchema: { fields: {} },
      permissionRequirements: { maxTier: 'execute', allowedTools: ['ops_node_diagnostics'] },
      compatibility: { minKdkVersion: '0.13.0' },
      placement: { scope: 'fleet_portable', strategy: 'per_stage', roleReadinessPolicy: 'off' },
      maxParallel: 2,
      failurePolicy: 'stop',
      nodes: [
        {
          id: 'echo_stage',
          kind: 'worker_tool',
          dependsOn: [],
          toolName: 'ops_node_diagnostics',
          toolArgs: {},
          inputMappings: { node_id: '$input.required_one' },
        },
      ],
      edges: [],
    };
    harness.publishWorkflow(controlDef, '1.0.0');
    const controlRun = await harness.dispatcher.startWorkflowRun('ops.localonly.control', {
      inputs: { required_one: 'vps1' },
      placementCandidates: candidates,
      stageExecutorOverride: async () => ({ status: 'succeeded', output: {} }),
    });
    assert.equal(controlRun.stages['echo_stage']?.assignedNodeId, 'aaa-remote');
  });

  it('validateWorkflowDefinitionV1 rejects defaults whose value does not match the declared field type', () => {
    const base = OPS_WORKFLOW_DEFINITIONS[0]!;
    const bad: WorkflowDefinitionRecord = {
      ...base,
      workflowId: 'ops.defaults.bad',
      nodes: [],
      edges: [],
      inputSchema: {
        fields: {
          opt_str: { type: 'string', required: false, default: 42 },
          opt_num: { type: 'number', required: false, default: 'nope' },
          opt_arr: { type: 'array', required: false, default: {} },
          opt_ok: { type: 'string', required: false, default: 'fine' },
        },
      },
    };
    const validation = validateWorkflowDefinitionV1(bad);
    const codes = validation.issues.map((i) => `${i.code}@${i.path}`);
    assert.ok(codes.some((c) => c.startsWith('invalid_schema_field_default@inputSchema.fields.opt_str')), codes.join(','));
    assert.ok(codes.some((c) => c.startsWith('invalid_schema_field_default@inputSchema.fields.opt_num')), codes.join(','));
    assert.ok(codes.some((c) => c.startsWith('invalid_schema_field_default@inputSchema.fields.opt_arr')), codes.join(','));
    assert.ok(!codes.some((c) => c.includes('opt_ok')), codes.join(','));
  });
});
