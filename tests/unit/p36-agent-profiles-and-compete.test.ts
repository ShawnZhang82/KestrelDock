import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AgentDefinitionSchema,
  buildAgentProfileOverlayText,
} from '../../dispatcher/core/agent-registry.js';
import {
  computeCompetitionQualityBonuses,
  planAgentRoute,
} from '../../dispatcher/core/agent-routing.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import {
  validateWorkflowDefinitionV1,
  type WorkflowDefinitionV1,
} from '../../dispatcher/pro/workflow-definition.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import type { AgentCapabilityProfile } from '../../dispatcher/core/agent-capability-profile.js';
import type { PersistedVerificationResultRecord } from '../../dispatcher/core/execution-fabric-hook.js';
import { makeSyntheticCapabilityCandidate } from '../helpers/workflow-harness.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function makeVerification(accepted: boolean, summary: string): PersistedVerificationResultRecord {
  return {
    schemaVersion: 1,
    decisionScope: 'per_run_acceptance',
    contractId: 'ctr_test',
    runId: 'run_test',
    accepted,
    outcome: accepted ? 'accepted' : 'rejected',
    agentDeclaredSuccess: true,
    selfDeclarationOverridden: !accepted,
    evidence: [],
    failedChecks: accepted ? [] : [summary],
    uncoveredCriteria: [],
    qualityMetricsIsolation: {
      separatedFromHistoricalQualityMetrics: true,
      mutatesHistoricalMetrics: false,
      historicalMetricsUsedForAcceptance: false,
    },
    decidedAt: new Date().toISOString(),
    decisionHash: 'a'.repeat(64),
  };
}

function createIsolatedDispatcher() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p36-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseCfg.paths,
    userDataDir: dir,
    runsDir: path.join(dir, 'runs'),
    outputsDir: path.join(dir, 'outputs'),
    conversationsDir: path.join(dir, 'conversations'),
    workspacesDir: path.join(dir, 'workspaces'),
    nodesFile: path.join(dir, 'nodes.yaml'),
    gatewayFile: path.join(dir, 'gateway.yaml'),
    sqliteDb: path.join(dir, 'state.sqlite'),
  };
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: { ...baseCfg, paths },
      stateStore: new StateStore(paths.sqliteDb, paths.runsDir),
      workflowPlatform: new ProWorkflowPlatformEngine(),
    },
  );
  return {
    dispatcher,
    cleanup: () => {
      dispatcher.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('P36.1 AgentDefinitionSchema supports differentiated cognitive profiles and formats tighten-only overlay', () => {
  const parsed = AgentDefinitionSchema.parse({
    id: 'security-auditor',
    version: '1.0.0',
    owner: 'platform',
    role: 'coding/reviewer',
    reasoning_style: 'adversarial',
    model_tier: 'deep_reasoning',
    focus_bias: ['security', 'auth_bypass', 'injection'],
    persona_overlay: 'Treat every external input as untrusted and cite exact line numbers.',
    memory_namespace: 'agent:security-auditor',
  });
  assert.equal(parsed.reasoning_style, 'adversarial');
  assert.equal(parsed.model_tier, 'deep_reasoning');
  assert.deepEqual(parsed.focus_bias, ['security', 'auth_bypass', 'injection']);

  const overlay = buildAgentProfileOverlayText(parsed, [
    { entryKey: 'known_rule', kind: 'semantic', value: 'Always check safeDecodePathSegment' },
  ]);
  assert.match(overlay, /Agent Profile: security-auditor/);
  assert.match(overlay, /never exceed the bound Role permissions/);
  assert.match(overlay, /Reasoning Style \(adversarial\)/);
  assert.match(overlay, /safeDecodePathSegment/);

  assert.throws(() =>
    AgentDefinitionSchema.parse({
      id: 'bad-agent',
      version: '1.0.0',
      owner: 'platform',
      role: 'coding/reviewer',
      reasoning_style: 'yolo',
    }),
  );
});

test('P36.2 Workflow compete node validates and runs first_verified, judge_best, and synthesize strategies', async () => {
  const baseDef: WorkflowDefinitionV1 = {
    schemaVersion: 1,
    workflowId: 'wf-compete-demo',
    name: 'Compete Demo',
    owner: 'test',
    description: 'Multi-agent competition test',
    tags: ['p36'],
    compatibility: {},
    maxParallel: 3,
    inputSchema: { fields: { topic: { type: 'string', required: true } } },
    outputSchema: { fields: { answer: { type: 'string', required: false } } },
    permissionRequirements: { maxTier: 'read' },
    placement: { scope: 'fleet_portable', strategy: 'single_node', roleReadinessPolicy: 'off' },
    failurePolicy: 'stop',
    nodes: [
      {
        id: 'solve',
        kind: 'compete',
        dependsOn: [],
        taskPrompt: 'Solve: {{inputs.topic}}',
        competeConfig: {
          selectionStrategy: 'judge_best',
          judgeRoleId: 'coding/reviewer',
          rubric: ['Correctness', 'Edge cases'],
          candidates: [
            { id: 'fast', roleId: 'coding/implementer', personaHint: 'Fast minimal patch' },
            { id: 'deep', roleId: 'coding/reviewer', personaHint: 'Deep root-cause fix' },
          ],
        },
      },
    ],
  };

  const validation = validateWorkflowDefinitionV1(baseDef);
  assert.equal(validation.ok, true, JSON.stringify(validation.issues));

  const badDef: WorkflowDefinitionV1 = {
    ...baseDef,
    nodes: [
      {
        ...baseDef.nodes[0]!,
        competeConfig: {
          selectionStrategy: 'judge_best',
          candidates: [{ id: 'only_one', roleId: 'coding/reviewer' }],
        },
      },
    ],
  };
  assert.equal(validateWorkflowDefinitionV1(badDef).ok, false);

  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const { dispatcher, cleanup } = createIsolatedDispatcher();
  try {
    await dispatcher.init();
    const localNodeId = dispatcher.nodeFederation.localNodeId;
    const placementCandidates = [makeSyntheticCapabilityCandidate({ nodeId: localNodeId })];
    const nodePoolsByNodeId = { [localNodeId]: ['local', 'default'] };

    dispatcher.createWorkflowDraft(baseDef, '1.0.0');
    dispatcher.validateWorkflowVersion('wf-compete-demo', '1.0.0');
    dispatcher.publishWorkflowVersion('wf-compete-demo', '1.0.0');

    // 1. judge_best selects 'deep'
    const judgeStarted = await dispatcher.startWorkflowRun('wf-compete-demo', {
      version: '1.0.0',
      inputs: { topic: 'Fix race condition' },
      placementCandidates,
      nodePoolsByNodeId,
      stageExecutorOverride: async ({ node }) => {
        if (node.id === 'solve::fast') {
          return { status: 'succeeded', output: { answer: 'Quick mutex' }, summary: 'Fast ok' };
        }
        if (node.id === 'solve::deep') {
          return { status: 'succeeded', output: { answer: 'CAS atomic fix' }, summary: 'Deep ok' };
        }
        if (node.id === 'solve::judge') {
          return {
            status: 'succeeded',
            output: { winner_id: 'deep', rationale: 'Avoids deadlock and handles retries' },
            summary: 'Selected deep',
          };
        }
        return { status: 'failed', errorCode: 'unexpected', errorMessage: `Unexpected node ${node.id}` };
      },
    });
    const judgeRun = await dispatcher.waitForWorkflowRun(judgeStarted.runId, 10);
    assert.ok(judgeRun);
    assert.equal(judgeRun.status, 'succeeded');
    const solveOut = judgeRun.stages['solve']?.output as Record<string, unknown>;
    assert.equal(solveOut['answer'], 'CAS atomic fix');
    const meta = solveOut['_compete'] as { winnerCandidateId: string; judgeRationale: string };
    assert.equal(meta.winnerCandidateId, 'deep');
    assert.match(meta.judgeRationale, /deadlock/);

    // 2. first_verified with maxConcurrent=1 stops after first verified candidate
    const firstDef: WorkflowDefinitionV1 = {
      ...baseDef,
      workflowId: 'wf-compete-first',
      nodes: [
        {
          ...baseDef.nodes[0]!,
          competeConfig: {
            selectionStrategy: 'first_verified',
            maxConcurrent: 1,
            candidates: [
              { id: 'c1', roleId: 'coding/implementer' },
              { id: 'c2', roleId: 'coding/reviewer' },
            ],
          },
        },
      ],
    };
    dispatcher.createWorkflowDraft(firstDef, '1.0.0');
    dispatcher.validateWorkflowVersion('wf-compete-first', '1.0.0');
    dispatcher.publishWorkflowVersion('wf-compete-first', '1.0.0');
    const invoked: string[] = [];
    const firstStarted = await dispatcher.startWorkflowRun('wf-compete-first', {
      version: '1.0.0',
      inputs: { topic: 'Simple fix' },
      placementCandidates,
      nodePoolsByNodeId,
      stageExecutorOverride: async ({ node }) => {
        invoked.push(node.id);
        return {
          status: 'succeeded',
          output: { answer: 'First verified answer' },
          verificationResult: makeVerification(true, 'Verified ok'),
        };
      },
    });
    const firstRun = await dispatcher.waitForWorkflowRun(firstStarted.runId, 10);
    assert.ok(firstRun);
    assert.equal(firstRun.status, 'succeeded');
    assert.deepEqual(invoked, ['solve::c1']);

    // 3. synthesize combines multiple candidates
    const synthDef: WorkflowDefinitionV1 = {
      ...baseDef,
      workflowId: 'wf-compete-synth',
      nodes: [
        {
          ...baseDef.nodes[0]!,
          competeConfig: {
            selectionStrategy: 'synthesize',
            judgeRoleId: 'coding/reviewer',
            candidates: [
              { id: 'a', roleId: 'coding/implementer' },
              { id: 'b', roleId: 'coding/reviewer' },
            ],
          },
        },
      ],
    };
    dispatcher.createWorkflowDraft(synthDef, '1.0.0');
    dispatcher.validateWorkflowVersion('wf-compete-synth', '1.0.0');
    dispatcher.publishWorkflowVersion('wf-compete-synth', '1.0.0');
    const synthStarted = await dispatcher.startWorkflowRun('wf-compete-synth', {
      version: '1.0.0',
      inputs: { topic: 'Design doc' },
      placementCandidates,
      nodePoolsByNodeId,
      stageExecutorOverride: async ({ node }) => {
        if (node.id === 'solve::a') return { status: 'succeeded', output: { answer: 'Part A' } };
        if (node.id === 'solve::b') return { status: 'succeeded', output: { answer: 'Part B' } };
        if (node.id === 'solve::synthesizer') {
          return { status: 'succeeded', output: { answer: 'Merged Part A + Part B' } };
        }
        return { status: 'failed' };
      },
    });
    const synthRun = await dispatcher.waitForWorkflowRun(synthStarted.runId, 10);
    assert.ok(synthRun);
    assert.equal(synthRun.status, 'succeeded');
    assert.equal(
      (synthRun.stages['solve']?.output as Record<string, unknown>)['answer'],
      'Merged Part A + Part B',
    );
  } finally {
    cleanup();
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});

test('P36.2 Maker-Checker quality gate rework injects structured blocking feedback into reset stage', async () => {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const { dispatcher, cleanup } = createIsolatedDispatcher();
  try {
    await dispatcher.init();
    const localNodeId = dispatcher.nodeFederation.localNodeId;
    const placementCandidates = [makeSyntheticCapabilityCandidate({ nodeId: localNodeId })];
    const nodePoolsByNodeId = { [localNodeId]: ['local', 'default'] };

    const def: WorkflowDefinitionV1 = {
      schemaVersion: 1,
      workflowId: 'wf-maker-checker',
      name: 'Maker Checker',
      owner: 'test',
      description: 'Rework feedback injection',
      tags: ['p36'],
      compatibility: {},
      maxParallel: 2,
      inputSchema: { fields: { draft_topic: { type: 'string', required: true } } },
      outputSchema: { fields: {} },
      permissionRequirements: { maxTier: 'read' },
      placement: { scope: 'fleet_portable', strategy: 'single_node', roleReadinessPolicy: 'off' },
      failurePolicy: 'stop',
      nodes: [
        {
          id: 'maker',
          kind: 'agent',
          dependsOn: [],
          roleId: 'copywriting/drafter',
          taskPrompt: 'Write copy for {{inputs.draft_topic}}',
        },
        {
          id: 'critic_gate',
          kind: 'quality_gate',
          dependsOn: ['maker'],
          qualityGateValidatorIds: ['maker'],
          qualityGatePolicy: {
            gateId: 'copy_quality',
            requireTechnicalValidity: true,
            requireContentQuality: true,
            minContentQualityScore: 0.8,
            maxReworkIterations: 2,
            reworkTargetStageIds: ['maker'],
          },
        },
      ],
    };
    dispatcher.createWorkflowDraft(def, '1.0.0');
    dispatcher.validateWorkflowVersion('wf-maker-checker', '1.0.0');
    dispatcher.publishWorkflowVersion('wf-maker-checker', '1.0.0');

    let makerAttempts = 0;
    const seenFeedbacks: unknown[] = [];
    const started = await dispatcher.startWorkflowRun('wf-maker-checker', {
      version: '1.0.0',
      inputs: { draft_topic: 'KestrelDock' },
      placementCandidates,
      nodePoolsByNodeId,
      stageExecutorOverride: async ({ node, run: liveRun }) => {
        if (node.id === 'maker') {
          makerAttempts += 1;
          seenFeedbacks.push(liveRun.stages['maker']?.reworkFeedback ?? null);
          if (makerAttempts === 1) {
            return {
              status: 'succeeded',
              output: {
                text: 'Draft v1',
                verificationResult: makeVerification(false, 'Missing concrete metrics'),
                semanticEvaluation: {
                  score: 0.4,
                  status: 'failed',
                  summary: 'Draft lacks concrete metrics and examples',
                },
              },
              verificationResult: makeVerification(false, 'Missing concrete metrics'),
            };
          }
          return {
            status: 'succeeded',
            output: {
              text: 'Draft v2 with metrics',
              verificationResult: makeVerification(true, 'Passed all checks'),
              semanticEvaluation: {
                score: 0.95,
                status: 'passed',
                summary: 'Meets all clarity and metric requirements',
              },
            },
            verificationResult: makeVerification(true, 'Passed all checks'),
          };
        }
        return null;
      },
    });
    const run = await dispatcher.waitForWorkflowRun(started.runId, 10);
    assert.ok(run);
    assert.equal(run.status, 'succeeded');
    assert.equal(makerAttempts, 2);
    assert.equal(seenFeedbacks[0], null);
    const fb = seenFeedbacks[1] as { round: number; fromGateId: string; blockingReasons: string[] } | null;
    assert.ok(fb, 'Second maker attempt must receive structured reworkFeedback');
    assert.equal(fb.round, 1);
    assert.equal(fb.fromGateId, 'copy_quality');
    assert.ok(fb.blockingReasons.length > 0);
  } finally {
    cleanup();
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});

test('P36.3 computeCompetitionQualityBonuses weights eligible routing candidates without overriding hard guards', () => {
  const bonuses = computeCompetitionQualityBonuses([
    { agentId: 'alpha', won: true },
    { agentId: 'alpha', won: true },
    { agentId: 'alpha', won: true },
    { agentId: 'beta', won: false },
    { agentId: 'beta', won: false },
    { agentId: 'beta', won: false },
    { agentId: 'single-sample', won: true },
  ]);
  assert.ok((bonuses['alpha'] ?? 0) > 0);
  assert.ok((bonuses['beta'] ?? 0) < 0);
  assert.equal(bonuses['single-sample'], undefined);

  const makeProfile = (id: string): AgentCapabilityProfile =>
    ({
      schema_version: 1,
      agent: { id, version: '1.0.0', enabled: true, effective_enabled: true, role: 'coding/reviewer' },
      role: { id: 'coding/reviewer', group: 'coding', enabled: true, permission_tier: 'read', data_policy: 'local_only' },
      declared: {
        tools: { built_in: ['fs_read'], mcp: [] },
        backend: {
          name: 'local',
          model_id: 'm1',
          max_context_tokens: 32768,
          max_output_tokens: 4096,
          supports_vision: false,
        },
      },
      verified: {
        built_in_tools: { allowed: ['fs_read'], denied: [] },
        mcp_tools: { status: 'verified', allowed: [], denied: [] },
        backend: { status: 'verified', model_available: true, reason_code: null },
        context_limits: { observed_context_tokens: 32768 },
      },
      compatibility: { compatible: true, reason: null },
    }) as unknown as AgentCapabilityProfile;

  const plan = planAgentRoute(
    [makeProfile('beta'), makeProfile('alpha')],
    {
      task_class: 'coding/reviewer',
      required_tools: [],
      required_mcp_tools: [],
      allow_partial: false,
      verify: false,
    },
    { qualityBonusByAgentId: bonuses },
  );
  assert.equal(plan.selected_agent_id, 'alpha');
});
