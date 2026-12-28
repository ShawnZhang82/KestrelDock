import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentTeamService } from '../../dispatcher/core/agent-team-service.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';
import { createRuntimeDelegationHook } from '../../dispatcher/core/dispatcher/delegation-runtime.js';
import { GenericAgentAdapter } from '../../dispatcher/adapters/generic-agent.js';
import { PiWorkerAdapter } from '../../dispatcher/adapters/pi-worker.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { RoleDefinition } from '../../dispatcher/core/types.js';

interface TestEntry {
  id: string; role: string; version: string; owner: string; enabled: boolean; description: string;
  compatibility: { platforms: string[]; architectures: string[] }; source: string;
  chat_exposure: 'assistant' | 'subagent'; role_enabled: boolean; compatible: boolean;
  compatibility_reason: null; effective_enabled: boolean; data_policy?: 'local_only' | 'cloud_allowed';
}
function makeEntry(id: string, role: string, chat_exposure: 'assistant' | 'subagent', data_policy?: 'local_only' | 'cloud_allowed'): TestEntry {
  return {
    id,
    role,
    version: '1.0.0',
    owner: 'test',
    enabled: true,
    description: `desc ${id}`,
    compatibility: { platforms: [], architectures: [] },
    source: id.startsWith('builtin:') ? 'builtin_role' : 'local_registry',
    chat_exposure,
    role_enabled: true,
    compatible: true,
    compatibility_reason: null,
    effective_enabled: true,
    ...(data_policy ? { data_policy } : {}),
  };
}

test('sendChatMessage enables delegation for assistants, skips for empty whitelist and returns child_runs', async () => {
  const calls: Array<{ opts: Record<string, unknown> }> = [];
  let writes = 0;
  const stateStore = {
    listRecentChatMessages: () => [],
    appendChatMessage: (input: Record<string, unknown>) => {
      writes++;
      return { id: `m_${writes}`, createdAt: new Date().toISOString(), ...input };
    },
    listChildTasks: (runId: string) =>
      runId === 'run_chat_1'
        ? [{ runId: 'child_1', role: 'coding/scout', status: 'succeeded', summary: 'found 3 files', requestJson: JSON.stringify({ agent_id: 'builtin:coding/scout' }) }]
        : [],
  };
  let currentTarget: Record<string, unknown> = { roleId: 'general/researcher', agentId: 'general-assistant', chatExposure: 'assistant', delegationEnabled: true };
  const service = new AgentTeamService({
    stateStore: stateStore as never,
    resolveAgentTarget: () => currentTarget as never,
    dispatchTask: async (_req: Record<string, unknown>, opts?: Record<string, unknown>) => {
      calls.push({ opts: opts ?? {} });
      return { run_id: 'run_chat_1', status: 'succeeded', summary: 'OK reply', result: { summary: 'OK reply' } } as never;
    },
    getTaskAsync: async () => null,
    defaultWorkspace: () => process.cwd(),
  });

  const res = await service.sendChatMessage({ targetKind: 'agent', targetId: 'general-assistant', message: 'hi' });
  assert.equal(calls[0]!.opts.allowRuntimeDelegation, true);
  assert.equal(calls[0]!.opts.delegationTargetMode, 'subagents_only');
  assert.equal(res.child_runs?.length, 1);
  assert.deepEqual(res.child_runs?.[0], {
    run_id: 'child_1',
    role: 'coding/scout',
    agent_id: 'builtin:coding/scout',
    status: 'succeeded',
    summary: 'found 3 files',
  });

  currentTarget = { roleId: 'coding/scout', agentId: 'x', chatExposure: 'assistant', delegationEnabled: true, allowedSubagents: [] };
  await service.sendChatMessage({ targetKind: 'agent', targetId: 'x', message: 'hi2' });
  assert.equal(Boolean(calls[1]!.opts.allowRuntimeDelegation), false);

  currentTarget = { roleId: 'coding/scout', agentId: 'sub', chatExposure: 'subagent' };
  const beforeWrites = writes;
  await assert.rejects(
    () => service.sendChatMessage({ targetKind: 'agent', targetId: 'sub', message: 'hi3' }),
    (e: unknown) => e instanceof PolicyViolationError && e.code === 'agent_is_subagent_only',
  );
  assert.equal(writes, beforeWrites);
  assert.equal(calls.length, 2);
});

test('createRuntimeDelegationHook enforces subagent-only targets, whitelist, depth/budget and Pro/Core branches', async () => {
  const entries: Record<string, ReturnType<typeof makeEntry>> = {
    'builtin:coding/scout': makeEntry('builtin:coding/scout', 'coding/scout', 'subagent'),
    'builtin:writing/writer': makeEntry('builtin:writing/writer', 'writing/writer', 'subagent'),
    'general-assistant': makeEntry('general-assistant', 'general/researcher', 'assistant'),
    'cloud_sub': makeEntry('cloud_sub', 'cloud/role', 'subagent', 'cloud_allowed'),
  };
  let tombstonedScout = false;
  const agentRegistry = {
    getAgent: (id: string) => (tombstonedScout && id === 'builtin:coding/scout' ? undefined : entries[id]),
    listAgents: () => Object.values(entries).filter((e) => !(tombstonedScout && e.id === 'builtin:coding/scout')),
  };
  const roleRegistry = {
    resolve: (id: string) => ({ id, data_policy: 'local_only' }) as never,
  };
  const childCalls: Array<{ req: Record<string, unknown>; opts: Record<string, unknown> }> = [];
  const proCalls: Array<Record<string, unknown>> = [];
  let tasksById: Record<string, unknown> = {};
  let children: unknown[] = [];
  const stateStore = {
    getTask: (id: string) => tasksById[id],
    listChildTasks: () => children,
  };

  const makeHook = (overrides: Record<string, unknown> = {}) =>
    createRuntimeDelegationHook({
      runId: 'run_parent',
      agentRegistry: agentRegistry as never,
      roleRegistry: roleRegistry as never,
      stateStore: stateStore as never,
      mode: 'subagents_only',
      allowedSubagents: ['builtin:coding/scout'],
      parentDataPolicy: 'local_only',
      auditContext: { tenantId: 'tenant_a', traceId: 'tr1' },
      parentTaskContract: undefined,
      dispatchChildTaskFn: async (req: Record<string, unknown>, opts: Record<string, unknown>) => {
        childCalls.push({ req, opts });
        return { run_id: 'child_new', status: 'succeeded', summary: 'done child' };
      },
      ...overrides,
    });

  const base = makeHook();
  assert.equal(base.enabled, true);
  assert.deepEqual(base.candidates.map((c) => c.id), ['builtin:coding/scout']);

  const outOfWhitelist = await base.hook.delegateSubtask({ targetAgentId: 'builtin:writing/writer', task: 'x' });
  assert.equal(outOfWhitelist.ok, false);
  assert.equal(outOfWhitelist.errorCode, 'delegation_not_allowed');

  const assistantTarget = await base.hook.delegateSubtask({ targetAgentId: 'general-assistant', task: 'x' });
  assert.equal(assistantTarget.errorCode, 'delegation_target_invalid');

  tombstonedScout = true;
  const roleBypass = await makeHook({ allowedSubagents: undefined }).hook.delegateSubtask({ role: 'coding/scout', task: 'x' });
  assert.equal(roleBypass.errorCode, 'delegation_target_invalid');
  tombstonedScout = false;
  assert.equal(childCalls.length, 0);

  const okRes = await base.hook.delegateSubtask({ targetAgentId: 'builtin:coding/scout', task: 'inspect' });
  assert.equal(okRes.ok, true);
  assert.equal(childCalls.length, 1);
  assert.equal(childCalls[0]!.req.agent_id, 'builtin:coding/scout');
  assert.equal(childCalls[0]!.req.role, 'coding/scout');
  assert.equal(childCalls[0]!.opts.auditContext && (childCalls[0]!.opts.auditContext as Record<string, unknown>).parentRunId, 'run_parent');
  assert.equal(childCalls[0]!.opts.auditContext && (childCalls[0]!.opts.auditContext as Record<string, unknown>).tenantId, 'tenant_a');

  // Depth check: run_parent -> p1 -> p2 gives d = 2 ancestors -> child depth 3 denied
  tasksById = {
    run_parent: { auditContext: { parentRunId: 'p1' } },
    p1: { auditContext: { parentRunId: 'p2' } },
    p2: { auditContext: {} },
  };
  const depthRes = await makeHook().hook.delegateSubtask({ targetAgentId: 'builtin:coding/scout', task: 'x' });
  assert.equal(depthRes.errorCode, 'delegation_depth_exceeded');
  tasksById = {};

  children = new Array(6).fill({ status: 'succeeded' });
  const budgetRes = await makeHook().hook.delegateSubtask({ targetAgentId: 'builtin:coding/scout', task: 'x' });
  assert.equal(budgetRes.errorCode, 'delegation_budget_exceeded');
  children = [];

  const cloudBase = makeHook({ parentDataPolicy: 'local_only', allowedSubagents: undefined });
  assert.ok(!cloudBase.candidates.some((c) => c.id === 'cloud_sub'));
  const polRes = await cloudBase.hook.delegateSubtask({ targetAgentId: 'cloud_sub', task: 'x' });
  assert.equal(polRes.errorCode, 'delegation_policy_denied');

  // Pro branch when parentTaskContract + delegateChildTaskFn provided
  const proBundle = makeHook({
    parentTaskContract: { contractId: 'c1' },
    delegateChildTaskFn: async (_runId: string, input: Record<string, unknown>) => {
      proCalls.push(input);
      return {
        decision: 'approved',
        issues: [],
        child_task: { run_id: 'pro_child', status: 'succeeded', summary: 'pro ok', result: null },
      };
    },
  });
  const proRes = await proBundle.hook.delegateSubtask({ targetAgentId: 'builtin:coding/scout', task: 'pro task' });
  assert.equal(proRes.ok, true);
  assert.equal(proCalls[0]?.['targetAgentId'], 'builtin:coding/scout');
  assert.deepEqual(proCalls[0]?.['policy'], { maxDepth: 2, maxTotalChildren: 6, maxConcurrentChildren: 4 });
});

test('generic-agent in subagents_only mode requires agent_id from candidates and blocks local bypass', async () => {
  const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-del-generic-'));
  const store = new StateStore(path.join(tmpWork, 'state.sqlite'), path.join(tmpWork, 'runs'));
  try {
    const hookCalls: string[] = [];
    const delegation = {
      delegateSubtask: async (input: { targetAgentId?: string; task: string }) => {
        hookCalls.push(input.targetAgentId ?? 'none');
        return { ok: true, decision: 'approved' as const, runId: 'c1', status: 'succeeded', summary: 'child ok', result: null };
      },
    };
    let turn = 0;
    const toolResults: string[] = [];
    let capturedDelegateDef: Record<string, unknown> | undefined;
    const fakeBackend = {
      name: 'mock',
      isLocal: true,
      chatCompletion: async (req: { tools?: Array<{ function: { name: string } }>; messages?: Array<{ role: string; content?: string }> }) => {
        turn++;
        if (turn === 1) {
          const defs = (req.tools ?? []) as Array<{ function: { name: string; description?: string; parameters?: Record<string, unknown> } }>;
          const d = defs.find((t) => t.function.name === 'delegate_subtask');
          capturedDelegateDef = d?.function as unknown as Record<string, unknown>;
        }
        for (const m of req.messages ?? []) {
          if (m.role === 'tool' && typeof m.content === 'string' && !toolResults.includes(m.content)) toolResults.push(m.content);
        }
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [{ id: 't1', type: 'function', function: { name: 'delegate_subtask', arguments: JSON.stringify({ role: 'coding/scout', task: 'bypass' }) } }],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          };
        }
        if (turn === 2) {
          return {
            content: '',
            toolCalls: [{ id: 't2', type: 'function', function: { name: 'delegate_subtask', arguments: JSON.stringify({ agent_id: 'builtin:coding/scout', task: 'inspect' }) } }],
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          };
        }
        return {
          content: JSON.stringify({ summary: 'finished with subagent help' }),
          toolCalls: [],
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
      },
    } as never;

    const capability = {
      capability: 'general_research',
      backend: 'mock',
      model_id: 'mock-model',
      adapter: 'generic_agent',
      reasoning_mode: 'off',
      max_context_tokens: 32768,
      max_output_tokens: 2048,
    };
    const adapter = new GenericAgentAdapter(store);
    await adapter.execute({
      runId: 'run_gen_del',
      role: {
        id: 'general/researcher',
        name: 'researcher',
        group: 'general',
        description: 'r',
        permission_tier: 'read',
        data_policy: 'local_only',
        capability: 'general_research',
        max_turns: 6,
        soulContent: 'assist',
        skillContents: [],
        tools: [],
        mcp_tools: [],
        skills: [],
        enabled: true,
      } as unknown as RoleDefinition,
      request: { role: 'general/researcher', task: 'go' },
      workspace: { workdir: tmpWork, mode: 'read_only', baseRevision: 'HEAD', isDirty: false, cleanup: async () => {} } as never,
      runDir: tmpWork,
      artifactsDir: tmpWork,
      prePipelineArtifacts: [],
      prePipelineSummaryText: '',
      backend: fakeBackend,
      capability: capability as never,
      structuredOutputMode: 'json_schema',
      resultSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
      delegation,
      delegationSubagentsOnly: true,
      delegationCandidates: [{ id: 'builtin:coding/scout', role: 'coding/scout', description: '代码侦察' }],
      timeoutMs: 30_000,
      signal: new AbortController().signal,
      onPid: () => {},
      onEvent: () => {},
    } as never);

    assert.ok(capturedDelegateDef);
    const params = (capturedDelegateDef as { parameters: { required?: string[] } }).parameters;
    const anyOf = (params as { anyOf?: Array<{ required?: string[] }> }).anyOf ?? [];
    assert.ok(anyOf.some((c) => c.required?.includes('agent_id')), 'agent_id must remain one valid target selector');
    assert.ok(String((capturedDelegateDef as { description?: string }).description).includes('builtin:coding/scout'));
    assert.equal(hookCalls.length, 1, `expected only 1 valid hook call, got ${hookCalls.length}`);
    assert.ok(toolResults.some((t) => t.includes('delegation_not_allowed')), JSON.stringify(toolResults));
  } finally {
    fs.rmSync(tmpWork, { recursive: true, force: true });
  }
});

test('pi-worker falls back to generic_agent when runtime delegation hook is present', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-pi-del-'));
  const store = new StateStore(path.join(tmpDir, 'state.sqlite'), path.join(tmpDir, 'runs'));
  try {
    let fallbackCalled = 0;
    const fakeFallback = {
      name: 'generic_agent' as const,
      kind: 'model' as const,
      execute: async () => {
        fallbackCalled++;
        return { rawText: 'ok', summary: 'ok' } as never;
      },
    };
    const adapter = new PiWorkerAdapter(store, {
      piBinary: process.execPath,
      fallbackAdapter: fakeFallback as never,
    });
    const reasons: string[] = [];
    const role = {
      id: 'general/researcher',
      name: 'researcher',
      group: 'general',
      description: 'r',
      adapter: 'pi_worker',
      permission_tier: 'read',
      data_policy: 'local_only',
      max_turns: 4,
      soulContent: 's',
      skillContents: [],
      tools: [],
      mcp_tools: [],
      skills: [],
      enabled: true,
    } as unknown as RoleDefinition;
    await adapter.execute({
      runId: 'run_pi_del',
      role,
      request: { role: role.id, task: 'go', inputs: { workspace: tmpDir } },
      workspace: { workdir: tmpDir, sourcePath: tmpDir, baseRevision: 'HEAD', isDirty: false, isIsolatedWorktree: false, cleanup: async () => {} } as never,
      runDir: tmpDir,
      artifactsDir: tmpDir,
      prePipelineArtifacts: [],
      prePipelineSummaryText: '',
      backend: {} as never,
      capability: {} as never,
      extractorBackend: {} as never,
      extractorCapability: {} as never,
      timeoutMs: 30_000,
      signal: new AbortController().signal,
      onPid: () => {},
      onEvent: (ev: { type: string; reason?: string }) => {
        if (ev.type === 'worker_fallback' && ev.reason) reasons.push(ev.reason);
      },
      delegation: { delegateSubtask: async () => ({ ok: true, decision: 'approved' }) },
    } as never);
    assert.equal(fallbackCalled, 1);
    assert.ok(reasons.includes('delegation_requires_generic_loop'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
