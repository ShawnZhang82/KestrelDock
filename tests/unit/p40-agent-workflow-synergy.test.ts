import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import {
  validateWorkflowDefinitionV1,
  type WorkflowDefinitionV1,
} from '../../dispatcher/pro/workflow-definition.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { renderAgentStudioClientScript } from '../../dispatcher/web/ui/views/agent-studio.js';
import { renderCommandCenterClientScript } from '../../dispatcher/web/ui/views/command-center.js';
import { renderWorkflowsClientScript } from '../../dispatcher/web/ui/views/workflows.js';
import { makeSyntheticCapabilityCandidate } from '../helpers/workflow-harness.js';

const PROJECT_ROOT = path.resolve(process.cwd());

function createIsolatedDispatcher() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p40-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseCfg.paths,
    userDataDir: dir,
    runsDir: path.join(dir, 'runs'),
    outputsDir: path.join(dir, 'outputs'),
    conversationsDir: path.join(dir, 'conversations'),
    workspacesDir: path.join(dir, 'workspaces'),
    agentsFile: path.join(dir, 'agents.yaml'),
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
    dir,
    dispatcher,
    cleanup: () => {
      dispatcher.shutdown();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('P40.1 Cross-node Blackboard snapshot injection, Hub CAS merge with namespace enforcement & Workflow->Agent memory consolidation', async () => {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const { dispatcher, cleanup } = createIsolatedDispatcher();
  try {
    await dispatcher.init();
    const localNodeId = dispatcher.nodeFederation.localNodeId;
    const placementCandidates = [makeSyntheticCapabilityCandidate({ nodeId: localNodeId })];
    const nodePoolsByNodeId = { [localNodeId]: ['local', 'default'] };

    dispatcher.upsertAgent({
      id: 'p40_wf_agent',
      role: 'coding/reviewer',
      chat_exposure: 'subagent',
      persona_overlay: 'Capture architectural decisions carefully.',
      memory_namespace: 'agent:p40_wf_agent',
    });

    const wfDef: WorkflowDefinitionV1 = {
      schemaVersion: 1,
      workflowId: 'p40-bb-mem-wf',
      name: 'P40 Blackboard & Memory Test',
      owner: 'test',
      description: 'Verify Hub CAS blackboard merge and workflow->agent memory consolidation',
      tags: ['p40'],
      compatibility: {},
      maxParallel: 1,
      inputSchema: { fields: { topic: { type: 'string', required: true } } },
      outputSchema: { fields: {} },
      permissionRequirements: { maxTier: 'read' },
      placement: { scope: 'fleet_portable', strategy: 'single_node', roleReadinessPolicy: 'off' },
      failurePolicy: 'stop',
      nodes: [
        {
          id: 'allowed_write',
          kind: 'agent',
          dependsOn: [],
          agentId: 'p40_wf_agent',
          blackboardWriteNamespaces: ['decisions'],
          taskPrompt: 'Analyze {{inputs.topic}}',
        },
        {
          id: 'forbidden_write',
          kind: 'agent',
          dependsOn: ['allowed_write'],
          agentId: 'p40_wf_agent',
          blackboardWriteNamespaces: ['decisions'],
          taskPrompt: 'Attempt forbidden namespace write',
        },
      ],
    };
    dispatcher.createWorkflowDraft(wfDef, '1.0.0');
    dispatcher.validateWorkflowVersion('p40-bb-mem-wf', '1.0.0');
    dispatcher.publishWorkflowVersion('p40-bb-mem-wf', '1.0.0');

    const started = await dispatcher.startWorkflowRun('p40-bb-mem-wf', {
      version: '1.0.0',
      inputs: { topic: 'Zero-trust federation' },
      placementCandidates,
      nodePoolsByNodeId,
      stageExecutorOverride: async ({ node }) => {
        if (node.id === 'allowed_write') {
          return {
            status: 'succeeded',
            summary: 'Adopted mTLS + short-lived grants.',
            output: {
              summary: 'Adopted mTLS + short-lived grants.',
              blackboard_patches: { 'decisions.auth_model': 'mtls_short_grants' },
              memory_updates: { auth_standard: 'Always require short-lived HMAC grants' },
              cursor_updates: { last_reviewed_topic: 'zero_trust' },
            },
          };
        }
        return {
          status: 'succeeded',
          summary: 'Attempted unauthorized write.',
          output: {
            summary: 'Attempted unauthorized write.',
            blackboard_patches: { 'secrets.leak': 'should_be_blocked' },
          },
        };
      },
    });
    const finalRun = await dispatcher.waitForWorkflowRun(started.runId, 10);
    assert.ok(finalRun);
    assert.equal(finalRun.status, 'succeeded');

    // Verify allowed namespace merged via Hub CAS while forbidden namespace was blocked
    const bb = dispatcher.getWorkflowRunBlackboard(started.runId);
    assert.ok(bb);
    assert.equal(bb.version, 1);
    assert.equal(bb.data['decisions.auth_model'], 'mtls_short_grants');
    assert.equal(bb.data['secrets.leak'], undefined);

    const eventsRes = dispatcher.getWorkflowRunEvents(started.runId, 100, 0);
    assert.ok(eventsRes);
    assert.ok(eventsRes.events.some((e) => e.eventType === 'workflow_blackboard_patched'));
    assert.ok(eventsRes.events.some((e) => e.eventType === 'workflow_blackboard_patch_rejected'));

    // Verify Workflow -> Agent memory consolidation wrote semantic, cursor, and episodic entries
    const memEntries = dispatcher.listAgentMemoryEntries('agent:p40_wf_agent');
    const byKey = new Map(memEntries.map((e) => [e.entryKey, e]));
    assert.equal(byKey.get('auth_standard')?.kind, 'semantic');
    assert.equal(byKey.get('auth_standard')?.value, 'Always require short-lived HMAC grants');
    assert.equal(byKey.get('last_reviewed_topic')?.kind, 'cursor');
    assert.equal(byKey.get('last_reviewed_topic')?.value, 'zero_trust');
    assert.ok(memEntries.some((e) => e.kind === 'episodic' && e.entryKey.startsWith('wf_')));

    // Verify prepareRemoteDispatch injects read-only Blackboard snapshot & write contract to remote nodes
    let capturedRemoteArgs: Record<string, unknown> | null = null;
    await dispatcher.nodeFederation.saveNode({
      id: 'p40_remote_worker',
      title: 'P40 Remote Worker',
      url: 'https://p40-remote.internal',
      enabled: true,
      trust_zone: 'private_lan',
    });
    dispatcher.nodeFederation.callRemoteMcpTool = (async (
      _nodeId: string,
      _toolName: string,
      args: Record<string, unknown>,
    ) => {
      capturedRemoteArgs = args;
      return {
        run_id: 'remote_bb_run_1',
        role: String(args['role'] ?? ''),
        status: 'succeeded',
        summary: 'ok',
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        duration_ms: 5,
        cost_usd: 0,
      };
    }) as typeof dispatcher.nodeFederation.callRemoteMcpTool;

    await dispatcher.dispatchTask(
      {
        agent_id: 'p40_wf_agent',
        target_node: 'p40_remote_worker',
        task: 'Read the blackboard decision.',
      },
      {
        auditContext: { initiator: 'system', tenantId: null, platformOperator: true },
        blackboardContext: {
          workflowRunId: started.runId,
          stageId: 'remote_stage',
          writeNamespaces: ['decisions'],
        },
      },
    );
    assert.ok(capturedRemoteArgs);
    const remoteTask = String((capturedRemoteArgs as Record<string, unknown>)['task'] ?? '');
    assert.match(remoteTask, /Shared Workflow Blackboard \(Snapshot v1\)/);
    assert.match(remoteTask, /mtls_short_grants/);
    assert.match(remoteTask, /blackboard_patches/);
  } finally {
    cleanup();
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});

test('P40.2 invokeWorkflowForAgent enforces allowlist, published state, nesting depth, cycle guard & surfaces approval gate', async () => {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const { dispatcher, cleanup } = createIsolatedDispatcher();
  try {
    await dispatcher.init();

    const approvalWf: WorkflowDefinitionV1 = {
      schemaVersion: 1,
      workflowId: 'p40-gated-wf',
      name: 'P40 Approval Workflow',
      owner: 'test',
      description: 'Pauses immediately at approval gate',
      tags: ['p40'],
      compatibility: {},
      maxParallel: 1,
      inputSchema: { fields: { note: { type: 'string', required: false } } },
      outputSchema: { fields: {} },
      permissionRequirements: { maxTier: 'read' },
      placement: { scope: 'fleet_portable', strategy: 'single_node', roleReadinessPolicy: 'off' },
      failurePolicy: 'stop',
      nodes: [
        {
          id: 'gate1',
          kind: 'approval',
          dependsOn: [],
          approverPolicy: 'operator',
          taskPrompt: 'Approve release note: {{inputs.note}}',
        },
      ],
    };
    dispatcher.createWorkflowDraft(approvalWf, '1.0.0');
    dispatcher.validateWorkflowVersion('p40-gated-wf', '1.0.0');

    // Draft-only workflow not yet published
    dispatcher.upsertAgent({
      id: 'p40_coord_agent',
      role: 'coding/reviewer',
      allowed_workflows: ['p40-gated-wf'],
    });

    // 1. Unlisted workflow denied fail-closed
    const deniedUnlisted = await dispatcher.invokeWorkflowForAgent({
      agentId: 'p40_coord_agent',
      workflowId: 'some-other-wf',
      auditContext: { tenantId: null, platformOperator: true },
    });
    assert.equal(deniedUnlisted.ok, false);
    assert.equal(deniedUnlisted.errorCode, 'workflow_not_allowlisted');

    // 2. Unpublished draft denied fail-closed
    const deniedDraft = await dispatcher.invokeWorkflowForAgent({
      agentId: 'p40_coord_agent',
      workflowId: 'p40-gated-wf',
      auditContext: { tenantId: null, platformOperator: true },
    });
    assert.equal(deniedDraft.ok, false);
    assert.equal(deniedDraft.errorCode, 'workflow_not_published');

    // Publish workflow
    dispatcher.publishWorkflowVersion('p40-gated-wf', '1.0.0');

    // 3. Depth limit >= 2 denied fail-closed
    const deniedDepth = await dispatcher.invokeWorkflowForAgent({
      agentId: 'p40_coord_agent',
      workflowId: 'p40-gated-wf',
      auditContext: { tenantId: null, platformOperator: true, workflowNestingDepth: 2 },
    });
    assert.equal(deniedDepth.ok, false);
    assert.equal(deniedDepth.errorCode, 'workflow_nesting_depth_exceeded');

    // 4. Cycle detection denied fail-closed
    const deniedCycle = await dispatcher.invokeWorkflowForAgent({
      agentId: 'p40_coord_agent',
      workflowId: 'p40-gated-wf',
      auditContext: {
        tenantId: null,
        platformOperator: true,
        workflowNestingDepth: 1,
        workflowCallStack: ['p40-gated-wf'],
      },
    });
    assert.equal(deniedCycle.ok, false);
    assert.equal(deniedCycle.errorCode, 'workflow_recursion_cycle_blocked');

    // 5. Valid allowlisted published invocation pauses cleanly at awaiting_approval with approval_context
    const inv = await dispatcher.invokeWorkflowForAgent({
      agentId: 'p40_coord_agent',
      workflowId: 'p40-gated-wf',
      inputs: { note: 'v0.11.0 launch' },
      waitSeconds: 5,
      auditContext: { tenantId: null, platformOperator: true },
    });
    assert.equal(inv.ok, true);
    assert.equal(inv.status, 'awaiting_approval');
    assert.equal(inv.awaiting_approval_stage, 'gate1');
    assert.ok(inv.run_id);

    const statusCheck = await dispatcher.getWorkflowRunSummaryForAgent({ runId: inv.run_id });
    assert.equal(statusCheck.ok, true);
    assert.equal(statusCheck.status, 'awaiting_approval');
    assert.equal(statusCheck.awaiting_approval_stage, 'gate1');
  } finally {
    cleanup();
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});

test('P40.3 Workflow team stage validates config, blocks permission escalation fail-closed, and executes AgentTeamService', async () => {
  const prevDisable = process.env['KDK_DISABLE_SCHEDULER'];
  process.env['KDK_DISABLE_SCHEDULER'] = '1';
  const { dispatcher, cleanup } = createIsolatedDispatcher();
  try {
    await dispatcher.init();
    const localNodeId = dispatcher.nodeFederation.localNodeId;
    const placementCandidates = [makeSyntheticCapabilityCandidate({ nodeId: localNodeId })];
    const nodePoolsByNodeId = { [localNodeId]: ['local', 'default'] };

    // Schema validation rejects missing teamConfig
    const badTeamDef: WorkflowDefinitionV1 = {
      schemaVersion: 1,
      workflowId: 'p40-bad-team',
      name: 'Bad Team WF',
      owner: 'test',
      description: 'Missing teamConfig',
      tags: ['p40'],
      compatibility: {},
      maxParallel: 1,
      inputSchema: { fields: {} },
      outputSchema: { fields: {} },
      permissionRequirements: { maxTier: 'read' },
      placement: { scope: 'fleet_portable', strategy: 'single_node', roleReadinessPolicy: 'off' },
      failurePolicy: 'stop',
      nodes: [{ id: 'bad_t', kind: 'team', dependsOn: [], taskPrompt: 'Run team' }],
    };
    assert.equal(validateWorkflowDefinitionV1(badTeamDef).ok, false);

    // 1. Permission ceiling check:
    //    (a) BUG-019: publish/validate rejects write-tier team inside maxTier=read workflow BEFORE publish
    const writeTeam = dispatcher.agentTeams.createTeam({
      name: 'Write Squad',
      coordinationMode: 'collaborative',
      members: [{ memberId: 'm_write_1', label: 'Patcher', roleId: 'coding/writer' }],
    });
    const privWf: WorkflowDefinitionV1 = {
      ...badTeamDef,
      workflowId: 'p40-priv-team-wf',
      name: 'Priv Team WF',
      nodes: [
        {
          id: 'run_write_team',
          kind: 'team',
          dependsOn: [],
          teamConfig: { teamId: writeTeam.teamId },
          taskPrompt: 'Attempt to run write team inside read-only workflow',
        },
      ],
    };
    assert.equal(validateWorkflowDefinitionV1(privWf).ok, true);
    dispatcher.createWorkflowDraft(privWf, '1.0.0');
    assert.throws(
      () => dispatcher.validateWorkflowVersion('p40-priv-team-wf', '1.0.0'),
      /exceeding workflow maxTier/,
    );

    //    (b) Defense-in-depth runtime check: if a team is mutated to add a write member AFTER publish,
    //        executeTeamStage STILL fails closed with team_permission_tier_exceeded!
    const mutableTeam = dispatcher.agentTeams.createTeam({
      name: 'Mutable Squad',
      coordinationMode: 'collaborative',
      members: [{ memberId: 'm_mut_1', label: 'Reviewer', roleId: 'coding/reviewer' }],
    });
    const mutWf: WorkflowDefinitionV1 = {
      ...badTeamDef,
      workflowId: 'p40-mut-team-wf',
      name: 'Mutable Team WF',
      nodes: [
        {
          id: 'run_mut_team',
          kind: 'team',
          dependsOn: [],
          teamConfig: { teamId: mutableTeam.teamId },
          taskPrompt: 'Run mutable team',
        },
      ],
    };
    dispatcher.createWorkflowDraft(mutWf, '1.0.0');
    dispatcher.validateWorkflowVersion('p40-mut-team-wf', '1.0.0');
    dispatcher.publishWorkflowVersion('p40-mut-team-wf', '1.0.0');
    // Escalate team member AFTER workflow was published
    dispatcher.agentTeams.updateTeam(mutableTeam.teamId, {
      members: [{ memberId: 'm_mut_2', label: 'Escalated', roleId: 'coding/writer' }],
    });

    const privStart = await dispatcher.startWorkflowRun('p40-mut-team-wf', {
      version: '1.0.0',
      inputs: {},
      placementCandidates,
      nodePoolsByNodeId,
    });
    const privEnd = await dispatcher.waitForWorkflowRun(privStart.runId, 10);
    assert.ok(privEnd);
    assert.equal(privEnd.status, 'failed');
    assert.equal(privEnd.stages['run_mut_team']?.errorCode, 'team_permission_tier_exceeded');

    // 2. Valid read-only team executes cleanly through AgentTeamService & merges blackboard_patches
    const readTeam = dispatcher.agentTeams.createTeam({
      name: 'Review Debate Squad',
      coordinationMode: 'collaborative',
      members: [{ memberId: 'm_read_1', label: 'Reviewer', roleId: 'coding/reviewer' }],
    });
    // Stub runTeamTask on agentTeams for hermetic deterministic execution
    dispatcher.agentTeams.runTeamTask = (async (teamId: string) => ({
      teamRunId: 'trun_p40_mock_1',
      mode: 'single_team' as const,
      threadId: null,
      prompt: 'test',
      teamIds: [teamId],
      judgeAgentId: null,
      judgeRoleId: null,
      rubric: [],
      status: 'succeeded' as const,
      results: {
        [teamId]: {
          teamId,
          teamName: 'Review Debate Squad',
          coordinationMode: 'collaborative' as const,
          status: 'succeeded' as const,
          finalSummary: 'Team consensus: approve with rate limit.',
          finalOutput: null,
          durationMs: 15,
          memberResults: [
            {
              memberId: 'm1',
              label: 'Reviewer',
              agentId: null,
              roleId: 'coding/reviewer',
              responsibility: 'Security review',
              taskRunId: 'run_mock_1',
              status: 'succeeded',
              summary: 'Approve with rate limit.',
              output: { blackboard_patches: { 'team.verdict': 'approve_with_rate_limit' } },
              durationMs: 10,
            },
          ],
        },
      },
      judgeVerdict: null,
      humanWinnerTeamId: null,
      humanWinnerNote: null,
      tenantId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    })) as typeof dispatcher.agentTeams.runTeamTask;

    const okWf: WorkflowDefinitionV1 = {
      ...badTeamDef,
      workflowId: 'p40-ok-team-wf',
      name: 'Read Team WF',
      nodes: [
        {
          id: 'team_review',
          kind: 'team',
          dependsOn: [],
          teamConfig: { teamId: readTeam.teamId, modeOverride: 'debate' },
          blackboardWriteNamespaces: ['team'],
          taskPrompt: 'Debate release readiness.',
        },
      ],
    };
    dispatcher.createWorkflowDraft(okWf, '1.0.0');
    dispatcher.validateWorkflowVersion('p40-ok-team-wf', '1.0.0');
    dispatcher.publishWorkflowVersion('p40-ok-team-wf', '1.0.0');

    const okStart = await dispatcher.startWorkflowRun('p40-ok-team-wf', {
      version: '1.0.0',
      inputs: {},
      placementCandidates,
      nodePoolsByNodeId,
    });
    const okEnd = await dispatcher.waitForWorkflowRun(okStart.runId, 10);
    assert.ok(okEnd);
    assert.equal(okEnd.status, 'succeeded');
    assert.equal(okEnd.stages['team_review']?.output?.['teamRunId'], 'trun_p40_mock_1');
    const okBb = dispatcher.getWorkflowRunBlackboard(okStart.runId);
    assert.equal(okBb?.data['team.verdict'], 'approve_with_rate_limit');
  } finally {
    cleanup();
    if (prevDisable === undefined) delete process.env['KDK_DISABLE_SCHEDULER'];
    else process.env['KDK_DISABLE_SCHEDULER'] = prevDisable;
  }
});

test('P40.4 Updated Agent Studio, Command Center, and Workflows UI client scripts compile cleanly', () => {
  assert.doesNotThrow(() => new Function(renderAgentStudioClientScript()));
  assert.doesNotThrow(() => new Function(renderCommandCenterClientScript()));
  assert.doesNotThrow(() => new Function(renderWorkflowsClientScript()));
});
