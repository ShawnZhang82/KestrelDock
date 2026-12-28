import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createRuntimeDelegationHook } from '../../dispatcher/core/dispatcher/delegation-runtime.js';
import { GenericAgentAdapter } from '../../dispatcher/adapters/generic-agent.js';
import { buildEphemeralAgentEntry, type SubagentPolicy } from '../../dispatcher/core/subagent-instance.js';
import type { SubagentProposalItem } from '../../dispatcher/core/store/subagent-proposal-repository.js';
import type { RoleDefinition } from '../../dispatcher/core/types.js';

const PROJECT_ROOT = path.resolve(process.cwd());
const baseCfg = loadConfig({ projectRoot: PROJECT_ROOT });

async function makeHookEnv(t: test.TestContext, overrides: Record<string, unknown> = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-del-spec-'));
  const roles = RoleRegistry.load(PROJECT_ROOT, baseCfg.paths.rolesRegistry, {
    userRolesDir: path.join(dir, 'user-roles'),
    userSkillsDir: path.join(dir, 'user-skills'),
  });
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  const agentRegistry = new AgentRegistry(roles, path.join(dir, 'agents.yaml'));
  agentRegistry.setEphemeralAgentResolver((id) => {
    const rec = store.getSubagentInstance(id);
    return rec ? buildEphemeralAgentEntry({ instance: rec, roleRegistry: roles }) : undefined;
  });

  t.after(async () => {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const coreCalls: Array<{ req: Record<string, unknown>; opts: Record<string, unknown> }> = [];
  const proCalls: Array<Record<string, unknown>> = [];
  const proposals: Array<{ policy: string; reason: string; items: SubagentProposalItem[] }> = [];
  const tasksById: Record<string, { auditContext?: { parentRunId?: string | null } }> = {};
  let children: Array<{ status: string }> = [];

  const stateStoreStub = {
    getTask: (id: string) => tasksById[id],
    listChildTasks: () => children,
  };

  const make = (extra: Record<string, unknown> = {}) =>
    createRuntimeDelegationHook({
      runId: 'run_parent_1',
      agentRegistry,
      roleRegistry: roles,
      stateStore: stateStoreStub as never,
      mode: 'subagents_only',
      allowedSubagents: undefined,
      parentDataPolicy: 'local_only',
      threadId: 'chat_del_1',
      tenantId: null,
      subagentPolicy: 'auto_review' as SubagentPolicy,
      instanceStore: {
        create: (input) => store.createSubagentInstance(input),
        get: (id) => store.getSubagentInstance(id),
        markUsed: (id) => store.markSubagentInstanceUsed(id),
      },
      createProposal: (input) => {
        proposals.push(input);
        return { proposalId: `sp_mock_${proposals.length}` };
      },
      dispatchChildTaskFn: async (req: Record<string, unknown>, opts: Record<string, unknown>) => {
        coreCalls.push({ req, opts });
        return { run_id: `child_${coreCalls.length}`, status: 'succeeded', summary: 'core child ok' };
      },
      ...overrides,
      ...extra,
    });

  return {
    roles,
    store,
    agentRegistry,
    make,
    coreCalls,
    proCalls,
    proposals,
    tasksById,
    setChildren: (c: Array<{ status: string }>) => { children = c; },
  };
}

test('dynamic agent_spec on read-only local role auto-executes under auto_review without polluting candidates', async (t) => {
  const env = await makeHookEnv(t);
  const hook = env.make();
  const res = await hook.hook.delegateSubtask({
    agentSpec: { role: 'coding/scout', persona_overlay: 'Focus on auth call sites only', label: '认证调用面' },
    task: 'Find authentication call sites',
  });
  assert.equal(res.ok, true);
  assert.equal(res.decision, 'approved');
  assert.equal(env.coreCalls.length, 1);
  const childAgentId = String(env.coreCalls[0]?.req.agent_id);
  assert.ok(childAgentId.startsWith('sa_'), `expected sa_ instance id, got ${childAgentId}`);
  assert.equal(env.coreCalls[0]?.req.role, 'coding/scout');
  const inst = env.store.getSubagentInstance(childAgentId);
  assert.ok(inst);
  assert.equal(inst.baseRole, 'coding/scout');
  assert.equal(inst.threadId, 'chat_del_1');
  assert.equal(inst.runCount, 1);
  assert.equal(env.agentRegistry.getAgent(childAgentId)?.persona_overlay, 'Focus on auth call sites only');
  assert.ok(!hook.candidates.some((c) => c.id === childAgentId));
  assert.equal(env.proposals.length, 0);
});

test('tool_worker with shell_exec under auto_review creates proposal without running child; policy variants respected', async (t) => {
  const env = await makeHookEnv(t);
  const ro = env.make();
  const res = await ro.hook.delegateSubtask({
    agentSpec: { role: 'general/tool_runner', label: '批量执行脚本' },
    task: 'Run a batch shell script',
    inputs: { tool: 'shell_exec', tool_args: { command: 'echo batch' } },
  });
  assert.equal(res.ok, true);
  assert.equal(res.decision, 'proposed');
  assert.ok(res.proposalId);
  assert.equal(env.coreCalls.length, 0, 'no child task may start before user approval');
  assert.equal(env.proposals.length, 1);
  assert.ok(env.proposals[0]?.items[0]?.instanceId?.startsWith('sa_'));

  const alwaysAsk = env.make({ subagentPolicy: 'always_ask' });
  const askRes = await alwaysAsk.hook.delegateSubtask({
    agentSpec: { role: 'coding/scout' },
    task: 'readonly inspect',
  });
  assert.equal(askRes.decision, 'proposed');
  assert.equal(env.coreCalls.length, 0);

  const autoAll = env.make({ subagentPolicy: 'auto_all' });
  const allRes = await autoAll.hook.delegateSubtask({
    agentSpec: { role: 'general/tool_runner' },
    task: 'execute write-capable tool task',
  });
  assert.equal(allRes.decision, 'approved');
  assert.equal(env.coreCalls.length, 1);
});

test('existing instance_id can be reused within same thread only and enforces tenant/allowlist policy', async (t) => {
  const env = await makeHookEnv(t);
  const rec = env.store.createSubagentInstance({
    instanceId: 'sa_reuse_1',
    threadId: 'chat_del_1',
    originRunId: 'run_other',
    tenantId: null,
    baseRole: 'coding/scout',
    label: '复用审查员',
    spec: { role: 'coding/scout', persona_overlay: 'Initial review persona' },
  });

  const sameThread = env.make();
  const okRes = await sameThread.hook.delegateSubtask({ instanceId: rec.instanceId, task: 'Round 2 re-check' });
  assert.equal(okRes.ok, true);
  assert.equal(env.coreCalls.at(-1)?.req.agent_id, 'sa_reuse_1');

  const otherThread = env.make({ threadId: 'chat_other' });
  const crossRes = await otherThread.hook.delegateSubtask({ instanceId: rec.instanceId, task: 'x' });
  assert.equal(crossRes.ok, false);
  assert.equal(crossRes.errorCode, 'subagent_instance_forbidden');

  const viaTargetId = await otherThread.hook.delegateSubtask({ targetAgentId: rec.instanceId, task: 'x' });
  assert.equal(viaTargetId.errorCode, 'subagent_instance_forbidden');

  const nullThread = env.make({ threadId: null });
  const nullRes = await nullThread.hook.delegateSubtask({ instanceId: rec.instanceId, task: 'x' });
  assert.equal(nullRes.errorCode, 'subagent_instance_forbidden');

  const otherTenant = env.make({ tenantId: 'tenant_b' });
  const tenantRes = await otherTenant.hook.delegateSubtask({ instanceId: rec.instanceId, task: 'x' });
  assert.equal(tenantRes.errorCode, 'subagent_instance_forbidden');

  const allowedByRole = env.make({ allowedSubagents: ['coding/scout'] });
  const allowedRes = await allowedByRole.hook.delegateSubtask({ instanceId: rec.instanceId, task: 'again' });
  assert.equal(allowedRes.ok, true);

  const disallowed = env.make({ allowedSubagents: ['builtin:coding/reviewer'] });
  const deniedRes = await disallowed.hook.delegateSubtask({ instanceId: rec.instanceId, task: 'no' });
  assert.equal(deniedRes.errorCode, 'delegation_not_allowed');
});

test('dynamic delegation enforces parent data_policy and checks depth budget before creating instances', async (t) => {
  const env = await makeHookEnv(t);
  const beforeCount = env.store.listSubagentInstancesByThread('chat_del_1').length;

  const cloudSpec = env.make();
  const cloudRes = await cloudSpec.hook.delegateSubtask({
    agentSpec: { role: 'coding/scout', data_policy: 'cloud_allowed' },
    task: 'send to cloud',
  });
  assert.equal(cloudRes.errorCode, 'delegation_policy_denied');
  assert.equal(env.store.listSubagentInstancesByThread('chat_del_1').length, beforeCount);

  env.tasksById['run_parent_1'] = { auditContext: { parentRunId: 'p1' } };
  env.tasksById['p1'] = { auditContext: { parentRunId: 'p2' } };
  env.tasksById['p2'] = { auditContext: { parentRunId: null } };
  const depthRes = await env.make().hook.delegateSubtask({
    agentSpec: { role: 'coding/scout' },
    task: 'depth exceeded',
  });
  assert.equal(depthRes.errorCode, 'delegation_depth_exceeded');
  assert.equal(env.store.listSubagentInstancesByThread('chat_del_1').length, beforeCount);

  delete env.tasksById['run_parent_1'];
  env.setChildren(new Array(6).fill({ status: 'succeeded' }));
  const budgetRes = await env.make().hook.delegateSubtask({
    agentSpec: { role: 'coding/scout' },
    task: 'budget exceeded',
  });
  assert.equal(budgetRes.errorCode, 'delegation_budget_exceeded');
  assert.equal(env.store.listSubagentInstancesByThread('chat_del_1').length, beforeCount);
});

test('generic-agent subagents_only schema supports agent_spec/instance_id and passes proposed result compactly', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-generic-spec-'));
  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  try {
    const hookInputs: Array<Record<string, unknown>> = [];
    const toolResults: string[] = [];
    let capturedParams: Record<string, unknown> | undefined;
    let turn = 0;
    const fakeBackend = {
      name: 'mock',
      isLocal: true,
      chatCompletion: async (req: { tools?: Array<{ function: { name: string; parameters?: Record<string, unknown> } }>; messages?: Array<{ role: string; content?: string }> }) => {
        turn++;
        if (turn === 1) {
          capturedParams = req.tools?.find((t) => t.function.name === 'delegate_subtask')?.function.parameters;
        }
        for (const m of req.messages ?? []) {
          if (m.role === 'tool' && typeof m.content === 'string' && !toolResults.includes(m.content)) toolResults.push(m.content);
        }
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'c1', type: 'function', function: { name: 'delegate_subtask', arguments: JSON.stringify({ agent_spec: { role: 'coding/scout', persona_overlay: 'inspect auth' }, task: 'inspect auth' }) } }],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          };
        }
        if (turn === 2) {
          return {
            content: '',
            toolCalls: [{ id: 'c2', type: 'function', function: { name: 'delegate_subtask', arguments: JSON.stringify({ role: 'coding/scout', task: 'bypass attempt' }) } }],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          };
        }
        return { content: 'done', toolCalls: [], usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } };
      },
    };

    const adapter = new GenericAgentAdapter(store);
    await adapter.execute({
      runId: 'run_gen_spec',
      role: {
        id: 'general/researcher', name: 'researcher', group: 'general', description: 'r', permission_tier: 'read',
        data_policy: 'local_only', capability: 'general_research', max_turns: 4, soulContent: 'assist', skillContents: [],
        tools: [], mcp_tools: [], skills: [], enabled: true,
      } as unknown as RoleDefinition,
      request: { role: 'general/researcher', task: 'go' },
      workspace: { workdir: dir, mode: 'read_only', baseRevision: 'HEAD', isDirty: false, cleanup: async () => {} } as never,
      runDir: dir,
      artifactsDir: dir,
      prePipelineArtifacts: [],
      prePipelineSummaryText: '',
      backend: fakeBackend as never,
      capability: { capability: 'general_research', backend: 'mock', model_id: 'mock-model', adapter: 'generic_agent', reasoning_mode: 'off', max_context_tokens: 32768, max_output_tokens: 2048 } as never,
      structuredOutputMode: 'json_schema',
      delegation: {
        delegateSubtask: async (input: Record<string, unknown>) => {
          hookInputs.push(input);
          if (!input['agentSpec'] && !input['targetAgentId'] && !input['instanceId']) {
            return { ok: false, decision: 'denied' as const, errorCode: 'delegation_not_allowed', errorMessage: 'agent_id required' };
          }
          return { ok: true, decision: 'proposed' as const, proposalId: 'sp_from_hook', status: 'awaiting_user_confirmation' };
        },
      },
      delegationSubagentsOnly: true,
      delegationCandidates: [{ id: 'builtin:coding/scout', role: 'coding/scout', description: 'scout' }],
      timeoutMs: 30_000,
      signal: new AbortController().signal,
      onPid: () => {},
      onEvent: () => {},
    } as never);

    assert.deepEqual(capturedParams?.['required'], ['task']);
    const anyOf = capturedParams?.['anyOf'] as Array<{ required?: string[] }>;
    const taskProp = (capturedParams?.['properties'] as Record<string, { description?: string }>)?.['task'];
    assert.ok(taskProp?.description?.includes('.worktrees'), 'task description must warn against expanding into .worktrees');
    assert.ok(taskProp?.description?.includes('checked_files'), 'task description must instruct verifying paths before checked_files');
    assert.ok(Array.isArray(anyOf) && anyOf.some((c) => c.required?.includes('agent_id')) && anyOf.some((c) => c.required?.includes('agent_spec')));
    assert.equal(hookInputs.length, 1, `expected only 1 hook call (agent_spec), got ${hookInputs.length}`);
    assert.ok(hookInputs[0]?.['agentSpec']);
    assert.ok(toolResults.some((t) => t.includes('"decision":"proposed"') && t.includes('"proposal_id":"sp_from_hook"')), JSON.stringify(toolResults));
    assert.ok(toolResults.some((t) => t.includes('delegation_not_allowed')), JSON.stringify(toolResults));
  } finally {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('agent_spec explicit data_policy local_only auto-executes even when Role data_policy is cloud_allowed by policy config', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-cloud-role-spec-'));
  const roles = RoleRegistry.load(PROJECT_ROOT, baseCfg.paths.rolesRegistry, {
    userRolesDir: path.join(dir, 'user-roles'),
    userSkillsDir: path.join(dir, 'user-skills'),
    cloudRolePolicy: { allow_cloud_for_builtin_roles: true, role_policy_overrides: {} },
  });
  assert.equal(roles.resolve('coding/scout')?.data_policy, 'cloud_allowed', 'precondition: Role data_policy rewritten to cloud_allowed');

  const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
  const agentRegistry = new AgentRegistry(roles, path.join(dir, 'agents.yaml'));
  agentRegistry.setEphemeralAgentResolver((id) => {
    const rec = store.getSubagentInstance(id);
    return rec ? buildEphemeralAgentEntry({ instance: rec, roleRegistry: roles }) : undefined;
  });
  t.after(async () => {
    store.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const coreCalls: any[] = [];
  const proposals: any[] = [];
  const hook = createRuntimeDelegationHook({
    runId: 'run_parent_cloud',
    agentRegistry,
    roleRegistry: roles,
    stateStore: { getTask: () => undefined, listChildTasks: () => [] } as never,
    mode: 'subagents_only',
    allowedSubagents: undefined,
    parentDataPolicy: 'cloud_allowed',
    threadId: 'chat_cloud_1',
    subagentPolicy: 'auto_review',
    instanceStore: {
      create: (input) => store.createSubagentInstance(input),
      get: (id) => store.getSubagentInstance(id),
      markUsed: (id) => store.markSubagentInstanceUsed(id),
    },
    createProposal: (input) => { proposals.push(input); return { proposalId: 'sp_should_not_happen' }; },
    dispatchChildTaskFn: async (req: Record<string, unknown>) => {
      coreCalls.push(req);
      return { run_id: 'child_cloud_1', status: 'succeeded', summary: 'ok local scout', result: { summary: 'ok local scout' } };
    },
  });

  const res = await hook.hook.delegateSubtask({
    agentSpec: { role: 'coding/scout', data_policy: 'local_only', label: '本地侦察员' },
    task: 'local only check',
  });
  assert.equal(res.decision, 'approved', `expected auto-execution for tightened local_only agent_spec, got ${JSON.stringify(res)}`);
  assert.equal(proposals.length, 0, 'must not create confirmation proposal for local_only read-only spec');
  assert.equal(coreCalls.length, 1);
  assert.ok(res.instanceId && res.instanceId.startsWith('sa_'), 'delegateSubtask must return instanceId so model can reuse it');

  const { summarizeDelegationResultForTool } = await import('../../dispatcher/core/delegation-result-budget.js');
  const toolMsg = summarizeDelegationResultForTool(res as unknown as Record<string, unknown>);
  assert.equal(toolMsg['instance_id'], res.instanceId, 'bounded tool result must carry instance_id for model reuse');
});

test('registered subagent proposals use concise label instead of long Role description and tool prompt warns against scope drift', async (t) => {
  const env = await makeHookEnv(t, { subagentPolicy: 'always_ask' });
  const res = await env.make({ subagentPolicy: 'always_ask' }).hook.delegateSubtask({
    targetAgentId: 'builtin:coding/scout',
    task: 'inspect something',
  });
  assert.equal(res.decision, 'proposed');
  const label = env.proposals[0]?.items[0]?.label ?? '';
  assert.ok(label.length > 0 && label.length <= 24, `label should be concise role short name, got '${label}'`);
  assert.ok(!label.includes('git_diff_bundle'), 'label must not embed verbose Role description');
});

test('auto_review auto-runs tool_worker for locked read-only tools but proposes shell_exec and write tools', async (t) => {
  const env = await makeHookEnv(t, { subagentPolicy: 'auto_review' });
  const hook = env.make({ subagentPolicy: 'auto_review' });

  // 1. Explicit read-only fs_read -> auto-exec, tool locked in child request
  const roRes = await hook.hook.delegateSubtask({
    targetAgentId: 'builtin:general/tool_runner',
    task: '读取 package.json',
    inputs: { tool: 'fs_read', tool_args: { path: 'package.json' } },
  });
  assert.equal(roRes.decision, 'approved', `fs_read should auto-execute under auto_review, got ${JSON.stringify(roRes)}`);
  assert.equal(env.coreCalls.length, 1);
  assert.equal((env.coreCalls[0]?.req.inputs as Record<string, unknown>)?.['tool'], 'fs_read', 'locked tool must be passed into child request inputs');
  assert.equal(env.proposals.length, 0);

  // 2. Omitted tool defaults to repo_snapshot (read-only) -> auto-exec and explicitly locked in child inputs
  const defRes = await hook.hook.delegateSubtask({
    targetAgentId: 'builtin:general/tool_runner',
    task: '查看仓库快照',
  });
  assert.equal(defRes.decision, 'approved');
  assert.equal((env.coreCalls[1]?.req.inputs as Record<string, unknown>)?.['tool'], 'repo_snapshot');

  // 3. shell_exec even for benign command -> still requires confirmation under auto_review
  const shRes = await hook.hook.delegateSubtask({
    targetAgentId: 'builtin:general/tool_runner',
    task: '运行 node -v',
    inputs: { tool: 'shell_exec', tool_args: { command: 'node -v' } },
  });
  assert.equal(shRes.decision, 'proposed', 'shell_exec must stay in confirmation path under auto_review');
  assert.equal(env.coreCalls.length, 2, 'shell_exec proposal must not dispatch child before approval');
  const shItem = env.proposals[0]?.items[0];
  assert.equal(shItem?.inputs?.['tool'], 'shell_exec', 'proposal item must pin reviewed inputs.tool');
  assert.equal((shItem?.inputs?.['tool_args'] as Record<string, unknown>)?.['command'], 'node -v');

  // 4. fs_write -> requires confirmation
  const writeRes = await hook.hook.delegateSubtask({
    targetAgentId: 'builtin:general/tool_runner',
    task: '写入文件',
    inputs: { tool: 'fs_write', tool_args: { path: 'a.txt', content: 'x' } },
  });
  assert.equal(writeRes.decision, 'proposed');
  assert.equal(env.coreCalls.length, 2);

  // 5. auto_all still bypasses confirmation for shell_exec
  const autoAll = env.make({ subagentPolicy: 'auto_all' });
  const allSh = await autoAll.hook.delegateSubtask({
    targetAgentId: 'builtin:general/tool_runner',
    task: '运行 node -v',
    inputs: { tool: 'shell_exec', tool_args: { command: 'node -v' } },
  });
  assert.equal(allSh.decision, 'approved');
  assert.equal((env.coreCalls.at(-1)?.req.inputs as Record<string, unknown>)?.['tool'], 'shell_exec');
});

test('agent_spec on tool_worker role also honors read-only tool lock for auto_review', async (t) => {
  const env = await makeHookEnv(t, { subagentPolicy: 'auto_review' });
  const hook = env.make({ subagentPolicy: 'auto_review' });
  const res = await hook.hook.delegateSubtask({
    agentSpec: { role: 'general/tool_runner', label: '只读文件助手' },
    task: '读取配置',
    inputs: { tool: 'fs_read', tool_args: { path: 'package.json' } },
  });
  assert.equal(res.decision, 'approved', 'agent_spec tool_worker with explicit local_only read-only tool should auto-run');
  assert.equal((env.coreCalls[0]?.req.inputs as Record<string, unknown>)?.['tool'], 'fs_read');
});

test('tool_worker delegation routes through core child dispatch even when Pro taskContract exists, avoiding namespace mismatch escalation', async (t) => {
  const env = await makeHookEnv(t, { subagentPolicy: 'auto_review' });
  const proCalls: any[] = [];
  const hook = env.make({
    subagentPolicy: 'auto_review',
    parentTaskContract: { contractId: 'parent_contract_x' },
    delegateChildTaskFn: async (_runId: string, input: Record<string, unknown>) => {
      proCalls.push(input);
      if (String(input['targetAgentId'] ?? '').includes('tool_runner')) {
        return { decision: 'escalated', escalation_reason: 'task_boundary_change', issues: [{ code: 'inheritance:allowed_tools_widened', path: 'p', message: 'm' }], child_task: null };
      }
      return { decision: 'approved', issues: [], child_task: { run_id: 'pro_scout_1', status: 'succeeded', summary: 'pro scout ok', result: null } };
    },
  });

  const roRes = await hook.hook.delegateSubtask({
    targetAgentId: 'builtin:general/tool_runner',
    task: 'sys info probe',
    inputs: { tool: 'sys_info' },
  });
  assert.equal(roRes.decision, 'approved', `tool_worker should dispatch via core path and succeed, got ${JSON.stringify(roRes)}`);
  assert.equal(proCalls.length, 0, 'tool_worker must not be sent into Pro workspace-tool allowedTools inheritance check');
  assert.equal(env.coreCalls.length, 1);
  assert.equal(env.coreCalls[0]?.req.role, 'general/tool_runner');
  assert.equal((env.coreCalls[0]?.req.inputs as Record<string, unknown>)?.['tool'], 'sys_info');
  assert.equal((env.coreCalls[0]?.opts.auditContext as Record<string, unknown>)?.['parentRunId'], 'run_parent_1');

  // Non-tool_worker model roles still use Pro delegation envelope when available
  const scoutRes = await hook.hook.delegateSubtask({
    targetAgentId: 'builtin:coding/scout',
    task: 'model scout via pro',
  });
  assert.equal(scoutRes.decision, 'approved');
  assert.equal(proCalls.length, 1, 'model subagent roles keep using Pro delegation envelope');
  assert.equal(env.coreCalls.length, 1, 'model subagent did not fall into core bypass');
});
