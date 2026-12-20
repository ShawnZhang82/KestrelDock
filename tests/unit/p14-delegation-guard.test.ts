import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAgentLocalPlan,
  reviseAgentLocalPlan,
  evaluateDelegationRequest,
  fromLegacyDispatchRequest,
  type DelegationPolicyV1,
  type TaskContractV1,
} from '../../dispatcher/pro/index.js';

function makeParentContract(): TaskContractV1 {
  const base = fromLegacyDispatchRequest(
    {
      role: 'coding/reviewer',
      task: 'Review Pro modules and delegate focused static checks.',
      target_node: 'mac-m5',
      timeout_seconds: 300,
    },
    { contractId: 'contract_parent_p14_3' },
  );
  return {
    ...base,
    budget: {
      ...base.budget,
      maxTurns: 10,
      maxToolCalls: 20,
      maxRetries: 2,
      maxWallTimeMs: 300_000,
    },
  };
}

function makeChildContract(
  parent: TaskContractV1,
  overrides: Partial<TaskContractV1> = {},
): TaskContractV1 {
  return {
    ...parent,
    contractId: 'contract_child_p14_3',
    parentContractId: parent.contractId,
    objective: 'Inspect Pro boundary imports for P14 files.',
    selector: {
      agentId: 'coding/scout',
    },
    budget: {
      ...parent.budget,
      maxTurns: 4,
      maxToolCalls: 8,
      maxRetries: 1,
      maxWallTimeMs: 60_000,
    },
    ...overrides,
  };
}

const DEFAULT_DELEGATION_POLICY: DelegationPolicyV1 = {
  maxDepth: 2,
  maxTotalChildren: 4,
  maxConcurrentChildren: 2,
  maxTotalDelegatedWallTimeMs: 240_000,
  maxSharedTokens: 50_000,
  maxSharedToolCalls: 25,
  requireExplicitDelegationAuthorization: true,
};

test('createAgentLocalPlan and reviseAgentLocalPlan support bounded revisions with deterministic hashing', () => {
  const parent = makeParentContract();
  const planV1 = createAgentLocalPlan({
    planId: 'plan_1',
    runId: 'run_parent_1',
    contract: parent,
    steps: [
      { stepId: 's1', title: 'List Pro modules', kind: 'tool_call', status: 'in_progress', toolName: 'fs_list' },
      { stepId: 's2', title: 'Delegate boundary scout', kind: 'delegate_agent', status: 'pending', targetAgentId: 'coding/scout' },
    ],
    nowIso: '2026-12-19T14:40:00.000Z',
  });

  assert.equal(planV1.revision, 1);
  assert.equal(planV1.contractId, parent.contractId);
  assert.match(planV1.planHash, /^[a-f0-9]{64}$/);

  const planV2 = reviseAgentLocalPlan(planV1, {
    steps: [
      { stepId: 's1', title: 'List Pro modules', kind: 'tool_call', status: 'completed', observation: 'Found 5 Pro modules' },
      { stepId: 's2', title: 'Delegate boundary scout', kind: 'delegate_agent', status: 'in_progress', targetAgentId: 'coding/scout' },
      { stepId: 's3', title: 'Verify output', kind: 'verify', status: 'pending' },
    ],
    revisionReason: 'Added verification step after discovering 5 Pro modules.',
    maxRevisions: 2,
    nowIso: '2026-12-19T14:40:10.000Z',
  });

  assert.equal(planV2.revision, 2);
  assert.notEqual(planV2.planHash, planV1.planHash);

  assert.throws(
    () =>
      reviseAgentLocalPlan(planV2, {
        steps: [...planV2.steps],
        revisionReason: 'Exceeds revision bound',
        maxRevisions: 2,
      }),
    /maximum revision limit/,
  );
});

test('evaluateDelegationRequest approves compliant child delegation and propagates trace + artifact references through KDK Dispatcher', () => {
  const parent = makeParentContract();
  const child = makeChildContract(parent);
  const validSha = 'b'.repeat(64);

  const decision = evaluateDelegationRequest(
    {
      parentContract: parent,
      childContract: child,
      targetAgent: {
        agentId: 'coding/scout',
        activeVersion: '1.2.0',
        registered: true,
        enabled: true,
        compatible: true,
      },
      traceContext: {
        traceId: 'trace-abc-123',
        parentRunId: 'run_parent_1',
        correlationId: 'corr-1',
        depth: 0,
      },
      artifactReferences: [
        { kind: 'artifact', ref: 'kdk://artifacts/manifest.json', sha256: validSha, readOnly: true },
      ],
      delegationAuthorized: true,
      nowIso: '2026-12-19T14:41:00.000Z',
    },
    {
      currentDepth: 0,
      totalChildrenSpawned: 1,
      activeChildrenCount: 0,
      elapsedWallTimeMs: 12_000,
      consumedTokens: 4_000,
      consumedToolCalls: 3,
    },
    DEFAULT_DELEGATION_POLICY,
  );

  assert.equal(decision.decision, 'approved');
  assert.ok(decision.envelope);
  assert.equal(decision.envelope.dispatchChannel, 'kdk_dispatcher');
  assert.equal(decision.envelope.propagatedTrace.traceId, 'trace-abc-123');
  assert.equal(decision.envelope.propagatedTrace.parentRunId, 'run_parent_1');
  assert.equal(decision.envelope.propagatedTrace.depth, 1);
  assert.equal(decision.envelope.artifactReferences.length, 1);
  assert.equal(decision.envelope.childContractSnapshot.contractId, child.contractId);
  assert.match(decision.envelope.envelopeHash, /^[a-f0-9]{64}$/);
});

test('evaluateDelegationRequest blocks direct Agent-to-Agent network bypass and escalates on missing authorization, incompatible Agent, limit breach, or privilege escalation', () => {
  const parent = makeParentContract();
  const child = makeChildContract(parent);
  const baseUsage = {
    currentDepth: 0,
    totalChildrenSpawned: 0,
    activeChildrenCount: 0,
    elapsedWallTimeMs: 5_000,
    consumedTokens: 1_000,
    consumedToolCalls: 1,
  };
  const validAgent = {
    agentId: 'coding/scout',
    registered: true,
    enabled: true,
    compatible: true,
  };
  const baseTrace = {
    traceId: 'trace-xyz',
    parentRunId: 'run_parent_2',
    depth: 0,
  };

  // 1. Direct network call bypassing Dispatcher -> denied
  const bypass = evaluateDelegationRequest(
    {
      parentContract: parent,
      childContract: child,
      targetAgent: validAgent,
      traceContext: baseTrace,
      transportChannel: 'direct_http',
      directEndpointUrl: 'http://10.0.0.5:9000/agent',
      delegationAuthorized: true,
    },
    baseUsage,
    DEFAULT_DELEGATION_POLICY,
  );
  assert.equal(bypass.decision, 'denied');
  assert.equal(bypass.issues[0]?.code, 'direct_agent_network_bypass_blocked');

  // 2. Missing authorization -> escalated
  const noAuth = evaluateDelegationRequest(
    {
      parentContract: parent,
      childContract: child,
      targetAgent: validAgent,
      traceContext: baseTrace,
      delegationAuthorized: false,
    },
    baseUsage,
    DEFAULT_DELEGATION_POLICY,
  );
  assert.equal(noAuth.decision, 'escalated');
  assert.equal(noAuth.escalationReason, 'missing_authorization');

  // 3. No compatible Agent -> escalated
  const noAgent = evaluateDelegationRequest(
    {
      parentContract: parent,
      childContract: child,
      targetAgent: { agentId: 'coding/scout', registered: true, enabled: false, compatible: true },
      traceContext: baseTrace,
      delegationAuthorized: true,
    },
    baseUsage,
    DEFAULT_DELEGATION_POLICY,
  );
  assert.equal(noAgent.decision, 'escalated');
  assert.equal(noAgent.escalationReason, 'no_compatible_agent');

  // 4. Max depth / concurrency / shared budget exceeded -> escalated
  const overLimit = evaluateDelegationRequest(
    {
      parentContract: parent,
      childContract: child,
      targetAgent: validAgent,
      traceContext: { ...baseTrace, depth: 2 },
      delegationAuthorized: true,
    },
    { ...baseUsage, currentDepth: 2, activeChildrenCount: 2, consumedTokens: 60_000 },
    DEFAULT_DELEGATION_POLICY,
  );
  assert.equal(overLimit.decision, 'escalated');
  assert.equal(overLimit.escalationReason, 'delegation_limit_exceeded');
  assert.ok(overLimit.issues.some((i) => i.code === 'max_delegation_depth_exceeded'));
  assert.ok(overLimit.issues.some((i) => i.code === 'max_concurrent_children_exceeded'));
  assert.ok(overLimit.issues.some((i) => i.code === 'shared_token_budget_exhausted'));

  // 5. Child tries to widen allowed nodes beyond parent -> escalated as task_boundary_change
  const widenedChild = makeChildContract(parent, {
    placement: {
      ...parent.placement,
      scope: 'fleet_portable',
      allowedNodes: ['mac-m5', 'tokyo-vps'],
    },
  });
  const escalatedBoundary = evaluateDelegationRequest(
    {
      parentContract: parent,
      childContract: widenedChild,
      targetAgent: validAgent,
      traceContext: baseTrace,
      delegationAuthorized: true,
    },
    baseUsage,
    DEFAULT_DELEGATION_POLICY,
  );
  assert.equal(escalatedBoundary.decision, 'escalated');
  assert.equal(escalatedBoundary.escalationReason, 'task_boundary_change');
});
