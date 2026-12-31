import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { SubagentProposalService } from '../../dispatcher/core/subagent-proposal-service.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/index.js';
import { createRuntimeDispatcher } from '../../dispatcher/runtime.js';

const PROJECT_ROOT = process.cwd();

async function setupProDispatcher() {
  const prevPi = process.env['KESTRELDOCK_PI_BIN'];
  process.env['KESTRELDOCK_PI_BIN'] = '';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-proposal-inherit-'));
  const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });
  const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
  const d = createRuntimeDispatcher(
    { projectRoot: PROJECT_ROOT },
    {
      config: {
        ...baseCfg,
        paths: {
          ...baseCfg.paths,
          userDataDir: tmpDir,
          runsDir: path.join(tmpDir, 'runs'),
          workspacesDir: path.join(tmpDir, 'workspaces'),
          projectsDir: path.join(tmpDir, 'projects'),
          outputsDir: path.join(tmpDir, 'outputs'),
          sqliteDb: path.join(tmpDir, 'state.sqlite'),
          nodesFile: path.join(tmpDir, 'nodes.yaml'),
        },
        security: { ...baseCfg.security, lightweightToolRunner: false },
      },
      stateStore: store,
      executionFabric: new ProAgentExecutionFabric(),
    },
  ) as KestrelDockDispatcher;
  await d.init();
  return {
    d,
    store,
    tmpDir,
    cleanup: () => {
      d.shutdown();
      if (prevPi === undefined) delete process.env['KESTRELDOCK_PI_BIN'];
      else process.env['KESTRELDOCK_PI_BIN'] = prevPi;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test('user-approved subagent proposal from read-only assistant is not blocked by parent contract inheritance', async () => {
  const ctx = await setupProDispatcher();
  try {
    const parentRole = ctx.d.registry.get('general/researcher')!;
    const fabric = new ProAgentExecutionFabric();
    const parentContract = fabric.resolveAndFreezeContract({
      legacyRequest: { role: 'general/researcher', task: 'parent task' },
      role: parentRole,
      defaultContractId: 'ctr_parent_researcher',
    });
    assert.equal(parentContract.ok, true);
    const parentRunId = 'run_parent_tetris';
    ctx.store.createTask({
      runId: parentRunId,
      batchId: null,
      role: parentRole.name,
      task: '帮我做一份html格式的俄罗斯方块游戏',
      requestJson: JSON.stringify({ role: parentRole.id, task: 'parent' }),
      affinityKey: 'test-parent',
      priority: 0,
      auditContext: {
        traceId: 'trace_tetris', correlationId: 'corr_parent_tetris', initiator: 'web_api',
        initiatorId: 'dashboard', tenantId: null, platformOperator: true, originNodeId: null, parentRunId: null,
      },
      taskContract: parentContract.record,
      maxRetries: 0,
      timeoutSeconds: 600,
      sourceWorkspace: ctx.tmpDir,
    });
    ctx.store.transitionStatus(parentRunId, 'succeeded', { summary: '已生成执行方案' });

    ctx.store.createSubagentProposal({
      proposalId: 'sp_tetris_approve',
      threadId: 'chat_tetris_1',
      parentRunId,
      parentAgentId: 'general-assistant',
      parentRole: 'general/researcher',
      policy: 'auto_review',
      reason: 'writer needs confirmation',
      items: [{
        itemId: 'it_w', kind: 'agent', agentId: 'builtin:coding/writer', instanceId: null,
        role: 'coding/writer', label: 'writer', task: 'Create single-file tetris.html', runId: null,
      }],
      originalRequest: '帮我做一份html格式的俄罗斯方块游戏',
      workspace: ctx.tmpDir,
    });

    let childRunId = '';
    const svc = new SubagentProposalService({
      stateStore: ctx.store,
      roleRegistry: ctx.d.registry,
      dispatchTask: async (req, opts) => {
        if (req['role'] === 'coding/writer') {
          const started = await ctx.d.dispatchTask(req, opts);
          childRunId = started.run_id;
          const cancelled = await ctx.d.cancelTask(started.run_id);
          return { run_id: started.run_id, status: cancelled?.status ?? 'cancelled', summary: 'cancelled after creation' };
        }
        const synId = 'run_syn_tetris_done';
        ctx.store.createTask({
          runId: synId, batchId: null, role: 'researcher', task: 'synth',
          requestJson: '{}', affinityKey: 'syn', priority: 0,
          auditContext: { traceId: 't', correlationId: 'syn_c', initiator: 'system', initiatorId: 'test', tenantId: null, originNodeId: null, parentRunId: null },
          maxRetries: 0, timeoutSeconds: 60, sourceWorkspace: ctx.tmpDir,
        });
        ctx.store.transitionStatus(synId, 'succeeded', { summary: '子代理补丁已生成' });
        return { run_id: synId, status: 'succeeded', summary: '子代理补丁已生成' };
      },
    });

    await svc.decide('sp_tetris_approve', 'approve');
    await svc.waitForIdle('sp_tetris_approve', 15_000);

    const prop = ctx.store.getSubagentProposal('sp_tetris_approve');
    assert.equal(prop?.status, 'completed', `proposal failed unexpectedly: ${prop?.error ?? ''}`);
    assert.ok(childRunId, 'child task must have been created');
    const child = ctx.store.getTask(childRunId);
    assert.ok(child);
    assert.equal(child.auditContext?.parentRunId, parentRunId, 'parentRunId lineage preserved');
    assert.ok(child.taskContract?.contractJson, 'child task has frozen contract');
    const childContract = JSON.parse(child.taskContract.contractJson) as {
      permissionScope: { maxTier: string; writeAccess: string; allowedTools?: string[] };
      budget: { maxWallTimeMs: number };
    };
    assert.equal(childContract.permissionScope.maxTier, 'execute');
    assert.equal(childContract.permissionScope.writeAccess, 'isolated_worktree');
    assert.ok(childContract.permissionScope.allowedTools?.includes('write'));
    assert.ok(childContract.budget.maxWallTimeMs >= 900_000, 'child keeps its own Role timeout budget');
  } finally {
    ctx.cleanup();
  }
});

test('explicit external child task_contract widening parent is STILL rejected without internal flag', async () => {
  const ctx = await setupProDispatcher();
  try {
    const parentRole = ctx.d.registry.get('general/researcher')!;
    const childRole = ctx.d.registry.get('coding/writer')!;
    const fabric = new ProAgentExecutionFabric();
    const parentContract = fabric.resolveAndFreezeContract({
      legacyRequest: { role: 'general/researcher', task: 'parent' }, role: parentRole, defaultContractId: 'ctr_p_ext',
    });
    assert.equal(parentContract.ok, true);
    const parentRunId = 'run_parent_ext';
    ctx.store.createTask({
      runId: parentRunId, batchId: null, role: parentRole.name, task: 'parent',
      requestJson: '{}', affinityKey: 'p', priority: 0,
      auditContext: { traceId: 't', correlationId: 'c_ext', initiator: 'web_api', initiatorId: 'u', tenantId: null, originNodeId: null, parentRunId: null },
      taskContract: parentContract.record, maxRetries: 0, timeoutSeconds: 600, sourceWorkspace: ctx.tmpDir,
    });
    const childOwn = fabric.resolveAndFreezeContract({
      legacyRequest: { role: childRole.id, task: 'child' }, role: childRole, defaultContractId: 'ctr_child_wider',
    });
    assert.equal(childOwn.ok, true);

    await assert.rejects(
      () => ctx.d.dispatchTask(
        { role: childRole.id, task: 'wider explicit contract', task_contract: JSON.parse(childOwn.record.contractJson), inputs: { workspace: ctx.tmpDir } },
        { auditContext: { parentRunId, correlationId: 'c_child_ext' } },
      ),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'child_contract_escalation',
    );
  } finally {
    ctx.cleanup();
  }
});

test('Core fallback assistant delegation opts pass skipParentContractInheritance with lineage preserved', async () => {
  const { createRuntimeDelegationHook } = await import('../../dispatcher/core/dispatcher/delegation-runtime.js');
  const entry = {
    id: 'builtin:coding/writer', role: 'coding/writer', description: 'writer', source: 'builtin_role',
    chat_exposure: 'subagent', effective_enabled: true, data_policy: 'local_only',
  };
  const childRole = {
    id: 'coding/writer', data_policy: 'local_only', permission_tier: 'execute', write_access: 'isolated_worktree',
    sandbox_profile: 'worktree_rw_no_net', adapter: 'generic_agent',
  };
  const captured: Array<{ req: Record<string, unknown>; opts: Record<string, unknown> }> = [];
  const { hook } = createRuntimeDelegationHook({
    runId: 'run_parent_core',
    agentRegistry: { getAgent: (id: string) => (id === entry.id ? (entry as never) : undefined), listAgents: () => [entry as never] },
    roleRegistry: { resolve: () => childRole as never } as never,
    stateStore: { getTask: () => undefined, listChildTasks: () => [] } as never,
    mode: 'subagents_only',
    allowedSubagents: [entry.id],
    parentDataPolicy: 'local_only',
    subagentPolicy: 'auto_all',
    dispatchChildTaskFn: async (req, opts) => {
      captured.push({ req, opts });
      return { run_id: 'child_core_1', status: 'succeeded', summary: 'ok' };
    },
  });
  const out = await hook.delegateSubtask({ targetAgentId: entry.id, task: 'write tetris.html' });
  assert.equal(out.ok, true);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.opts['skipParentContractInheritance'], true);
  assert.equal((captured[0]!.opts['auditContext'] as Record<string, unknown>)['parentRunId'], 'run_parent_core');
});
