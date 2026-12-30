import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { RoleDefinition } from '../../dispatcher/core/types.js';
import {
  applyPermissionProfileEnvelope,
  inferPermissionProfileFromLegacy,
} from '../../dispatcher/core/permission-profile.js';
import { buildPreQueueEffectiveRole } from '../../dispatcher/core/agent-effective-config.js';
import {
  resolveSubagentSessionGrantCategory,
  SUBAGENT_GRANT_CATEGORY_LOCAL_ANALYSIS,
  SUBAGENT_GRANT_CATEGORY_WORKSPACE_WRITE,
  SUBAGENT_SESSION_GRANT_KIND,
} from '../../dispatcher/core/subagent-instance.js';
import { createRuntimeDelegationHook } from '../../dispatcher/core/dispatcher/delegation-runtime.js';
import { SubagentProposalService } from '../../dispatcher/core/subagent-proposal-service.js';
import { StateStore } from '../../dispatcher/core/state-store.js';

function makeRole(overrides: Partial<RoleDefinition> = {}): RoleDefinition {
  return {
    id: 'coding/writer',
    name: 'writer',
    adapter: 'generic_agent',
    data_policy: 'cloud_allowed',
    write_access: 'workspace_direct',
    sandbox_profile: 'workspace_test_no_net',
    permission_tier: 'write',
    tools: ['read', 'write', 'edit'],
    skillContents: [],
    soulContent: '',
    mcp_tools: [],
    skills: [],
    pre_pipeline: [],
    post_pipeline: [],
    timeout_seconds: 120,
    max_turns: 4,
    max_retries: 0,
    ...overrides,
  } as unknown as RoleDefinition;
}

async function makeStore() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p462-'));
  const store = new StateStore(path.join(dir, 's.sqlite'), path.join(dir, 'runs'));
  return { store, cleanup: async () => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}) };
}

test('applyPermissionProfileEnvelope overrides tier/write/sandbox only when explicit and keeps worktree review and tools/data policy', () => {
  const writeRole = makeRole();
  assert.equal(applyPermissionProfileEnvelope(writeRole, null), writeRole);
  assert.equal(applyPermissionProfileEnvelope(writeRole, undefined), writeRole);

  const ro = applyPermissionProfileEnvelope(writeRole, 'read_only');
  assert.equal(ro.permission_tier, 'read');
  assert.equal(ro.write_access, 'none');
  assert.equal(ro.sandbox_profile, 'readonly_local_only');
  assert.deepEqual(ro.tools, writeRole.tools);
  assert.equal(ro.data_policy, writeRole.data_policy);

  const wtRole = makeRole({ write_access: 'isolated_worktree', sandbox_profile: 'worktree_rw_no_net' });
  const dcOnWt = applyPermissionProfileEnvelope(wtRole, 'daily_collab');
  assert.equal(dcOnWt.permission_tier, 'write');
  assert.equal(dcOnWt.write_access, 'isolated_worktree');
  assert.equal(dcOnWt.sandbox_profile, 'worktree_rw_no_net');
  assert.equal(dcOnWt.post_pipeline, wtRole.post_pipeline);

  const taOnRo = applyPermissionProfileEnvelope(ro, 'trusted_auto');
  assert.equal(taOnRo.permission_tier, 'execute');
  assert.equal(taOnRo.write_access, 'workspace_direct');
  assert.equal(taOnRo.sandbox_profile, 'workspace_test_no_net');
  assert.deepEqual(applyPermissionProfileEnvelope(taOnRo, 'trusted_auto'), taOnRo);

  assert.equal(inferPermissionProfileFromLegacy({ write_access: 'none', permission_tier: 'read' }), 'read_only');
});

test('buildPreQueueEffectiveRole applies permission_profile for subagent entries and keeps tools baseline', () => {
  const role = makeRole({ write_access: 'none', permission_tier: 'read', sandbox_profile: 'readonly_local_only' });
  const out = buildPreQueueEffectiveRole(
    role,
    { id: 'agent_sub', source: 'local_registry', chat_exposure: 'subagent', permission_profile: 'daily_collab' },
    { resolveSkillsIndependent: (tools: string[]) => ({ skills: [], grantedTools: tools ?? [] }) } as never,
  );
  assert.equal(out.permission_tier, 'write');
  assert.equal(out.write_access, 'workspace_direct');
  assert.equal(out.sandbox_profile, 'workspace_test_no_net');
  assert.equal(out.data_policy, role.data_policy);
});

test('resolveSubagentSessionGrantCategory excludes admin/deploy, shell and mutating deterministic tools', () => {
  assert.equal(resolveSubagentSessionGrantCategory(makeRole({ permission_tier: 'admin' })), null);
  assert.equal(resolveSubagentSessionGrantCategory(makeRole({ permission_tier: 'deploy' })), null);
  const tw = makeRole({ id: 'general/tool_runner', name: 'tool_runner', adapter: 'tool_worker', write_access: 'workspace_direct', tools: ['repo_snapshot', 'shell_exec', 'fs_write'] });
  assert.equal(resolveSubagentSessionGrantCategory(tw, { tool: 'shell_exec' }), null);
  assert.equal(resolveSubagentSessionGrantCategory(tw, { tool: 'fs_write' }), null);
  assert.equal(
    resolveSubagentSessionGrantCategory(tw, { tool: 'repo_snapshot' }),
    SUBAGENT_GRANT_CATEGORY_LOCAL_ANALYSIS,
  );
  assert.equal(
    resolveSubagentSessionGrantCategory(makeRole({ write_access: 'none', permission_tier: 'read' })),
    SUBAGENT_GRANT_CATEGORY_LOCAL_ANALYSIS,
  );
  assert.equal(resolveSubagentSessionGrantCategory(makeRole({ write_access: 'workspace_direct' })), SUBAGENT_GRANT_CATEGORY_WORKSPACE_WRITE);
});

test('StateStore session approval grants are thread/tenant scoped, expire and clean up with thread proposals', async () => {
  const { store, cleanup } = await makeStore();
  try {
    store.upsertSessionApprovalGrant({ threadId: 'chat_a', kind: 'subagent', category: 'c1', tenantId: 't1' });
    assert.equal(store.hasSessionApprovalGrant('chat_a', 'subagent', 'c1', 't1'), true);
    assert.equal(store.hasSessionApprovalGrant('chat_b', 'subagent', 'c1', 't1'), false);
    assert.equal(store.hasSessionApprovalGrant('chat_a', 'subagent', 'c1', 't2'), false);
    assert.equal(store.listSessionApprovalGrants('chat_a', 't1').length, 1);
    assert.equal(store.listSessionApprovalGrants('chat_a', 't2').length, 0);

    store.upsertSessionApprovalGrant({ threadId: 'chat_a', kind: 'subagent', category: 'short', tenantId: 't1', ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(store.hasSessionApprovalGrant('chat_a', 'subagent', 'short', 't1'), false);

    store.deleteSubagentProposalsByThread('chat_a');
    assert.equal(store.hasSessionApprovalGrant('chat_a', 'subagent', 'c1', 't1'), false);
  } finally {
    await cleanup();
  }
});

test('runtime delegation auto-executes with session grant, prompts without, and never session-skips hard exclusions', async () => {
  const { store, cleanup } = await makeStore();
  try {
    const roles: Record<string, RoleDefinition> = {
      'coding/writer': makeRole({ id: 'coding/writer', name: 'writer', write_access: 'workspace_direct' }),
      'general/tool_runner': makeRole({ id: 'general/tool_runner', name: 'tool_runner', adapter: 'tool_worker', permission_tier: 'execute', write_access: 'workspace_direct', tools: ['shell_exec', 'repo_snapshot'] }),
    };
    const entries = [
      { id: 'agent_w', role: 'coding/writer', description: 'writer', chat_exposure: 'subagent', effective_enabled: true, compatible: true, data_policy: 'cloud_allowed' },
      { id: 'agent_tw', role: 'general/tool_runner', description: 'tw', chat_exposure: 'subagent', effective_enabled: true, compatible: true, data_policy: 'cloud_allowed' },
    ];
    let proposalCalls = 0;
    let dispatchCalls = 0;
    const makeHook = (subagentPolicy: 'always_ask') => createRuntimeDelegationHook({
      runId: 'run_parent_grant',
      agentRegistry: { getAgent: (id: string) => entries.find((e) => e.id === id) as never, listAgents: () => entries as never } as never,
      roleRegistry: { resolve: (r: string) => roles[r] } as never,
      stateStore: store,
      mode: 'subagents_only',
      parentDataPolicy: 'cloud_allowed',
      subagentPolicy,
      threadId: 'chat_grant_rt',
      createProposal: () => { proposalCalls += 1; return { proposalId: `sp_${proposalCalls}` }; },
      dispatchChildTaskFn: async () => { dispatchCalls += 1; return { run_id: `run_child_${dispatchCalls}`, status: 'succeeded', summary: 'ok' } as never; },
    });

    const h1 = makeHook('always_ask');
    const p1 = await h1.hook.delegateSubtask({ targetAgentId: 'agent_w', task: '写一段代码' } as never);
    assert.equal(p1.decision, 'proposed');
    assert.equal(proposalCalls, 1);
    assert.equal(dispatchCalls, 0);

    store.upsertSessionApprovalGrant({ threadId: 'chat_grant_rt', kind: SUBAGENT_SESSION_GRANT_KIND, category: SUBAGENT_GRANT_CATEGORY_WORKSPACE_WRITE });
    const p2 = await h1.hook.delegateSubtask({ targetAgentId: 'agent_w', task: '再写一段代码' } as never);
    assert.equal(p2.decision, 'approved');
    assert.equal(dispatchCalls, 1);
    assert.equal(proposalCalls, 1);

    // shell_exec tool_worker has null grant category -> even with an existing grant row it must still prompt
    store.upsertSessionApprovalGrant({ threadId: 'chat_grant_rt', kind: SUBAGENT_SESSION_GRANT_KIND, category: SUBAGENT_GRANT_CATEGORY_LOCAL_ANALYSIS });
    const p3 = await h1.hook.delegateSubtask({ targetAgentId: 'agent_tw', task: '执行命令', inputs: { tool: 'shell_exec', tool_args: { command: 'echo hello' } } } as never);
    assert.equal(p3.decision, 'proposed');
    assert.equal(proposalCalls, 2);
    assert.equal(dispatchCalls, 1);
  } finally {
    await cleanup();
  }
});

test('SubagentProposalService.decide with rememberSession writes only eligible categories and returns list API fields', async () => {
  const { store, cleanup } = await makeStore();
  try {
    const writerRole = makeRole({ id: 'coding/writer', write_access: 'workspace_direct' });
    const deployRole = makeRole({ id: 'ops/deployer', permission_tier: 'deploy', write_access: 'workspace_direct' });
    const service = new SubagentProposalService({
      stateStore: store,
      roleRegistry: { resolve: (id: string) => (id === 'coding/writer' ? writerRole : id === 'ops/deployer' ? deployRole : undefined) } as never,
      runTimeoutMs: () => 150,
      dispatchTask: async () => ({ run_id: `r_${Math.random().toString(36).slice(2, 8)}`, status: 'succeeded', summary: 'ok' }),
    });
    store.createSubagentProposal({
      proposalId: 'sp_mem_1',
      threadId: 'chat_decide_1',
      parentRunId: 'run_p1',
      parentRole: 'general/researcher',
      policy: 'always_ask',
      reason: 'test',
      items: [
        { itemId: 'i1', kind: 'agent', agentId: 'a1', instanceId: null, role: 'coding/writer', label: 'w', task: 't1', runId: null },
        { itemId: 'i2', kind: 'agent', agentId: 'a2', instanceId: null, role: 'ops/deployer', label: 'd', task: 't2', runId: null },
      ],
      originalRequest: 'orig',
    });
    await service.decide('sp_mem_1', 'approve', { rememberSession: true });
    await service.waitForIdle('sp_mem_1', 5000);

    const grants = store.listSessionApprovalGrants('chat_decide_1');
    assert.deepEqual(grants.map((g) => g.category), [SUBAGENT_GRANT_CATEGORY_WORKSPACE_WRITE]);
    assert.equal(store.hasSessionApprovalGrant('chat_decide_1', 'subagent', SUBAGENT_GRANT_CATEGORY_WORKSPACE_WRITE), true);

    store.createSubagentProposal({
      proposalId: 'sp_mem_2',
      threadId: 'chat_decide_2',
      parentRunId: 'run_p2',
      parentRole: 'general/researcher',
      policy: 'always_ask',
      reason: 'test',
      items: [{ itemId: 'j1', kind: 'agent', agentId: 'a1', instanceId: null, role: 'coding/writer', label: 'w', task: 't1', runId: null }],
      originalRequest: 'orig',
    });
    await service.decide('sp_mem_2', 'approve', { rememberSession: false });
    await service.waitForIdle('sp_mem_2', 5000);
    assert.equal(store.listSessionApprovalGrants('chat_decide_2').length, 0);
  } finally {
    await cleanup();
  }
});
