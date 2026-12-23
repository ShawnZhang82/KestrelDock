import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import type { FleetReadinessAdvisoryProposalV1 } from '../../dispatcher/core/operation-proposals.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/agent-execution-fabric.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';

const PROJECT_ROOT = path.resolve(process.cwd());

async function createTestDispatcher(withProWorkflow: boolean) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p28-int-'));
  const baseConfig = loadConfig({ projectRoot: PROJECT_ROOT });
  const paths = {
    ...baseConfig.paths,
    userDataDir: tmpDir,
    runsDir: path.join(tmpDir, 'runs'),
    outputsDir: path.join(tmpDir, 'outputs'),
    conversationsDir: path.join(tmpDir, 'conversations'),
    workspacesDir: path.join(tmpDir, 'workspaces'),
    nodesFile: path.join(tmpDir, 'nodes.yaml'),
    gatewayFile: path.join(tmpDir, 'gateway.yaml'),
    sqliteDb: path.join(tmpDir, 'state.sqlite'),
  };
  const dispatcher = new KestrelDockDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: { ...baseConfig, paths },
      stateStore: new StateStore(paths.sqliteDb, paths.runsDir),
      platform: createGenericPlatformProvider(),
      ...(withProWorkflow
        ? {
            executionFabric: new ProAgentExecutionFabric(),
            workflowPlatform: new ProWorkflowPlatformEngine(),
          }
        : {}),
    },
  );
  await dispatcher.init();
  return {
    dispatcher,
    cleanup: async () => {
      dispatcher.shutdown();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

test('P28.2: runEphemeralDag bridges onto P15 via WorkflowPlatformHook on Pro without polluting formal catalog, and falls back to Core P11.4 when Pro is disabled', async () => {
  const spec = {
    version: 1,
    name: 'p28-ephemeral-smoke',
    max_parallel: 2,
    failure_policy: 'stop',
    nodes: [
      {
        id: 'step_a',
        task: 'Echo step A',
        agent_id: 'builtin:general/tool_runner',
        inputs: { tool: 'shell_exec', tool_args: { command: 'echo P28_A' } },
        depends_on: [],
      },
      {
        id: 'step_b',
        task: 'Echo step B',
        agent_id: 'builtin:general/tool_runner',
        inputs: { tool: 'shell_exec', tool_args: { command: 'echo P28_B' } },
        depends_on: ['step_a'],
      },
    ],
  };

  // 1. Pro enabled -> executes via P15 ephemeral run
  const proEnv = await createTestDispatcher(true);
  try {
    const res = await proEnv.dispatcher.runEphemeralDag(spec);
    assert.equal(res.engine, 'p15_ephemeral');
    assert.ok(res.run.workflowId.startsWith('eph_'));
    assert.equal(res.run.pinnedVersion, '0.0.0-ephemeral');
    // Formal catalog remains clean
    assert.equal(proEnv.dispatcher.listWorkflowCatalog().length, 0);

    const finished = await proEnv.dispatcher.waitForWorkflowRun(res.run.runId, 15);
    assert.ok(finished);
    assert.equal(finished.status, 'succeeded');
    assert.equal(finished.stages['step_a']?.kind, 'worker_tool');
    assert.equal(finished.stages['step_b']?.status, 'succeeded');
  } finally {
    await proEnv.cleanup();
  }

  // 2. Pro disabled (Lite/Standard) -> falls back to Core P11.4
  const liteEnv = await createTestDispatcher(false);
  try {
    const res = await liteEnv.dispatcher.runEphemeralDag(spec);
    assert.equal(res.engine, 'core_p11');
    assert.ok(res.workflow?.workflowId.startsWith('wf_'));
    const finished = await liteEnv.dispatcher.waitForAgentWorkflow(res.workflow!.workflowId, 15);
    assert.ok(finished);
    assert.equal(finished.status, 'succeeded');
  } finally {
    await liteEnv.cleanup();
  }
});

test('P28.4: executeFleetReadinessProposal fails closed on advisory-only role/host proposals', async () => {
  const env = await createTestDispatcher(true);
  try {
    const blockedRoleProposal: FleetReadinessAdvisoryProposalV1 = {
      schemaVersion: 1,
      id: 'frp:wf1:node-a:missing_roles',
      generatedAt: new Date().toISOString(),
      validUntil: new Date(Date.now() + 60_000).toISOString(),
      status: 'proposed',
      source: { kind: 'fleet_readiness', workflowId: 'wf1', version: '1.0.0' },
      action: {
        kind: 'advisory_enable_role',
        targetNodeId: 'node-a',
        missingRoles: ['coding/reviewer'],
      },
      risk: {
        level: 'high',
        advisoryOnly: true,
        autoExecutableViaP24: false,
        requiresApprovalBeforeExecution: true,
        rationaleCode: 'advisory_only_local_role_policy_locked',
      },
      summary: 'Advisory only',
    };

    await assert.rejects(
      () => env.dispatcher.executeFleetReadinessProposal(blockedRoleProposal),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'advisory_only_remediation_blocked',
    );

    const blockedShellProposal: FleetReadinessAdvisoryProposalV1 = {
      ...blockedRoleProposal,
      id: 'frp:wf1:node-a:host_deps',
      action: {
        kind: 'advisory_install_host_dependency',
        targetNodeId: 'node-a',
        missingBinaries: ['ffmpeg'],
      },
      risk: {
        level: 'high',
        advisoryOnly: true,
        autoExecutableViaP24: false,
        requiresApprovalBeforeExecution: true,
        rationaleCode: 'advisory_only_no_remote_shell_install',
      },
    };

    await assert.rejects(
      () => env.dispatcher.executeFleetReadinessProposal(blockedShellProposal),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'advisory_only_remediation_blocked',
    );
  } finally {
    await env.cleanup();
  }
});
